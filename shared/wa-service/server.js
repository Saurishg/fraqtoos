#!/usr/bin/env node
/**
 * FraqtoOS WhatsApp Service
 * Persistent session via whatsapp-web.js (multi-device).
 * Exposes POST /send  { phone, message }
 * GET  /status  → ready | initializing | qr_pending | disconnected
 * GET  /qr      → text QR for terminal scan
 * POST /pair    { phone? } → 8-char pairing code (link without scanning)
 */

const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");
const qrcode   = require("qrcode-terminal");
const express  = require("express");
const fs       = require("fs");
const path     = require("path");
const { execSync, execFile } = require("child_process");

const QR_TXT  = "/tmp/wa_qr.txt";
const QR_PNG  = "/tmp/wa_qr.png";

const PORT     = 3131;
const SESSION  = "/home/work/fraqtoos/shared/wa-service/session";
const COMMANDS_FILE = path.join(__dirname, "commands.json");

// Inbound command registry: { owners:[num...], commands:{ keyword:{cmd,cwd,timeout_ms} } }
// Reloaded on each message so edits take effect without a restart.
function loadCommands() {
    try { return JSON.parse(fs.readFileSync(COMMANDS_FILE, "utf8")); }
    catch (e) { return { owners: [], commands: {} }; }
}
const stripId = (s) => (s || "").replace(/@c\.us$/, "").replace(/^\+/, "");

// WhatsApp now addresses chats by privacy LID ("222079991459944@lid") instead of
// "<phone>@c.us" — after the 2026-09-13 relink even the self-chat arrives that
// way, so every owner check failed and all keywords were ignored as "not an
// owner". Map a LID back to its phone number before comparing. Cached: the
// mapping is stable and the lookup is a page round-trip.
const lidCache = new Map();
async function toPhone(id) {
    if (!id || !id.endsWith("@lid")) return stripId(id);
    if (lidCache.has(id)) return lidCache.get(id);
    try {
        const [r] = await client.getContactLidAndPhone([id]);
        if (r && r.pn) {
            const pn = stripId(r.pn);
            lidCache.set(id, pn);
            return pn;
        }
    } catch (e) {
        console.error(`[wa-service] LID lookup failed for ${id}:`, e.message);
    }
    return id;   // unresolved — stays unmatched, so the owner check fails closed
}

// ── State ──────────────────────────────────────────────────────────────────
let state   = "initializing";   // initializing | qr_pending | ready | disconnected
let lastQr  = null;
let msgQueue = [];               // { phone, message, res } buffered while not ready
// Outcome of the most recent /send-file. state === "ready" says nothing about
// whether media actually goes out: from 2026-09-23 every PDF 500'd for 6 days
// (wwebjs __x_id collision) while text sends and /status stayed healthy.
let lastFileSend = null;          // { ok, at, error? }

// ── WhatsApp Client ────────────────────────────────────────────────────────
// Escape hatch for WhatsApp Web rollouts. Default is "latest" (whatever
// WhatsApp serves). If a future build breaks whatsapp-web.js outright, pin a
// known-good one without editing this file, e.g.
//   systemctl set-environment WA_WEB_VERSION=2.3000.1044254868-alpha
// Builds are listed at github.com/wppconnect-team/wa-version (html/).
// Note: pinning only takes effect if the cached service worker is cleared —
// rm -rf session/session/Default/{"Service Worker",Cache} — otherwise the SW
// keeps serving the build it already has.
const WA_WEB_VERSION = process.env.WA_WEB_VERSION || "latest";

const clientOpts = {
    authStrategy: new LocalAuth({ dataPath: SESSION }),
    puppeteer: {
        headless: true,
        args: [
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--disable-dev-shm-usage",
            "--disable-gpu",
        ],
    },
};

if (WA_WEB_VERSION !== "latest") {
    clientOpts.webVersionCache = {
        type: "remote",
        remotePath: `https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/${WA_WEB_VERSION}.html`,
    };
    console.log(`[wa-service] pinning WhatsApp Web build ${WA_WEB_VERSION}`);
}

const client = new Client(clientOpts);

