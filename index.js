const fs = require("fs");
const path = require("path");
const axios = require("axios");
const express = require("express");
const cors = require("cors");

// Stripe is only used to verify webhook signatures (no API calls here),
// so a placeholder key is fine when no Stripe account is configured yet.
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY || "sk_test_placeholder");

const app = express();
app.use(cors());
// The Stripe webhook needs the RAW request body to verify its signature,
// so the JSON parser is skipped for that one route (see below).
app.use((req, res, next) => {
    if (req.path === "/stripe-webhook") return next();
    express.json({ limit: "5mb", verify: (req, res, buf) => { req.rawBody = buf; } })(req, res, next);
});

const PORT = process.env.PORT || 10000;
const ALERT_FILE = process.env.RENDER ? "/data/alerts.json" : path.join(__dirname, "alerts.json");

// === DATABASE POSTGRES (2027-01-01) ===
// Render's disk is ephemeral: alerts saved in JSON files are lost on
// every restart/redeploy. With DATABASE_URL set (a Render Postgres
// instance), the server keeps everything in one table instead:
//   srazu_state (key TEXT PRIMARY KEY, value JSONB)
// with three rows — "alerts", "trials", "pro_users" — and the in-memory
// objects stay the source of truth while running, so the price checks
// (batched, in memory) don't change at all. Without DATABASE_URL the
// server works exactly as before, with the JSON files.
let Pool = null;
try { ({ Pool } = require("pg")); } catch (e) { console.error("⚠️ Modulo pg non installato — uso i file JSON. Esegui npm install."); }
let dbMode = "files";       // "files" or "postgres"
let dbLastError = null;
let dbPool = null;
let dbSaveChain = Promise.resolve();

let alertsData = { active_alerts: [] };

// Carica dati all'avvio
function loadData() {
    try {
        if (fs.existsSync(ALERT_FILE)) {
            alertsData = JSON.parse(fs.readFileSync(ALERT_FILE, "utf8"));
            if (!alertsData.active_alerts) alertsData.active_alerts = [];
            console.log(`📂 File alerts.json caricato: ${alertsData.active_alerts.length} alert.`);
        } else {
            console.log("🆕 File alerts.json non trovato. Creazione nuovo.");
            saveData();
        }
    } catch (e) {
        console.error("❌ Errore caricamento:", e.message);
        alertsData = { active_alerts: [] };
    }
}

let alertFilePath = ALERT_FILE;
function saveData() {
    if (dbMode === "postgres") return dbSave("alerts", alertsData);
    try {
        fs.writeFileSync(alertFilePath, JSON.stringify(alertsData, null, 2));
    } catch (e) {
        // On Render without a persistent disk, /data does not exist.
        // Fall back to the local file so alerts still work in memory
        // and survive a restart on a normal disk.
        if (alertFilePath !== path.join(__dirname, "alerts.json")) {
            alertFilePath = path.join(__dirname, "alerts.json");
            try { fs.writeFileSync(alertFilePath, JSON.stringify(alertsData, null, 2)); return Promise.resolve(); } catch (e2) {}
        }
        console.error("❌ Errore salvataggio:", e.message);
    }
    return Promise.resolve();
}

