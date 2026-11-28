const fs = require('fs');
const path = require('path');
const express = require('express');
const mongoose = require('mongoose');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  Browsers,
  DisconnectReason,
  delay
} = require('@whiskeysockets/baileys');
const config = require('./config');

const SESSION_DIR = path.join(__dirname, 'session');
fs.mkdirSync(SESSION_DIR, { recursive: true });

let dbConn = null;
let WaSession = null;

async function initDb() {
  if (!config.MONGODB) return null;
  if (dbConn) return WaSession;
  dbConn = await mongoose.createConnection(config.MONGODB).asPromise();
  const schema = new mongoose.Schema({
    key: { type: String, unique: true },
    files: { type: mongoose.Schema.Types.Mixed, default: {} }
  });
  WaSession = dbConn.model('WaSession', schema);
  return WaSession;
}

async function saveSessionToDb() {
  try {
    const Model = await initDb();
    if (!Model) return;
    if (!fs.existsSync(path.join(SESSION_DIR, 'creds.json'))) return;
    const files = {};
    for (const name of fs.readdirSync(SESSION_DIR)) {
      if (!name.endsWith('.json')) continue;
      files[name] = fs.readFileSync(path.join(SESSION_DIR, name), 'utf8');
    }
    await Model.findOneAndUpdate(
      { key: 'primary' },
      { key: 'primary', files },
      { upsert: true, new: true }
    );
    console.log('[pair-boot] Session backed up to MongoDB (' + Object.keys(files).length + ' files)');
  } catch (e) {
    console.error('[pair-boot] DB save error:', e.message);
  }
}

async function restoreSessionFromDb() {
  try {
    const Model = await initDb();
    if (!Model) return false;
    const doc = await Model.findOne({ key: 'primary' }).lean();
    if (!doc || !doc.files || !doc.files['creds.json']) return false;
    for (const [name, content] of Object.entries(doc.files)) {
      if (typeof content === 'string') {
        fs.writeFileSync(path.join(SESSION_DIR, name), content, 'utf8');
      }
    }
    console.log('[pair-boot] Restored session from MongoDB (' + Object.keys(doc.files).length + ' files)');
    return true;
  } catch (e) {
    console.error('[pair-boot] DB restore error:', e.message);
    return false;
  }
}

function startBot() {
  console.log('[pair-boot] Starting Queen-Spriky-MD...');
  setInterval(() => { saveSessionToDb(); }, 60000).unref();
  require('./index.js');
}