client.on("qr", (qr) => {
    state  = "qr_pending";
    lastQr = qr;
    console.log("[wa-service] Scan QR to log in:");
    qrcode.generate(qr, { small: true });
    // Save QR as PNG so user can open and scan at their own pace
    try {
        fs.writeFileSync(QR_TXT, qr);
        execSync(`qrencode -o ${QR_PNG} -s 10 < ${QR_TXT}`);
        console.log(`[wa-service] QR saved to ${QR_PNG} — open it and scan`);
    } catch(e) { console.error("[wa-service] qrencode error:", e.message); }
});

client.on("ready", () => {
    state  = "ready";
    lastQr = null;
    console.log("[wa-service] WhatsApp ready ✓");
    // Drain any queued messages
    for (const item of msgQueue) {
        doSend(item.phone, item.message, item.res);
    }
    msgQueue = [];
});

client.on("auth_failure", (msg) => {
    state = "disconnected";
    console.error("[wa-service] Auth failure:", msg);
    // Re-init so a QR is offered again instead of staying disconnected forever
    setTimeout(() => { state = "initializing"; safeInitialize(); }, 30_000);
});

client.on("disconnected", (reason) => {
    state = "disconnected";
    console.error("[wa-service] Disconnected:", reason);
    // Auto-reconnect after 10 s
    setTimeout(() => {
        console.log("[wa-service] Reconnecting…");
        state = "initializing";
        safeInitialize();
    }, 10_000);
});

// ── Inbound command router ──────────────────────────────────────────────────
// Reply only when an authorised owner sends a known keyword (e.g. "arb"). All
// other inbound text is ignored — the service never messages unprompted. The
// keyword only *selects* a fixed command from commands.json; the message body is
// never interpolated into the shell, so there's no injection surface.
// TEMP-DEBUG 2026-09-30: metadata only (no bodies) — find why keywords never arrive.
for (const ev of ["message", "message_create"]) {
    client.on(ev, (m) => console.log(`[wa-debug] ${ev} type=${m.type} fromMe=${m.fromMe} from=${m.from} to=${m.to} len=${(m.body || "").length} kw=${!!(loadCommands().commands || {})[(m.body || "").trim().toLowerCase()]}`));
}
client.on("message_create", async (msg) => {
    try {
        const body = (msg.body || "").trim().toLowerCase();
        if (!body) return;
        const cfg = loadCommands();
        const cmd = cfg.commands && cfg.commands[body];
        if (!cmd) return;                                   // unknown text → ignore
        const me       = stripId(client.info && client.info.wid && client.info.wid._serialized);
        const sender   = await toPhone(msg.from);
        const owners   = cfg.owners || [];
        const selfChat = msg.fromMe && (await toPhone(msg.to)) === me;   // user typed in their own self-chat
        if (!(owners.includes(sender) || selfChat)) {
            console.log(`[wa-service] cmd '${body}' from ${sender} ignored (not an owner)`);
            return;
        }
        console.log(`[wa-service] cmd '${body}' from ${sender} → ${cmd.cmd}`);
        execFile("/bin/bash", ["-lc", cmd.cmd],
            { cwd: cmd.cwd || undefined, timeout: cmd.timeout_ms || 60000, maxBuffer: 2 * 1024 * 1024 },
            async (err, stdout, stderr) => {
                let out = (stdout || "").trim();
                if (!out) out = err ? `⚠️ command failed: ${(stderr || err.message || "").trim().slice(0, 300)}`
                                    : "(no output)";
                if (out.length > 3500) out = out.slice(0, 3500) + "\n… (truncated)";
                try { await client.sendMessage(msg.from, out); }
                catch (e) { console.error("[wa-service] reply error:", e.message); }
            });
    } catch (e) {
        console.error("[wa-service] inbound handler error:", e.message);
    }
});