// === FREE TRIAL (2026-12-26) ===
// The free app lets a user set 5 alerts for free, then requires Pro.
// Who used the trial is recorded HERE, on the server, by Telegram chat ID
// (or device ID when no chat ID is set) — so clearing the app's data or
// reinstalling does NOT reset the trial. Only a NEW alert set counts
// (trial_use); dragging the gold line just moves the existing alert and
// never counts. The Pro build sends pro:true and skips the trial entirely.
const TRIAL_FILE = process.env.RENDER ? "/data/trials.json" : path.join(__dirname, "trials.json");
const TRIAL_LIMIT = 5;
let trialsData = {};
function loadTrials() {
    try {
        if (fs.existsSync(TRIAL_FILE)) trialsData = JSON.parse(fs.readFileSync(TRIAL_FILE, "utf8"));
    } catch (e) {
        console.error("❌ Errore caricamento trial:", e.message);
        trialsData = {};
    }
}
let trialFilePath = TRIAL_FILE;
function saveTrials() {
    if (dbMode === "postgres") return dbSave("trials", trialsData);
    try {
        fs.writeFileSync(trialFilePath, JSON.stringify(trialsData, null, 2));
    } catch (e) {
        if (trialFilePath !== path.join(__dirname, "trials.json")) {
            trialFilePath = path.join(__dirname, "trials.json");
            try { fs.writeFileSync(trialFilePath, JSON.stringify(trialsData, null, 2)); return Promise.resolve(); } catch (e2) {}
        }
        console.error("❌ Errore salvataggio trial:", e.message);
    }
    return Promise.resolve();
}
// === PRO USERS (pagamenti Stripe) ===
// Who paid, recorded HERE on the server: chat ID Telegram (or device ID).
// Filled by the Stripe webhook below. The app NEVER decides this itself —
// the `pro` flag an app sends is ignored for enforcement, because anyone
// could fake it. Add your own chat ID here to test unlimited alerts:
//   "chat:<your Telegram chat ID>": { "since": "2026-12-26", "source": "manual" }
const PRO_FILE = process.env.RENDER ? "/data/pro_users.json" : path.join(__dirname, "pro_users.json");
let proUsers = {};
function loadProUsers() {
    try {
        if (fs.existsSync(PRO_FILE)) proUsers = JSON.parse(fs.readFileSync(PRO_FILE, "utf8"));
    } catch (e) {
        console.error("❌ Errore caricamento pro users:", e.message);
        proUsers = {};
    }
}
let proFilePath = PRO_FILE;
function saveProUsers() {
    if (dbMode === "postgres") return dbSave("pro_users", proUsers);
    try {
        fs.writeFileSync(proFilePath, JSON.stringify(proUsers, null, 2));
    } catch (e) {
        if (proFilePath !== path.join(__dirname, "pro_users.json")) {
            proFilePath = path.join(__dirname, "pro_users.json");
            try { fs.writeFileSync(proFilePath, JSON.stringify(proUsers, null, 2)); return Promise.resolve(); } catch (e2) {}
        }
        console.error("❌ Errore salvataggio pro users:", e.message);
    }
    return Promise.resolve();
}
// === PREFS SYNC (2027-01-01) ===
// Favourites + saved lines (sync line + ruler) per user, so they follow
// the user across devices like the alerts do. One blob per owner
// (chatId or device_id): { favorites: [symbols], lines: {SYMBOL: price},
// rulers: {SYMBOL: price}, updated_at: ms }. Last-write-wins: the app
// pushes the whole blob on every change (debounced) and pulls it on
// startup, when coming back, and once a minute. A user edits one device
// at a time, so the last change winning is the right trade-off.
const PREFS_FILE = process.env.RENDER ? "/data/prefs.json" : path.join(__dirname, "prefs.json");
let prefsData = {};
function loadPrefs() {
    try {
        if (fs.existsSync(PREFS_FILE)) prefsData = JSON.parse(fs.readFileSync(PREFS_FILE, "utf8"));
    } catch (e) {
        console.error("❌ Errore caricamento prefs:", e.message);
        prefsData = {};
    }
}
let prefsFilePath = PREFS_FILE;
function savePrefs() {
    if (dbMode === "postgres") return dbSave("prefs", prefsData);
    try {
        fs.writeFileSync(prefsFilePath, JSON.stringify(prefsData, null, 2));
    } catch (e) {
        if (prefsFilePath !== path.join(__dirname, "prefs.json")) {
            prefsFilePath = path.join(__dirname, "prefs.json");
            try { fs.writeFileSync(prefsFilePath, JSON.stringify(prefsData, null, 2)); return Promise.resolve(); } catch (e2) {}
        }
        console.error("❌ Errore salvataggio prefs:", e.message);
    }
    return Promise.resolve();
}
// One database write, serialized: saves are rare (an alert set, a
// trial used, a payment), but two of them overlapping could land out
// of order and overwrite a newer state with an older one. Never
// rejects — a failed write is logged and reported in /health.
function dbSave(key, value) {
    if (!dbPool) return Promise.resolve();
    const run = async () => {
        try {
            await dbPool.query(
                "INSERT INTO srazu_state (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
                [key, value]
            );
            dbLastError = null;
        } catch (e) {
            dbLastError = e.message;
            console.error(`❌ Errore salvataggio DB (${key}):`, e.message);
        }
    };
    dbSaveChain = dbSaveChain.then(run, run);
    return dbSaveChain;
}

// Runs once at startup, before the server listens: with DATABASE_URL
// it connects to Postgres (creating the table if needed) and loads the
// three rows; if the database is empty it seeds it from the JSON files,
// so nothing is lost when switching over. Without DATABASE_URL, or if
// the database cannot be reached, it falls back to the files and says
// so loudly — the server always starts.
async function initStorage() {
    if (process.env.DATABASE_URL && Pool) {
        try {
            dbPool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
            await dbPool.query("CREATE TABLE IF NOT EXISTS srazu_state (key TEXT PRIMARY KEY, value JSONB NOT NULL)");
            const res = await dbPool.query("SELECT key, value FROM srazu_state");
            const rows = {};
            for (const r of res.rows) rows[r.key] = r.value;
            if (Object.keys(rows).length === 0) {
                loadData(); loadTrials(); loadProUsers(); loadPrefs();
                await dbSave("alerts", alertsData);
                await dbSave("trials", trialsData);
                await dbSave("pro_users", proUsers);
                await dbSave("prefs", prefsData);
                console.log("🗄️ Database PostgreSQL collegato (inizializzato dai file).");
            } else {
                if (rows.alerts) alertsData = rows.alerts;
                if (rows.trials) trialsData = rows.trials;
                if (rows.pro_users) proUsers = rows.pro_users;
                if (rows.prefs) prefsData = rows.prefs;
                if (!alertsData.active_alerts) alertsData.active_alerts = [];
                console.log(`🗄️ Database PostgreSQL collegato: ${alertsData.active_alerts.length} alert, ${Object.keys(trialsData).length} trial, ${Object.keys(proUsers).length} Pro.`);
            }
            dbMode = "postgres";
            return;
        } catch (e) {
            dbLastError = e.message;
            console.error("❌ Database non raggiungibile, uso i file JSON:", e.message);
            if (dbPool) { try { await dbPool.end(); } catch (_) {} dbPool = null; }
        }
    }
    loadData(); loadTrials(); loadProUsers(); loadPrefs();
    console.log(`📂 File JSON: ${alertsData.active_alerts.length} alert.`);
}
function isPro(chatId, device_id) {
    const key = trialKey(chatId, device_id);
    const entry = key && proUsers[key];
    if (!entry) return false;
    // Safety net: even if Stripe's "subscription deleted" webhook is ever
    // missed (server asleep, network error), Pro still ends on the date the
    // paid period ends. current_period_end is a Unix timestamp (seconds).
    if (entry.current_period_end && entry.current_period_end * 1000 <= Date.now()) return false;
    return true;
}