async function startPairServer() {
  const app = express();
  const port = process.env.PORT || 8000;
  let activeSock = null;
  let pairState = { status: 'idle', code: '', message: '' };
  let botLaunched = false;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Queen Spriky MD - Pair WhatsApp</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; display: flex; min-height: 100vh; align-items: center; justify-content: center; margin: 0; padding: 16px; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 16px; max-width: 440px; width: 100%; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,.4); }
  h1 { margin: 0 0 8px; font-size: 22px; color: #38bdf8; }
  p { color: #94a3b8; font-size: 14px; line-height: 1.5; }
  label { display: block; margin-top: 16px; font-size: 13px; color: #cbd5e1; }
  input { width: 100%; box-sizing: border-box; margin-top: 6px; padding: 12px 14px; border-radius: 10px; border: 1px solid #475569; background: #0f172a; color: #fff; font-size: 16px; }
  button { width: 100%; margin-top: 14px; padding: 12px; border: 0; border-radius: 10px; background: #22c55e; color: #052e16; font-weight: 700; font-size: 16px; cursor: pointer; }
  button:disabled { opacity: .6; cursor: wait; }
  .code-box { margin-top: 18px; padding: 16px; border-radius: 12px; background: #0f172a; border: 1px dashed #38bdf8; text-align: center; display: none; }
  .code { font-size: 30px; font-weight: 800; letter-spacing: 4px; color: #38bdf8; margin: 8px 0; }
  .status { margin-top: 12px; font-size: 14px; color: #fbbf24; }
</style>
</head>
<body>
  <div class="card">
    <h1>Queen Spriky MD Pair</h1>
    <p>Enter your WhatsApp number with country code (no <code>+</code>, e.g. <code>94718890862</code>). Then open <b>WhatsApp &rarr; Linked Devices &rarr; Link a Device &rarr; Link with phone number instead</b>.</p>
    <label>WhatsApp Number</label>
    <input id="num" value="${String(config.OWNER_NUMBER || '').replace(/[^0-9]/g, '')}" placeholder="94718890862" />
    <button id="btn" onclick="getCode()">Get Pair Code</button>
    <div id="box" class="code-box">
      <div>Your Pairing Code:</div>
      <div id="code" class="code"></div>
      <div id="msg" class="status"></div>
    </div>
  </div>
<script>
let poller = null;
async function getCode() {
  const btn = document.getElementById('btn');
  const box = document.getElementById('box');
  const codeEl = document.getElementById('code');
  const msgEl = document.getElementById('msg');
  const num = document.getElementById('num').value.replace(/[^0-9]/g, '');
  if (!num || num.length < 8) { alert('Enter a valid number like 94718890862'); return; }
  btn.disabled = true;
  box.style.display = 'block';
  codeEl.textContent = '...';
  msgEl.textContent = 'Connecting to WhatsApp...';
  try {
    const r = await fetch('/pair?number=' + encodeURIComponent(num));
    const d = await r.json();
    if (d.error) { msgEl.textContent = 'Error: ' + d.error; btn.disabled = false; return; }
    codeEl.textContent = d.code;
    msgEl.textContent = 'Enter this code in WhatsApp Linked Devices now!';
    if (poller) clearInterval(poller);
    poller = setInterval(async () => {
      try {
        const s = await (await fetch('/status')).json();
        if (s.status === 'connected') {
          msgEl.style.color = '#4ade80';
          msgEl.textContent = 'Connected! Starting Queen Spriky MD bot...';
          clearInterval(poller);
        } else if (s.message) {
          msgEl.textContent = s.message;
        }
      } catch {}
    }, 2000);
  } catch (e) {
    msgEl.textContent = 'Request failed: ' + e.message;
  }
  btn.disabled = false;
}
</script>
</body>
</html>`;

  app.get('/', (req, res) => res.type('html').send(html));
  app.get('/status', (req, res) => res.json(pairState));

  let server = null;

  async function finishAndBoot() {
    if (botLaunched) return;
    botLaunched = true;
    pairState = { status: 'connected', code: pairState.code, message: 'WhatsApp Linked! Starting bot...' };
    await saveSessionToDb();
    try { if (activeSock) activeSock.ws.close(); } catch {}
    setTimeout(() => {
      if (server) {
        server.close(() => setTimeout(startBot, 1500));
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      } else {
        setTimeout(startBot, 1500);
      }
    }, 1000);
  }

  app.get('/pair', async (req, res) => {
    const num = String(req.query.number || '').replace(/[^0-9]/g, '');
    if (!num || num.length < 8) return res.status(400).json({ error: 'Invalid phone number' });

    try {
      try { if (activeSock) activeSock.ws.close(); } catch {}
      for (const f of fs.readdirSync(SESSION_DIR)) {
        if (f.endsWith('.json')) fs.unlinkSync(path.join(SESSION_DIR, f));
      }

      const { version } = await fetchLatestBaileysVersion();
      const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
      const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        browser: Browsers.ubuntu('Chrome'),
        auth: state
      });
      activeSock = sock;

      sock.ev.on('creds.update', async () => {
        await saveCreds();
      });

      sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        console.log('[pair-boot] pair connection.update:', connection, statusCode || '');
        if (connection === 'open') {
          await saveCreds();
          await finishAndBoot();
        } else if (connection === 'close') {
          if (statusCode === DisconnectReason.restartRequired || statusCode === 515 || state.creds.registered) {
            await saveCreds();
            await finishAndBoot();
          } else if (statusCode === DisconnectReason.loggedOut) {
            pairState = { status: 'error', code: '', message: 'Logged out. Try again.' };
          }
        }
      });

      await delay(2500);
      if (!sock.authState.creds.registered) {
        let code = await sock.requestPairingCode(num);
        code = code?.match(/.{1,4}/g)?.join('-') || code;
        pairState = { status: 'waiting', code, message: 'Waiting for WhatsApp confirmation...' };
        return res.json({ code });
      }
      return res.json({ error: 'Already registered' });
    } catch (err) {
      console.error('[pair-boot] /pair error:', err);
      return res.status(500).json({ error: err.message || 'Failed to request pair code' });
    }
  });

  server = app.listen(port, () => {
    console.log('[pair-boot] Pair server listening on port ' + port);
  });
}

(async () => {
  try {
    if (fs.existsSync(path.join(SESSION_DIR, 'creds.json'))) {
      return startBot();
    }
    const restored = await restoreSessionFromDb();
    if (restored) {
      return startBot();
    }
    if (config.SESSION_ID && config.SESSION_ID.includes('#')) {
      return startBot();
    }
    await startPairServer();
  } catch (e) {
    console.error('[pair-boot] Fatal startup error:', e);
    process.exit(1);
  }
})();