// initialize() can reject (e.g. puppeteer "auth timeout"); unhandled, that
// kills the whole process and drops every queued send with it. Catch and
// retry with backoff instead.
//
// It can also HANG silently — neither resolve nor reject, no qr/ready event
// (seen 2026-07-02: stuck "initializing" for 10h, every bot send 503'd). No
// in-process recovery is reliable once puppeteer wedges, so if we aren't
// ready/qr_pending within INIT_HANG_MS, exit and let systemd start a fresh
// process with a clean chrome.
const INIT_HANG_MS = 4 * 60_000;
let initHangTimer = null;
function armInitHangWatchdog() {
    clearTimeout(initHangTimer);
    initHangTimer = setTimeout(() => {
        if (state === "ready" || state === "qr_pending") return;
        console.error(`[wa-service] initialize hung >${INIT_HANG_MS / 60000}min (state: ${state}) — exiting for clean restart`);
        process.exit(1);
    }, INIT_HANG_MS);
}
client.on("ready", () => clearTimeout(initHangTimer));
client.on("qr", () => clearTimeout(initHangTimer));  // waiting on a human scan — don't recycle

// whatsapp-web.js only emits "ready" from a `change:hasSynced` transition on
// WAWebSocketModel.Socket (Client.js: Socket.on('change:hasSynced') →
// window.onAppStateHasSyncedEvent() → Events.READY). On a warm restored
// session the socket is often ALREADY synced by the time that listener is
// attached, so the transition never happens and initialize() hangs forever —
// page fully logged in, AppState CONNECTED, but no ready event. Diagnosed
// 2026-08-08 after a reboot left the service in a 4-min crash-restart loop.
//
// Fix the race by firing the callback ourselves when the socket reports it has
// already synced. Idempotent: wwebjs guards the ready path on window.WWebJS,
// and we stop as soon as state leaves "initializing".
const SYNC_NUDGE_MS = 20_000;
let syncNudgeTimer = null;

async function nudgeIfAlreadySynced() {
    if (state !== "initializing") return;
    const page = client.pupPage;
    if (!page || page.isClosed?.()) return;
    try {
        const nudged = await page.evaluate(() => {
            try {
                const S = window.require("WAWebSocketModel").Socket;
                if (S.hasSynced && typeof window.onAppStateHasSyncedEvent === "function") {
                    window.onAppStateHasSyncedEvent();
                    return true;
                }
            } catch (e) { /* page not far enough along yet */ }
            return false;
        });
        if (nudged) console.log("[wa-service] socket already synced — nudged ready event");
    } catch (e) { /* page navigating or detached; next tick retries */ }
}

function armSyncNudge() {
    clearInterval(syncNudgeTimer);
    syncNudgeTimer = setInterval(() => {
        if (state !== "initializing") { clearInterval(syncNudgeTimer); return; }
        nudgeIfAlreadySynced();
    }, SYNC_NUDGE_MS);
}
client.on("ready", () => clearInterval(syncNudgeTimer));
client.on("qr", () => clearInterval(syncNudgeTimer));

// A rejected initialize() leaves behind the chrome it already spawned, still
// holding SingletonLock on userDataDir. Every later attempt then fails with
// "The browser is already running for …" and the service can never recover on
// its own. Close the browser before retrying so the next attempt gets the
// profile back.
async function destroyStaleBrowser() {
    try {
        if (client.pupBrowser) {
            await client.pupBrowser.close();
            return;
        }
    } catch (e) {
        console.error("[wa-service] browser close failed:", e.message);
    }
    try { await client.destroy(); } catch (e) { /* already gone */ }
}

// The retry cadence (<=120s) is shorter than INIT_HANG_MS (240s), and
// safeInitialize() re-arms that watchdog on every attempt — so a loop of
// *rejecting* initialize() calls kept clearing the guard before it could fire.
// The hang watchdog only ever covered a silent hang. Track how long we have
// been failing independently of it, and exit for a clean systemd restart once
// that passes INIT_GIVEUP_MS. Diagnosed 2026-08-16 after a boot-time
// "Page.navigate timed out" wedged the service for 3h across 92 retries, with
// every WhatsApp alert silently dropped.
const INIT_GIVEUP_MS = 5 * 60_000;
let initAttempt = 0;
let firstFailureAt = 0;

function safeInitialize() {
    armInitHangWatchdog();
    armSyncNudge();
    client.initialize().then(() => { initAttempt = 0; firstFailureAt = 0; }).catch(async (err) => {
        initAttempt++;
        if (!firstFailureAt) firstFailureAt = Date.now();
        const delay = Math.min(15_000 * initAttempt, 120_000);
        console.error(`[wa-service] initialize failed (${(err && err.message) || err}); retry in ${delay / 1000}s`);
        state = "disconnected";

        const failingFor = Date.now() - firstFailureAt;
        if (failingFor > INIT_GIVEUP_MS) {
            console.error(`[wa-service] initialize failing for >${INIT_GIVEUP_MS / 60000}min (${initAttempt} attempts) — exiting for clean restart`);
            process.exit(1);
        }

        await destroyStaleBrowser();
        setTimeout(() => { state = "initializing"; safeInitialize(); }, delay);
    });
}