function trialKey(chatId, device_id) {
    if (chatId) return "chat:" + String(chatId).trim();
    if (device_id) return "device:" + String(device_id).trim();
    return null;
}

// How many alerts this user has active right now — shown at the bottom
// of every Telegram message, so the user sees how many are left.
function countUserAlerts(chatId, device_id) {
    const ownerKey = trialKey(chatId, device_id);
    if (!ownerKey) return 0;
    return alertsData.active_alerts.filter(a => trialKey(a.chatId, a.device_id) === ownerKey).length;
}

// === ALERT PHOTOS (2027-01-01) ===
// When an alert fires, the Telegram message must include a photo of the
// charts with the levels. The server can't screenshot (the charts live
// in the user's browser), so the app captures the 4 charts as one JPEG
// when the alert is set or moved and sends it with set_alert. The photo
// is saved as a file — never in alerts.json, which must stay small —
// and attached to the trigger message via sendPhoto. It is deleted when
// the alert is deleted or after it fires.
const PHOTOS_DIR = process.env.RENDER ? "/data/photos" : path.join(__dirname, "photos");
function photoPathFor(ownerKey, symbol) {
    const safe = String(ownerKey).replace(/[^A-Za-z0-9_-]/g, "_") + "_" + String(symbol).toUpperCase();
    return path.join(PHOTOS_DIR, safe + ".jpg");
}
function saveAlertPhoto(ownerKey, symbol, photoDataUrl) {
    // Returns the saved file path, or null when the photo is missing or
    // not a JPEG data URL. A bad photo must never break the alert.
    try {
        if (typeof photoDataUrl !== "string") return null;
        const m = photoDataUrl.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
        if (!m) return null;
        const buf = Buffer.from(m[1], "base64");
        if (buf.length < 100 || buf.length > 5 * 1024 * 1024) return null;
        // JPEG magic bytes FF D8 FF.
        if (buf[0] !== 0xFF || buf[1] !== 0xD8 || buf[2] !== 0xFF) return null;
        fs.mkdirSync(PHOTOS_DIR, { recursive: true });
        const file = photoPathFor(ownerKey, symbol);
        fs.writeFileSync(file, buf);
        return file;
    } catch (e) {
        console.error("❌ Errore salvataggio foto alert:", e.message);
        return null;
    }
}
function deleteAlertPhoto(filePath) {
    try { if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch (e) {}
}

// === API ROUTES ===
// Escape user text for Telegram's HTML parse mode, so a note with
// <, > or & can't break the message.
function escHtml(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

// LEVEL TO BREAK 2027-01-01 — the yellow (sync) line is the level to
// break: the app sends it as sync_price with set_alert. Show it after
// the alert level, but only when it differs from the alert level —
// otherwise it would repeat the same price (no sync line placed means
// sync_price == alert_price).
function breakLevelLine(alertPrice, syncPrice) {
    if (syncPrice == null || !isFinite(syncPrice)) return "";
    if (Math.abs(syncPrice - alertPrice) < 1e-9) return "";
    return `\n<b>Level to break:</b> $${syncPrice.toFixed(syncPrice < 1 ? 6 : 2)}`;
}

// DISTANCE 2027-01-01 — how far (in %) the price still is from the
// level to break. The current price itself is stale by the time the
// user reads the message, so the trigger shows the distance instead.
// In % only: in $ it is unreadable on small prices. Shown only when
// there is a distinct break level (same condition as the "Level to
// break" line).
function breakDistanceLine(alertPrice, syncPrice, currentPrice) {
    if (syncPrice == null || !isFinite(syncPrice)) return "";
    if (Math.abs(syncPrice - alertPrice) < 1e-9) return "";
    if (!currentPrice || !isFinite(currentPrice) || currentPrice <= 0) return "";
    const pct = Math.abs(syncPrice - currentPrice) / currentPrice * 100;
    return `\n<b>Distance to break:</b> ${pct.toFixed(2)}%`;
}

app.post("/set_alert", async (req, res) => {
    const { device_id, exchange, symbol, token, chatId } = req.body;
    // FIX 2026-12-22 - the app used to send `price`, the server only read
    // `alert_price`, so every alert arrived as price 0 and was deleted
    // instead of registered. Accept both names, on both fields.
    const rawAlertPrice = req.body.alert_price ?? req.body.price;
    const rawSyncPrice = req.body.sync_price ?? req.body.price;

    if (!token || !chatId) {
        return res.status(400).json({ error: "Configurazione Telegram mancante" });
    }
    if (!symbol) {
        return res.status(400).json({ error: "Symbol mancante" });
    }
    if (rawAlertPrice === null || rawAlertPrice === undefined || isNaN(Number(rawAlertPrice))) {
        return res.status(400).json({ error: "Prezzo alert mancante o non valido" });
    }

    const cleanToken = String(token).trim();
    // Note on the alert: why it was set (max 200 chars). Stored with the
    // alert and shown in the Telegram messages, so the user remembers
    // why when it fires.
    const note = typeof req.body.note === "string" ? req.body.note.trim().slice(0, 200) : "";
    const upperSymbol = String(symbol).toUpperCase();
    const lowerExchange = (exchange || "bybit").toLowerCase();

    const finalAlertPrice = Number(rawAlertPrice);
    const finalSyncPrice = Number(rawSyncPrice ?? finalAlertPrice);

    // SYNC 2027-01-01 — one alert per pair per USER, not per device.
    // The alert belongs to the Telegram chat ID (same on phone, PC and
    // tablet), so setting the same pair on a second device UPDATES the
    // alert instead of creating a second one that would fire twice.
    // Without a chat ID it falls back to the device ID (per-device).
    const ownerKey = trialKey(chatId, device_id);
    // Was there already an alert for this pair? A re-set (same pair,
    // new price — e.g. changing the level from the panel, or dragging
    // the line) is a MOVE, not a new alert, so it must NOT eat another
    // free trial alert. The drag already sends trial_use:false; the
    // panel Set must not count twice either. Capture the old alert
    // before the filter removes it: its price and note are needed for
    // the "Modified" / "Deleted" Telegram messages and the refund.
    const oldAlert = alertsData.active_alerts.find(a =>
        trialKey(a.chatId, a.device_id) === ownerKey && a.symbol === upperSymbol
    );
    const hadAlert = !!oldAlert;
    alertsData.active_alerts = alertsData.active_alerts.filter(a =>
        !(trialKey(a.chatId, a.device_id) === ownerKey && a.symbol === upperSymbol)
    );

    if (finalAlertPrice === null || finalAlertPrice === undefined || finalAlertPrice === 0) {
        // The alert is being deleted. If it never fired (it is still
        // in the list — a fired alert is already removed when it
        // triggers), refund the free trial: the user changed their mind
        // before the alert arrived, so they get it back. And tell them
        // on Telegram that it is gone. A retry of the same removal
        // finds nothing (hadAlert false), so it can never refund or
        // message twice.
        if (hadAlert) {
            // PHOTO 2027-01-01 — the alert is gone, its photo goes too.
            if (oldAlert.photo_path) deleteAlertPhoto(oldAlert.photo_path);
            if (!isPro(chatId, device_id)) {
                const key = trialKey(chatId, device_id);
                if (key && trialsData[key] && trialsData[key].used > 0) {
                    trialsData[key].used -= 1;
                    await saveTrials();
                }
            }
            if (req.body.quiet !== true) {
                const delLevel = oldAlert.alert_price.toFixed(oldAlert.alert_price < 1 ? 6 : 2);
                const delText = `🗑️ <b>Alert Deleted</b>\n\n` +
                                `<b>Pair:</b> ${upperSymbol}\n` +
                                `<b>Level was:</b> $${delLevel}` +
                                breakLevelLine(oldAlert.alert_price, oldAlert.sync_price) + `\n` +
                                `<b>Exchange:</b> ${lowerExchange.toUpperCase()}` +
                                `\n<b>Note:</b> ${escHtml(oldAlert.note || "")}` +
                                `\n<b>Active alerts:</b> ${countUserAlerts(chatId, device_id)}`;
                try {
                    await axios.post(`https://api.telegram.org/bot${cleanToken}/sendMessage`, {
                        chat_id: chatId,
                        text: delText,
                        parse_mode: "HTML"
                    });
                } catch (e) {
                    console.error("❌ Errore messaggio eliminazione Telegram:", e.response?.data || e.message);
                }
            }
        }
        await saveData();
        return res.json({ status: "removed" });
    }

    // Free-trial enforcement: only a NEW alert set counts, and only for
    // non-Pro users. A user who already used 5 trial alerts is rejected
    // here, on the server — the app cannot override it by clearing data.
    // A re-set of a pair that already had an alert is a move, not a new
    // alert, so it never counts (hadAlert).
    if (!isPro(chatId, device_id) && req.body.trial_use === true && !hadAlert) {
        const key = trialKey(chatId, device_id);
        if (key) {
            const rec = trialsData[key] || { used: 0 };
            if (rec.used >= TRIAL_LIMIT) {
                return res.status(403).json({ error: "trial_exhausted", trial_used: rec.used, trial_limit: TRIAL_LIMIT });
            }
            rec.used += 1;
            rec.lastUsed = new Date().toISOString();
            if (!rec.firstUsed) rec.firstUsed = rec.lastUsed;
            trialsData[key] = rec;
            await saveTrials();
        }
    }

    // SYNC 2027-01-01 — the server's timestamp for this alert. The app
    // compares it with its own last change (last-write-wins), and the
    // response carries it back so the app can align its clock to the
    // server's instead of comparing two different clocks.
    // PHOTO 2027-01-01 — a valid photo replaces the old one; a
    // missing or invalid photo leaves the existing photo alone.
    let photoPath = oldAlert ? oldAlert.photo_path : undefined;
    const newPhotoPath = saveAlertPhoto(ownerKey, upperSymbol, req.body.photo);
    if (newPhotoPath) photoPath = newPhotoPath;
    const alertUpdatedAt = Date.now();
    alertsData.active_alerts.push({
        device_id: device_id || "unknown",
        exchange: lowerExchange,
        symbol: upperSymbol,
        alert_price: parseFloat(finalAlertPrice),
        sync_price: parseFloat(finalSyncPrice),
        token: cleanToken,
        chatId: chatId,
        note: note,
        photo_path: photoPath,
        triggered: false,
        lastPrice: null,
        // SYNC 2027-01-01 — when this alert was last set or moved.
        // The app compares it with its own last change so the newest
        // version wins when two devices touched the same alert.
        updated_at: alertUpdatedAt
    });

    await saveData();

    // Telegram message in English. Skipped when the app re-sends an
    // alert quietly (a sync re-push): the user already knows.
    // A brand-new alert gets "Alert Activated"; a re-set of an existing
    // alert (panel Set again, or dragging the line) gets "Alert
    // Modified" with the new level. Re-setting the very same level
    // says nothing — there is nothing to report.
    if (req.body.quiet !== true) {
        // The message shows the ALERT level (the price that will
        // trigger it), not the sync-line price. The sync price is only
        // where the green line sits on the chart.
        const confirmLevel = finalAlertPrice.toFixed(finalAlertPrice < 1 ? 6 : 2);
        const isModification = hadAlert && oldAlert && oldAlert.alert_price !== finalAlertPrice;
        const isSameLevel = hadAlert && oldAlert && oldAlert.alert_price === finalAlertPrice;
        if (!isSameLevel) {
            const title = isModification ? '✏️ <b>Alert Modified</b>' : '✅ <b>Alert Activated</b>';
            const levelLabel = isModification ? 'New level:' : 'Alert level:';
            const confirmText = `${title}\n\n` +
                                `<b>Pair:</b> ${upperSymbol}\n` +
                                `<b>${levelLabel}</b> $${confirmLevel}` +
                                breakLevelLine(finalAlertPrice, finalSyncPrice) + `\n` +
                                `<b>Exchange:</b> ${lowerExchange.toUpperCase()}` +
                                `\n<b>Note:</b> ${escHtml(note)}` +
                                `\n<b>Active alerts:</b> ${countUserAlerts(chatId, device_id)}`;

            try {
                await axios.post(`https://api.telegram.org/bot${cleanToken}/sendMessage`, {
                    chat_id: chatId,
                    text: confirmText,
                    parse_mode: "HTML"
                });
            } catch (e) {
                console.error("❌ Errore conferma Telegram:", e.response?.data || e.message);
            }
        }
    }

    res.json({ status: "ok", updated_at: alertUpdatedAt });
});

// SYNC 2027-01-01 — the app's alerts for one user (Telegram chat ID,
// else device ID), so an alert set on the PC shows up on the phone and
// can be moved or deleted from there. The server is the source of truth:
// one alert per pair per user, with updated_at for last-write-wins.
app.get("/alerts", (req, res) => {
    const ownerKey = trialKey(req.query.chatId, req.query.device_id);
    if (!ownerKey) return res.json({ status: "ok", alerts: [] });
    const mine = alertsData.active_alerts.filter(a => trialKey(a.chatId, a.device_id) === ownerKey);
    res.json({ status: "ok", alerts: mine });
});

// PREFS SYNC 2027-01-01 — the user's favourites + saved lines
// (sync line + ruler), so a pair starred on the PC shows up starred on
// the phone, with its lines at the same levels. One blob per owner.
app.get("/prefs", (req, res) => {
    const ownerKey = trialKey(req.query.chatId, req.query.device_id);
    if (!ownerKey) return res.json({ status: "ok", prefs: null });
    res.json({ status: "ok", prefs: prefsData[ownerKey] || null });
});
app.post("/prefs", async (req, res) => {
    const ownerKey = trialKey(req.body.chatId, req.body.device_id);
    if (!ownerKey) return res.status(400).json({ error: "no_owner" });
    const incoming = req.body.prefs || {};
    const updatedAt = incoming.updated_at || Date.now();
    const existing = prefsData[ownerKey];
    // Last-write-wins: a stale push (older than what is stored) is
    // ignored, so a slow device cannot overwrite a newer change.
    if (existing && existing.updated_at && existing.updated_at > updatedAt) {
        return res.json({ status: "ok", updated_at: existing.updated_at, ignored: true });
    }
    prefsData[ownerKey] = {
        favorites: Array.isArray(incoming.favorites) ? incoming.favorites.filter(s => typeof s === "string").slice(0, 500) : [],
        lines: (incoming.lines && typeof incoming.lines === "object") ? incoming.lines : {},
        rulers: (incoming.rulers && typeof incoming.rulers === "object") ? incoming.rulers : {},
        updated_at: updatedAt,
    };
    await savePrefs();
    res.json({ status: "ok", updated_at: updatedAt });
});

app.get("/debug", (req, res) => res.json(alertsData));

app.get("/health", (req, res) => res.json({ status: "ok", active_alerts: alertsData.active_alerts.length, trial_users: Object.keys(trialsData).length, pro_users: Object.keys(proUsers).length, last_check_ms: lastCheckMs, db: dbMode, db_error: dbLastError }));

// How many free trial alerts this user (Telegram chat ID, else device ID)
// has already used. The app reads this on startup so its local count can
// never go below what the server recorded.
app.get("/trial_status", (req, res) => {
    const key = trialKey(req.query.chatId, req.query.device_id);
    const used = key && trialsData[key] ? trialsData[key].used : 0;
    res.json({ trial_limit: TRIAL_LIMIT, trial_used: used, trial_remaining: Math.max(0, TRIAL_LIMIT - used), trial_exhausted: used >= TRIAL_LIMIT, is_pro: isPro(req.query.chatId, req.query.device_id) });
});
// Stripe webhook: called by Stripe when a subscription is paid (or
// cancelled). The app's payment links carry ?client_reference_id=<Telegram
// chat ID or device ID>, so Stripe tells us WHO paid. Signature verified
// with STRIPE_WEBHOOK_SECRET (Render env var). No secret = rejected.
app.post("/stripe-webhook", express.raw({ type: "application/json" }), async (req, res) => {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) return res.status(400).json({ error: "webhook not configured" });
    let event;
    try {
        event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], secret);
    } catch (e) {
        console.error("❌ Invalid Stripe signature:", e.message);
        return res.status(400).json({ error: "invalid signature" });
    }
    const obj = event.data.object || {};
    // Who paid: client_reference_id from the payment link (chat ID digits,
    // or a device UUID), or the same values in the session metadata.
    const ref = obj.client_reference_id || obj.metadata?.chatId || obj.metadata?.device_id || null;
    const key = ref == null ? null
        : /^\d+$/.test(String(ref)) ? "chat:" + String(ref)
        : (String(ref).startsWith("chat:") || String(ref).startsWith("device:")) ? String(ref)
        : "device:" + String(ref);
    if (event.type === "checkout.session.completed" && key) {
        proUsers[key] = { since: new Date().toISOString(), source: "stripe", subscription: obj.subscription || null, customer: obj.customer || null };
        await saveProUsers();
        console.log(`✅ Pro attivato per ${key}`);
    } else if ((event.type === "customer.subscription.created" || event.type === "customer.subscription.updated") && obj.id) {
        // The subscription itself carries the paid-period end date. Keep it
        // on the Pro record so expiry is enforced by date, not only by the
        // "deleted" event.
        for (const k of Object.keys(proUsers)) {
            if (proUsers[k].subscription === obj.id) {
                if (obj.status === "canceled" || obj.status === "unpaid" || obj.status === "incomplete" || obj.status === "incomplete_expired") {
                    delete proUsers[k];
                    console.log(`🚫 Pro rimosso per ${k} (abbonamento ${obj.status})`);
                } else {
                    proUsers[k].current_period_end = obj.current_period_end || proUsers[k].current_period_end || null;
                    proUsers[k].status = obj.status;
                    console.log(`🔄 Pro aggiornato per ${k}: scade ${proUsers[k].current_period_end ? new Date(proUsers[k].current_period_end * 1000).toISOString().slice(0, 10) : "?"}`);
                }
            }
        }
        await saveProUsers();
    } else if (event.type === "invoice.paid" && obj.subscription) {
        // Renewal: the paid invoice carries the new period end.
        const end = obj.lines?.data?.[0]?.period?.end || null;
        for (const k of Object.keys(proUsers)) {
            if (proUsers[k].subscription === obj.subscription && end) {
                proUsers[k].current_period_end = end;
                proUsers[k].status = "active";
                console.log(`🔄 Pro rinnovato per ${k}: scade ${new Date(end * 1000).toISOString().slice(0, 10)}`);
            }
        }
        await saveProUsers();
    } else if (event.type === "customer.subscription.deleted" && obj.id) {
        for (const k of Object.keys(proUsers)) {
            if (proUsers[k].subscription === obj.id) { delete proUsers[k]; console.log(`🚫 Pro rimosso per ${k} (abbonamento cancellato)`); }
        }
        await saveProUsers();
    }
    res.json({ received: true });
});