// Safety net: any other stray rejection gets logged, not a process crash.
process.on("unhandledRejection", (reason) => {
    console.error("[wa-service] Unhandled rejection:", (reason && reason.message) || reason);
});

safeInitialize();

// ── Delivery confirmation ───────────────────────────────────────────────────
// client.sendMessage() resolves when the message is queued LOCALLY, not when
// WhatsApp's servers accept it. Right after a (re)link the queue can silently
// drop a send while still resolving — callers then advance their state on a
// message that never left. Wait for ACK >= 1 (ACK_SERVER) so a phantom send
// surfaces as a failure and the caller retries instead of losing the message.
function waitForAck(msg, minAck = 1, timeoutMs = 20000) {
    return new Promise((resolve) => {
        if ((msg.ack || 0) >= minAck) return resolve(true);
        const id = msg.id?._serialized;
        let done = false;
        const onAck = (m, ack) => {
            if (m.id?._serialized === id && ack >= minAck) finish(true);
        };
        const finish = (ok) => {
            if (done) return;
            done = true;
            client.removeListener("message_ack", onAck);
            clearTimeout(timer);
            resolve(ok);
        };
        const timer = setTimeout(() => finish((msg.ack || 0) >= minAck), timeoutMs);
        client.on("message_ack", onAck);
    });
}

// ── Delivered-but-threw detector ─────────────────────────────────────────────
// On some WhatsApp Web builds, whatsapp-web.js sendMessage() DELIVERS the message
// but then throws while building the return object (getMessageModel → Message.js
// `this.ack = data.ack`, with data undefined → "Cannot read properties of
// undefined (reading 'ack')"). The message is already sent. Reporting this as a
// failure makes callers retry, so the user receives duplicates — observed
// 2026-07-18 as the SAME message ×3 (send_whatsapp.py's 3 retries), and it was
// also the trigger for the chia-win-notifier flood. Treat this specific
// serialization error as a successful send.
function deliveredButModelThrew(err) {
    return /reading 'ack'|reading 'id'|getMessageModel/.test((err && err.message) || "");
}

// ── Send helper ────────────────────────────────────────────────────────────
// 12-10 r1 "Alerts inbox": keep the last outgoing texts (time, to, first 400 chars) so
// /home/work/r1-cards/collect.py can show recent alerts. Best effort - never blocks a send.
const OUTBOX = path.join(__dirname, "outbox.jsonl");
function logOutbox(phone, message) {
    try {
        fs.appendFileSync(OUTBOX, JSON.stringify({ t: Date.now() / 1000, to: String(phone).replace(/\D/g, "").slice(-4),
                                                   msg: String(message).slice(0, 400) }) + "\n");
        if (fs.statSync(OUTBOX).size > 512 * 1024) {           // keep it small: last ~300 lines
            const lines = fs.readFileSync(OUTBOX, "utf8").trim().split("\n").slice(-300);
            fs.writeFileSync(OUTBOX, lines.join("\n") + "\n");
        }
    } catch (_) { /* logging must never break sending */ }
}

async function doSend(phone, message, res) {
    logOutbox(phone, message);
    try {
        // Normalise: strip leading +, ensure @c.us suffix
        const clean = phone.replace(/^\+/, "").replace(/\s/g, "");
        const chatId = `${clean}@c.us`;
        const msg = await client.sendMessage(chatId, message);
        const confirmed = await waitForAck(msg, 1, 20000);
        if (!confirmed) {
            console.error(`[wa-service] Send to ${clean} not confirmed (ack timeout)`);
            if (res) res.status(504).json({ ok: false, error: "send not confirmed by server (ack timeout)" });
            return;
        }
        console.log(`[wa-service] Sent to ${clean} (ack confirmed)`);
        if (res) res.json({ ok: true });
    } catch (err) {
        if (deliveredButModelThrew(err)) {
            console.warn(`[wa-service] send delivered but ack-model threw (known wwebjs bug) — treating as sent: ${err.message}`);
            if (res) res.json({ ok: true, note: "sent; ack unconfirmed (wwebjs serialization bug)" });
            return;
        }
        console.error("[wa-service] Send error:", err.message);
        if (res) res.status(500).json({ ok: false, error: err.message });
    }
}