app.get("/", (req, res) => res.send("Backend running – Legge, monitora e messaggia alert."));

// === LOGICA MONITORAGGIO PREZZI ===
// Hyperliquid writes its 1000x coins with a lowercase k: kBONK, kPEPE,
// kSHIB, kLUNC, kFLOKI, kDOGS, kNEIRO (verified live 2026-12-29). The app
// sends symbols uppercase (KBONKUSDT), so stripping USDT gives KBONK —
// which Hyperliquid does not know, and the alert would never fire.
const HL_K_COINS = new Set(['kBONK', 'kPEPE', 'kSHIB', 'kLUNC', 'kFLOKI', 'kDOGS', 'kNEIRO']);
function hlCoin(symbol) {
    const base = symbol.replace(/USDT$/, "");
    if (base.length > 1 && base[0] === 'K' && HL_K_COINS.has('k' + base.slice(1))) return 'k' + base.slice(1);
    return base;
}
// === BATCHED PRICE CHECKS (2027-01-01) ===
// The old loop fetched the price ONCE PER ALERT, one after another:
// 1,000 alerts = 1,000 requests per tick, minutes per round, and the
// rounds piled up. Now the price is fetched ONCE PER EXCHANGE (4
// requests per tick at most), all alerts are evaluated in memory, and
// a tick never overlaps the previous one. 10,000 alerts cost the same
// 4 requests. If a batch fetch fails, that exchange falls back to one
// request per distinct symbol (the old behaviour), so a broken batch
// endpoint never kills the alerts.
let checkRunning = false;
let lastCheckMs = null;