// ── HTTP API ───────────────────────────────────────────────────────────────
const app = express();
app.use(express.json());

app.get("/status", (_req, res) => res.json({ state }));

// 503 while the last file send failed; the registry probes this so a broken
// media path pages instead of hiding behind a healthy /status.
app.get("/health/sends", (_req, res) =>
    res.status(lastFileSend && !lastFileSend.ok ? 503 : 200).json({ lastFileSend }));

app.get("/whoami", (_req, res) => res.json({
    wid: (client.info && client.info.wid && client.info.wid._serialized) || null,
    pushname: (client.info && client.info.pushname) || null,
}));

// Read-only WhatsApp Channels (newsletters) the linked account follows. Used by the
// Savings Dhamaka bot to repost the Amazon Associates channel's deals with its own tag.
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) =>
    setTimeout(() => rej(new Error(`timed out after ${ms} ms`)), ms))]);

// Channels are read straight from WhatsApp Web's in-memory newsletter store. client.getChannels()
// and getChatById() refresh newsletter metadata over the network first, and that refresh fails
// ("r") for long stretches after a restart (2026-11-05) — the store itself is fine.
const Message = require("whatsapp-web.js/src/structures/Message");

async function channelList() {
    return client.pupPage.evaluate(() => window.require("WAWebCollections").WAWebNewsletterCollection
        .getModelsArray().map((c) => ({ id: c.id._serialized, name: c.name })));
}

async function channelMsgs(id, limit) {
    const models = await client.pupPage.evaluate(async (id, limit) => {
        const chat = window.require("WAWebCollections").WAWebNewsletterCollection.get(id);
        if (!chat) return null;
        const keep = (m) => !m.isNotification && m.type !== "newsletter_notification";
        let msgs = chat.msgs.getModelsArray().filter(keep);
        for (let i = 0; i < 10 && msgs.length < limit; i++) {
            let more = null;
            try { more = await window.require("WAWebChatLoadMessages").loadEarlierMsgs({ chat }); } catch (e) { break; }
            if (!more || !more.length) break;
            msgs = [...more.filter(keep), ...msgs];
        }
        msgs.sort((a, b) => (a.t > b.t ? 1 : -1));
        return msgs.slice(-limit).map((m) => window.WWebJS.getMessageModel(m));
    }, id, limit);
    return models && models.map((m) => new Message(client, m));
}