// Price maps are keyed by the alert's symbol ("BTCUSDT"): each fetcher
// converts its exchange's native ids into that form.
async function fetchExchangePrices(exchange, symbols) {
    try {
        if (exchange === "binance") {
            const r = await axios.get("https://fapi.binance.com/fapi/v1/ticker/price", { timeout: 3000 });
            const map = new Map();
            for (const t of (Array.isArray(r.data) ? r.data : [])) {
                const p = parseFloat(t.price);
                if (t.symbol && isFinite(p)) map.set(t.symbol, p);
            }
            if (map.size > 0) return map;
        } else if (exchange === "hyperliquid") {
            // One allMids call returns every coin's price at once.
            const r = await axios.post("https://api.hyperliquid.xyz/info", { type: "allMids" }, { timeout: 3000 });
            const map = new Map();
            for (const [coin, mid] of Object.entries(r.data || {})) {
                const p = parseFloat(mid);
                // "kBONK" -> "KBONKUSDT", "BTC" -> "BTCUSDT".
                if (isFinite(p)) map.set(coin.toUpperCase() + "USDT", p);
            }
            if (map.size > 0) return map;
        } else if (exchange === "okx") {
            const r = await axios.get("https://www.okx.com/api/v5/market/tickers", { params: { instType: "SWAP" }, timeout: 3000 });
            const map = new Map();
            for (const t of (r.data?.data || [])) {
                const p = parseFloat(t.last);
                if (t.instId && isFinite(p)) map.set(t.instId.replace("-USDT-SWAP", "") + "USDT", p);
            }
            if (map.size > 0) return map;
        } else {
            // Bybit: up to 1000 tickers per page; linear USDT perps are
            // ~500, so one page is normally enough.
            const map = new Map();
            let cursor = "";
            for (let page = 0; page < 5; page++) {
                const r = await axios.get("https://api.bybit.com/v5/market/tickers", { params: { category: "linear", cursor: cursor || undefined }, timeout: 3000 });
                for (const t of (r.data?.result?.list || [])) {
                    const p = parseFloat(t.lastPrice);
                    if (t.symbol && isFinite(p)) map.set(t.symbol, p);
                }
                cursor = r.data?.result?.nextPageCursor || "";
                if (!cursor) break;
            }
            if (map.size > 0) return map;
        }
    } catch (e) {
        const status = e.response?.status;
        if (status === 451 || status === 403 || status === 429) {
            // The exchange refuses us outright (geo-block, rate limit):
            // per-symbol requests would fail the same way, so don't
            // waste a round on them — retry next tick.
            console.error(`Batch ${exchange} rifiutato (${status}), salto il fallback`);
            return new Map();
        }
        console.error(`Batch ${exchange} fallito, passo al per-simbolo:`, e.message);
    }
    return fetchPerSymbol(exchange, symbols);
}

// Fallback: one request per distinct symbol, 10 at a time.
async function fetchPerSymbol(exchange, symbols) {
    const map = new Map();
    const list = [...symbols];
    for (let i = 0; i < list.length; i += 10) {
        const chunk = list.slice(i, i + 10);
        const results = await Promise.all(chunk.map(async (sym) => {
            try {
                let price;
                if (exchange === "binance") {
                    const r = await axios.get(`https://fapi.binance.com/fapi/v1/ticker/price?symbol=${sym}`, { timeout: 3000 });
                    price = parseFloat(r.data.price);
                } else if (exchange === "hyperliquid") {
                    const r = await axios.post("https://api.hyperliquid.xyz/info", { type: "allMids" }, { timeout: 3000 });
                    price = parseFloat(r.data[hlCoin(sym)]);
                } else if (exchange === "okx") {
                    const instId = sym.replace(/USDT$/, "") + "-USDT-SWAP";
                    const r = await axios.get(`https://www.okx.com/api/v5/market/ticker?instId=${instId}`, { timeout: 3000 });
                    price = parseFloat(r.data?.data?.[0]?.last || 0);
                } else {
                    const r = await axios.get(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${sym}`, { timeout: 3000 });
                    price = parseFloat(r.data.result.list[0].lastPrice);
                }
                return [sym, price];
            } catch (e) { return [sym, NaN]; }
        }));
        for (const [sym, price] of results) if (isFinite(price)) map.set(sym, price);
    }
    return map;
}

// The Telegram message for a triggered alert. Returns true when the
// message was delivered; false leaves the alert to retry next tick.
async function sendAlertMessage(alert, currentPrice, precision) {
    try {
        // The trigger message shows the ALERT level (the price that was
        // crossed), not the sync-line price. The count is the alerts
        // left AFTER this one fired (it is still in the list at send
        // time, so subtract it).
        const level = alert.alert_price.toFixed(precision);
        const remaining = Math.max(0, countUserAlerts(alert.chatId, alert.device_id) - 1);
        const text = `🚨 <b>${alert.symbol} Approaching level!</b>\n\n` +
                     `<b>Level:</b> $${level}` +
                     breakLevelLine(alert.alert_price, alert.sync_price) +
                     breakDistanceLine(alert.alert_price, alert.sync_price, currentPrice) + `\n` +
                     `<b>Exchange:</b> ${alert.exchange.toUpperCase()}` +
                     `\n<b>Note:</b> ${escHtml(alert.note || "")}` +
                     `\n<b>Active alerts:</b> ${remaining}`;
        let link = "";
        let buttonText = "";
        if (alert.exchange === "bybit") {
            link = `intent://trade/usdt/${alert.symbol}#Intent;scheme=bybit;package=com.bybit.app;action=android.intent.action.VIEW;end`;
            buttonText = "📱 Open Trade";
        } else if (alert.exchange === "binance") {
            link = `intent://www.binance.com/en/futures/${alert.symbol}#Intent;package=com.binance.dev;action=android.intent.action.VIEW;end`;
            buttonText = "📱 Open Trade";
        } else if (alert.exchange === "hyperliquid") {
            // HYPERLIQUID APP 2027-01-02 — open the installed Hyperliquid
            // app (already logged in) instead of the website in the
            // browser, where the wallet has to be reconnected. Android
            // intent targeting the official app (package
            // xyz.hyperliquid.app); if the app is not installed it falls
            // back to the website.
            const hlWeb = `https://app.hyperliquid.xyz/trade/${hlCoin(alert.symbol)}`;
            link = `intent://app.hyperliquid.xyz/trade/${hlCoin(alert.symbol)}#Intent;scheme=https;package=xyz.hyperliquid.app;action=android.intent.action.VIEW;S.browser_fallback_url=${encodeURIComponent(hlWeb)};end`;
            buttonText = "📱 Open Trade";
        } else if (alert.exchange === "okx") {
            link = `https://www.okx.com/trade-swap/${alert.symbol.replace(/USDT$/, "").toLowerCase()}-usdt-swap`;
            buttonText = "📱 Open Trade";
        }
        // PHOTO 2027-01-01 — the trigger message carries the photo of
        // the charts (captured when the alert was set/moved). Telegram's
        // caption limit is 1024 chars, so the text is cut there if ever
        // needed. If the photo is gone or sendPhoto fails, fall back to
        // the text message so the alert is never lost.
        if (alert.photo_path && fs.existsSync(alert.photo_path)) {
            try {
                const form = new FormData();
                form.append("chat_id", String(alert.chatId));
                form.append("caption", text.slice(0, 1024));
                form.append("parse_mode", "HTML");
                form.append("photo", new Blob([fs.readFileSync(alert.photo_path)], { type: "image/jpeg" }), "alert.jpg");
                form.append("reply_markup", JSON.stringify({ inline_keyboard: [[{ text: buttonText, url: link }]] }));
                await axios.post(`https://api.telegram.org/bot${alert.token}/sendPhoto`, form, { timeout: 10000 });
                deleteAlertPhoto(alert.photo_path);
                return true;
            } catch (e) {
                console.error(`Errore invio foto alert ${alert.symbol}, ripiego sul testo:`, e.response?.data || e.message);
            }
        }
        await axios.post(`https://api.telegram.org/bot${alert.token}/sendMessage`, {
            chat_id: alert.chatId,
            text: text,
            parse_mode: "HTML",
            disable_web_page_preview: true,
            reply_markup: { inline_keyboard: [[{ text: buttonText, url: link }]] }
        }, { timeout: 3000 });
        // Delivered as text (no photo, or the photo send failed): the
        // photo is stale now, clean it up.
        if (alert.photo_path) deleteAlertPhoto(alert.photo_path);
        return true;
    } catch (e) {
        console.error(`Errore invio alert ${alert.symbol}:`, e.response?.data || e.message);
        return false;
    }
}

async function checkAlerts() {
    if (alertsData.active_alerts.length === 0) return;
    // A tick never overlaps the previous one: if the last tick is still
    // running, this one is skipped (not queued).
    if (checkRunning) return;
    checkRunning = true;
    const started = Date.now();
    try {
        // Distinct pairs per exchange.
        const byExchange = {};
        for (const a of alertsData.active_alerts) {
            if (a.triggered) continue;
            (byExchange[a.exchange] ||= new Set()).add(a.symbol);
        }
        const exchanges = Object.keys(byExchange);
        if (exchanges.length === 0) return;
        // All exchanges in parallel; one failing must not block the others.
        const settled = await Promise.allSettled(
            exchanges.map(ex => fetchExchangePrices(ex, byExchange[ex]))
        );
        const prices = new Map();
        for (let i = 0; i < exchanges.length; i++) {
            if (settled[i].status === "fulfilled") {
                for (const [sym, p] of settled[i].value) prices.set(sym, p);
            }
        }
        // Evaluate every alert in memory against the fetched prices.
        const crossed = [];
        for (const alert of alertsData.active_alerts) {
            if (alert.triggered) continue;
            const currentPrice = prices.get(alert.symbol);
            // No price this tick (delisted, exchange down): skip, keep
            // lastPrice, retry next tick.
            if (!isFinite(currentPrice)) continue;
            const precision = currentPrice < 1 ? 6 : 2;
            if (alert.lastPrice !== null) {
                const isCrossed = (alert.lastPrice < alert.alert_price && currentPrice >= alert.alert_price) ||
                                  (alert.lastPrice > alert.alert_price && currentPrice <= alert.alert_price);
                if (isCrossed) crossed.push({ alert, currentPrice, precision });
                else alert.lastPrice = currentPrice;
            } else {
                alert.lastPrice = currentPrice;
            }
        }
        // Send the Telegram messages in parallel, 10 at a time. Only a
        // delivered message marks the alert triggered; a failed send
        // leaves lastPrice untouched, so the next tick sees the crossing
        // again and retries.
        let changed = false;
        for (let i = 0; i < crossed.length; i += 10) {
            const chunk = crossed.slice(i, i + 10);
            const oks = await Promise.all(chunk.map(c => sendAlertMessage(c.alert, c.currentPrice, c.precision)));
            for (let j = 0; j < chunk.length; j++) {
                if (oks[j]) {
                    chunk[j].alert.triggered = true;
                    chunk[j].alert.lastPrice = chunk[j].currentPrice;
                    changed = true;
                }
            }
        }
        if (changed) {
            alertsData.active_alerts = alertsData.active_alerts.filter(a => !a.triggered);
            saveData();
        }
    } catch (e) {
        console.error("Errore checkAlerts:", e.message);
    } finally {
        lastCheckMs = Date.now() - started;
        checkRunning = false;
    }
}

async function startServer() {
    await initStorage();
    setInterval(checkAlerts, 5000);
    app.listen(PORT, () => {
        console.log(`🚀 Server pronto sulla porta ${PORT}`);
    });
}
startServer();