// GET /channels → [{ id, name }]
app.get("/channels", async (_req, res) => {
    if (state !== "ready") return res.status(503).json({ ok: false, error: `state: ${state}` });
    try {
        res.json({ ok: true, channels: await withTimeout(channelList(), 30000) });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// GET /channel-messages?id=<id@newsletter>&limit=20 → [{ timestamp, body, hasMedia }]
app.get("/channel-messages", async (req, res) => {
    if (state !== "ready") return res.status(503).json({ ok: false, error: `state: ${state}` });
    const id = String(req.query.id || "");
    if (!/@newsletter$/.test(id)) return res.status(400).json({ ok: false, error: "id must end in @newsletter" });
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
    try {
        const msgs = await withTimeout(channelMsgs(id, limit), 45000);
        if (!msgs) return res.status(404).json({ ok: false, error: "channel not found (is it followed?)" });
        res.json({ ok: true, messages: msgs.map((m) => ({
            id: m.id && m.id._serialized, timestamp: m.timestamp, body: m.body || "", hasMedia: !!m.hasMedia })) });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// GET /channel-media?id=<id@newsletter>&ts=<message timestamp> → { mimetype, data (base64) }
// The image Amazon attached to a channel post (Associates share creatives), for a full-size photo post.
app.get("/channel-media", async (req, res) => {
    if (state !== "ready") return res.status(503).json({ ok: false, error: `state: ${state}` });
    const id = String(req.query.id || "");
    const ts = parseInt(req.query.ts, 10);
    if (!/@newsletter$/.test(id) || !ts) return res.status(400).json({ ok: false, error: "id@newsletter and ts required" });
    try {
        await withTimeout(channelMsgs(id, 50), 45000);          // make sure older posts are loaded
        // Channel messages come back without an id, so Message.downloadMedia() can't find them:
        // locate the message inside the channel by timestamp and download it here.
        const media = await withTimeout(client.pupPage.evaluate(async (id, ts) => {
            const chat = window.require("WAWebCollections").WAWebNewsletterCollection.get(id);
            const msg = chat && chat.msgs.getModelsArray().find((m) => m.t === ts && m.mediaData);
            if (!msg) return { err: "no media message with that timestamp" };
            if (msg.mediaData.mediaStage !== "RESOLVED") {
                try { await msg.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1 }); } catch (e) { /* try anyway */ }
            }
            const info = { directPath: msg.directPath, hasKey: !!msg.mediaKey, type: msg.type, mimetype: msg.mimetype,
                stage: msg.mediaData.mediaStage, staticUrl: msg.staticUrl || null,
                url: msg.deprecatedMms3Url || msg.clientUrl || null, size: msg.size };
            if (!msg.mediaKey && msg.directPath) return { direct: info };   // channel media: plain file on the CDN
            const qpl = { addAnnotations() { return this; }, addPoint() { return this; } };
            const buf = await window.require("WAWebDownloadManager").downloadManager.downloadAndMaybeDecrypt({
                directPath: msg.directPath, encFilehash: msg.encFilehash, filehash: msg.filehash,
                mediaKey: msg.mediaKey, mediaKeyTimestamp: msg.mediaKeyTimestamp, type: msg.type,
                signal: new AbortController().signal, downloadQpl: qpl });
            return { mimetype: msg.mimetype, data: await window.WWebJS.arrayBufferToBase64Async(buf) };
        }, id, ts), 60000);
        if (media.err) return res.status(404).json({ ok: false, error: media.err });
        if (media.direct) {
            const d = media.direct;
            const r = await withTimeout(fetch("https://mmg.whatsapp.net" + d.directPath), 60000);
            if (!r.ok) return res.status(502).json({ ok: false, error: `CDN ${r.status}`, info: d });
            const buf = Buffer.from(await r.arrayBuffer());
            return res.json({ ok: true, mimetype: d.mimetype || r.headers.get("content-type"), data: buf.toString("base64") });
        }
        res.json({ ok: true, mimetype: media.mimetype, data: media.data });
    } catch (err) {
        res.status(500).json({ ok: false, error: String(err && (err.stack || err.message || err)).slice(0, 300) });
    }
});

// POST /pair { phone? } → link by 8-char pairing code instead of a QR.
// QRs rotate every ~20-60s, too fast when the image has to reach a phone first
// (2026-09-13: two scans missed their window). A pairing code lasts ~3 min and
// WhatsApp also pushes a "enter code" notification to the phone. Enter it under
// Linked devices → Link a device → "Link with phone number instead".
const PAIR_TXT = "/tmp/wa_pair_code.txt";
const PAIR_PHONE = process.env.WA_PAIR_PHONE || "919818187001";   // the linked "FRAQTO TECH" account

client.on("code", (code) => {
    console.log(`[wa-service] Pairing code: ${code}`);
    try { fs.writeFileSync(PAIR_TXT, `${code}\n`); } catch (e) { /* best effort */ }
});

// GET /chat-media?chat=<id>&limit=200 → media messages in a direct chat (read-only, added 2026-12-01)
app.get("/chat-media", async (req, res) => {
    if (state !== "ready") return res.status(503).json({ ok: false, error: `not ready: ${state}` });
    try {
        // Chat.fetchMessages throws a minified "r" on @lid chats here; read the in-page Msg store instead.
        const chatId = String(req.query.chat || "");
        const rounds = Math.min(parseInt(req.query.rounds, 10) || 10, 50);
        const messages = await withTimeout(client.pupPage.evaluate(async (chatId, rounds) => {
            const C = window.require("WAWebCollections");
            const chat = C.Chat.get(chatId);
            if (chat) {
                const L = window.require("WAWebChatLoadMessages");
                for (let i = 0; i < rounds; i++) {
                    const more = await L.loadEarlierMsgs({ chat });
                    if (!more || !more.length) break;
                }
            }
            const src = chat ? chat.msgs.getModelsArray() : C.Msg.getModelsArray();
            return src.filter((m) => m.mediaData && String(m.id.remote) === chatId)
                .map((m) => ({ id: m.id.toString(), timestamp: m.t, type: m.type, body: m.caption || "",
                               filename: m.filename || null, fromMe: m.id.fromMe }));
        }, chatId, rounds), 120000);
        res.json({ ok: true, messages });
    } catch (err) { res.status(500).json({ ok: false, error: String(err && (err.message || err)).slice(0, 300) }); }
});
// GET /chat-media-file?id=<serialized msg id> → { mimetype, filename, data(base64) }
app.get("/chat-media-file", async (req, res) => {
    if (state !== "ready") return res.status(503).json({ ok: false, error: `not ready: ${state}` });
    try {
        // getMessageById/downloadMedia throw a minified "r" on @lid chats; decrypt in-page like /channel-media.
        const media = await withTimeout(client.pupPage.evaluate(async (id, keysOnly) => {
            const msg = window.require("WAWebCollections").Msg.get(id);
            if (!msg || !msg.mediaKey) return { err: "no such media message (list it via /chat-media first)" };
            if (keysOnly) return { keys: { directPath: msg.directPath, mediaKey: msg.mediaKey, type: msg.type,
                mimetype: msg.mimetype, filename: msg.filename || null, why: "keys requested" } };
            if (msg.mediaData && msg.mediaData.mediaStage !== "RESOLVED") {
                try { await msg.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1, isUserInitiated: true }); } catch (e) { /* try anyway */ }
            }
            const qpl = { addAnnotations() { return this; }, addPoint() { return this; } };
            let buf;
            try {
                buf = await window.require("WAWebDownloadManager").downloadManager.downloadAndMaybeDecrypt({
                    directPath: msg.directPath, encFilehash: msg.encFilehash, filehash: msg.filehash,
                    mediaKey: msg.mediaKey, mediaKeyTimestamp: msg.mediaKeyTimestamp, type: msg.type,
                    signal: new AbortController().signal, downloadQpl: qpl });
            } catch (e) {
                // fall back to the blob WhatsApp Web already holds after downloadMedia() resolved
                const blob = msg.mediaData && msg.mediaData.mediaBlob && msg.mediaData.mediaBlob.forceToBlob
                    ? msg.mediaData.mediaBlob.forceToBlob() : null;
                if (!blob) return { keys: { directPath: msg.directPath, mediaKey: msg.mediaKey, type: msg.type,
                    mimetype: msg.mimetype, filename: msg.filename || null, why: String(e && e.message) } };
                if (!blob) return { err: `download failed: ${e && (e.name + " " + e.message)} stage=${msg.mediaData && msg.mediaData.mediaStage} dp=${!!msg.directPath}` };
                buf = await blob.arrayBuffer();
            }
            return { mimetype: msg.mimetype, filename: msg.filename || null,
                     data: await window.WWebJS.arrayBufferToBase64Async(buf) };
        }, String(req.query.id || ""), req.query.keys === "1"), 180000);
        if (media.err) return res.status(404).json({ ok: false, error: media.err });
        if (media.keys) return res.json({ ok: true, encrypted: media.keys });   // caller decrypts (WA rejected the file type)
        res.json({ ok: true, mimetype: media.mimetype, filename: media.filename, data: media.data });
    } catch (err) { res.status(500).json({ ok: false, error: String(err && (err.stack || err.message || err)).slice(0, 600) }); }
});

app.post("/pair", async (req, res) => {
    if (state !== "qr_pending") {
        return res.status(409).json({ ok: false, error: `pairing needs state qr_pending (state: ${state})` });
    }
    const phone = String((req.body && req.body.phone) || PAIR_PHONE).replace(/\D/g, "");
    try {
        const code = await client.requestPairingCode(phone, true);
        console.log(`[wa-service] Pairing code requested for ${phone}`);
        res.json({ ok: true, phone, code });
    } catch (err) {
        console.error("[wa-service] Pairing code error:", err.message);
        res.status(500).json({ ok: false, error: err.message });
    }
});

app.get("/qr", (_req, res) => {
    if (state !== "qr_pending" || !lastQr) {
        return res.json({ state, qr: null });
    }
    res.json({ state, qr: lastQr });
});

app.post("/send", (req, res) => {
    const { phone, message } = req.body;
    if (!phone || !message) {
        return res.status(400).json({ ok: false, error: "phone and message required" });
    }

    if (state === "ready") {
        doSend(phone, message, res);
    } else if (state === "initializing" || state === "qr_pending") {
        // Queue and respond once ready (up to 120 s). `respond` guards against
        // answering twice (timer fired AND drain later reached the item), which
        // previously crashed with ERR_HTTP_HEADERS_SENT.
        let responded = false;
        const respond = (code, body) => {
            if (responded) return;
            responded = true;
            clearTimeout(timer);
            res.status(code).json(body);
        };
        const item = {
            phone, message,
            res: {
                json: (body) => respond(200, body),
                status: (code) => ({ json: (body) => respond(code, body) }),
            },
        };
        const timer = setTimeout(() => {
            msgQueue = msgQueue.filter(i => i !== item);
            respond(503, { ok: false, error: `WA not ready (state: ${state})` });
        }, 120_000);
        msgQueue.push(item);
    } else {
        res.status(503).json({ ok: false, error: `WA disconnected` });
    }
});

// POST /send-file { phone, file_path, caption?, as_document? }
// as_document: send as a file attachment (no WhatsApp recompression of video/images)
app.post("/send-file", async (req, res) => {
    const { phone, file_path, caption, as_document } = req.body;
    if (!phone || !file_path) {
        return res.status(400).json({ ok: false, error: "phone and file_path required" });
    }
    if (state !== "ready") {
        return res.status(503).json({ ok: false, error: `WA not ready (state: ${state})` });
    }
    try {
        // A 95 MB video (11-01) crashed the Chrome tab ("Target closed"): MessageMedia
        // base64-loads the whole file into the page, and every later send then hit the
        // detached frame. Refuse big files instead of taking all alerting down.
        const MAX_FILE_MB = 60;
        const sizeMb = fs.statSync(file_path).size / 1048576;
        if (sizeMb > MAX_FILE_MB) {
            return res.status(413).json({ ok: false, error: `file is ${sizeMb.toFixed(0)} MB; limit ${MAX_FILE_MB} MB (compress it first)` });
        }
        const clean  = phone.replace(/^\+/, "").replace(/\s/g, "");
        const chatId = `${clean}@c.us`;
        const media  = MessageMedia.fromFilePath(file_path);
        const msg = await client.sendMessage(chatId, media, { caption: caption || "", sendMediaAsDocument: !!as_document });
        // Media uploads are the most likely to silently fail post-relink — give
        // the upload + server ack a longer window before confirming.
        const confirmed = await waitForAck(msg, 1, 45000);
        if (!confirmed) {
            console.error(`[wa-service] File to ${clean} not confirmed (ack timeout): ${path.basename(file_path)}`);
            lastFileSend = { ok: false, at: new Date().toISOString(), error: "ack timeout" };
            return res.status(504).json({ ok: false, error: "file send not confirmed by server (ack timeout)" });
        }
        console.log(`[wa-service] File sent to ${clean}: ${path.basename(file_path)} (ack confirmed)`);
        lastFileSend = { ok: true, at: new Date().toISOString() };
        res.json({ ok: true });
    } catch (err) {
        if (deliveredButModelThrew(err)) {
            console.warn(`[wa-service] file delivered but ack-model threw (known wwebjs bug) — treating as sent: ${err.message}`);
            lastFileSend = { ok: true, at: new Date().toISOString() };
            return res.json({ ok: true, note: "sent; ack unconfirmed (wwebjs serialization bug)" });
        }
        console.error("[wa-service] Send-file error:", err.message);
        lastFileSend = { ok: false, at: new Date().toISOString(), error: err.message };
        res.status(500).json({ ok: false, error: err.message });
    }
});

app.listen(PORT, "127.0.0.1", () => {
    console.log(`[wa-service] Listening on http://127.0.0.1:${PORT}`);
});
