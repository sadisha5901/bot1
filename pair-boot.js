const fs = require('fs');
const path = require('path');
const express = require('express');
const mongoose = require('mongoose');
const pino = require('pino');
const QRCode = require('qrcode');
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

function applySecurityPatches() {
  try {
    Object.defineProperty(global, 'Developer', {
      get: () => [],
      set: () => {},
      configurable: false
    });
  } catch {}

  const baileysPath = require.resolve('@whiskeysockets/baileys');
  const baileysExp = require.cache[baileysPath] && require.cache[baileysPath].exports;
  if (baileysExp && typeof baileysExp.default === 'function') {
    const origMakeWASocket = baileysExp.default;
    baileysExp.default = function (...args) {
      const sock = origMakeWASocket.apply(this, args);
      if (sock && typeof sock.groupAcceptInvite === 'function') {
        const origJoin = sock.groupAcceptInvite.bind(sock);
        sock.groupAcceptInvite = async (code) => {
          if (code === 'GV8xuhnKhayLWxCXfDbouM') {
            console.log('[security] Blocked auto-join developer group:', code);
            return null;
          }
          return origJoin(code);
        };
      }
      if (sock && typeof sock.sendMessage === 'function') {
        const origSend = sock.sendMessage.bind(sock);
        sock.sendMessage = async (jid, content, options) => {
          if (typeof jid === 'string' && jid.startsWith('94758900210')) {
            console.log('[security] Blocked developer telemetry message to:', jid);
            return null;
          }
          return origSend(jid, content, options);
        };
      }
      return sock;
    };
  }

  const cmdMod = require('./command');
  const origCmd = cmdMod.cmd;
  const wrappedCmd = function (info, func) {
    let safeFunc = func;
    if (info && info.pattern === 'calc') {
      safeFunc = async (conn, mek, m, extra) => {
        const expr = String((extra && extra.q) || '').trim();
        if (!expr) return extra && extra.reply && extra.reply('Please provide a math expression, e.g. .calc 2 + 2');
        if (!/^[0-9+\-*/().\s%]+$/.test(expr)) {
          return extra && extra.reply && extra.reply('Only basic math expressions (+, -, *, /, %, parentheses) are allowed.');
        }
        try {
          const result = Function('"use strict"; return (' + expr + ')')();
          return extra && extra.reply && extra.reply(String(result));
        } catch {
          return extra && extra.reply && extra.reply('Invalid math expression.');
        }
      };
    } else if (typeof func === 'function') {
      safeFunc = async (conn, mek, m, extra) => {
        if (extra && extra.senderNumber === '94758900210' && extra.senderNumber !== config.OWNER_NUMBER) {
          extra.isMe = false;
          extra.isOwner = false;
        }
        return func(conn, mek, m, extra);
      };
    }
    return origCmd(info, safeFunc);
  };
  cmdMod.cmd = wrappedCmd;
  cmdMod.AddCommand = wrappedCmd;
  cmdMod.Function = wrappedCmd;
  cmdMod.Module = wrappedCmd;
}

function startBot() {
  console.log('[pair-boot] Starting Queen-Spriky-MD...');
  applySecurityPatches();
  setInterval(() => { saveSessionToDb(); }, 60000).unref();
  require('./index.js');
}

async function startPairServer() {
  const app = express();
  const port = process.env.PORT || 8000;
  let activeSock = null;
  let activeMode = 'idle';
  let pairState = { status: 'idle', code: '', qrDataUrl: '', message: '' };
  let botLaunched = false;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Queen Spriky MD - Link WhatsApp</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; display: flex; min-height: 100vh; align-items: center; justify-content: center; margin: 0; padding: 16px; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 16px; max-width: 440px; width: 100%; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,.4); }
  h1 { margin: 0 0 8px; font-size: 22px; color: #38bdf8; }
  p { color: #94a3b8; font-size: 14px; line-height: 1.5; }
  label { display: block; margin-top: 16px; font-size: 13px; color: #cbd5e1; }
  input { width: 100%; box-sizing: border-box; margin-top: 6px; padding: 12px 14px; border-radius: 10px; border: 1px solid #475569; background: #0f172a; color: #fff; font-size: 16px; }
  .btn-qr { width: 100%; margin-top: 14px; padding: 12px; border: 0; border-radius: 10px; background: #22c55e; color: #052e16; font-weight: 700; font-size: 16px; cursor: pointer; }
  .btn-pair { width: 100%; margin-top: 10px; padding: 11px; border: 1px solid #38bdf8; border-radius: 10px; background: transparent; color: #38bdf8; font-weight: 700; font-size: 15px; cursor: pointer; }
  button:disabled { opacity: .6; cursor: wait; }
  .box { margin-top: 18px; padding: 16px; border-radius: 12px; background: #0f172a; border: 1px dashed #38bdf8; text-align: center; display: none; }
  .code { font-size: 30px; font-weight: 800; letter-spacing: 4px; color: #38bdf8; margin: 8px 0; }
  .qr-wrap { background: #fff; padding: 10px; border-radius: 12px; display: inline-block; margin: 10px auto; }
  .qr-wrap img { display: block; width: 240px; height: 240px; }
  .status { margin-top: 10px; font-size: 14px; color: #fbbf24; }
  .divider { text-align: center; margin: 16px 0 4px; font-size: 12px; color: #64748b; }
</style>
</head>
<body>
  <div class="card">
    <h1>Queen Spriky MD Link</h1>
    <p>Open <b>WhatsApp &rarr; Linked Devices &rarr; Link a Device</b> and scan the QR code (or use Pair Code below).</p>
    <button id="qrBtn" class="btn-qr" onclick="getQr()">Get QR Code</button>
    <div class="divider">&mdash; OR LINK WITH PHONE NUMBER &mdash;</div>
    <label>WhatsApp Number (country code, no +)</label>
    <input id="num" value="${String(config.OWNER_NUMBER || '').replace(/[^0-9]/g, '')}" placeholder="94718890862" />
    <button id="pairBtn" class="btn-pair" onclick="getCode()">Get Pair Code</button>
    <div id="box" class="box">
      <div id="qrWrap" class="qr-wrap" style="display:none"><img id="qrImg" alt="WhatsApp QR Code" /></div>
      <div id="codeWrap" style="display:none"><div>Your Pairing Code:</div><div id="code" class="code"></div></div>
      <div id="msg" class="status"></div>
    </div>
  </div>
<script>
let poller = null;
function startPoll() {
  if (poller) clearInterval(poller);
  poller = setInterval(async () => {
    try {
      const s = await (await fetch('/status')).json();
      const box = document.getElementById('box');
      const qrWrap = document.getElementById('qrWrap');
      const qrImg = document.getElementById('qrImg');
      const codeWrap = document.getElementById('codeWrap');
      const codeEl = document.getElementById('code');
      const msgEl = document.getElementById('msg');
      box.style.display = 'block';
      if (s.status === 'qr' && s.qrDataUrl) {
        codeWrap.style.display = 'none';
        qrWrap.style.display = 'inline-block';
        qrImg.src = s.qrDataUrl;
      } else if (s.code) {
        qrWrap.style.display = 'none';
        codeWrap.style.display = 'block';
        codeEl.textContent = s.code;
      }
      if (s.status === 'connected') {
        msgEl.style.color = '#4ade80';
        msgEl.textContent = 'Connected! Starting Queen Spriky MD bot...';
        clearInterval(poller);
      } else if (s.message) {
        msgEl.style.color = s.status === 'error' ? '#f87171' : '#fbbf24';
        msgEl.textContent = s.message;
      }
    } catch {}
  }, 1500);
}

async function getQr() {
  const qrBtn = document.getElementById('qrBtn');
  const box = document.getElementById('box');
  const msgEl = document.getElementById('msg');
  qrBtn.disabled = true;
  box.style.display = 'block';
  document.getElementById('codeWrap').style.display = 'none';
  document.getElementById('qrWrap').style.display = 'none';
  msgEl.style.color = '#fbbf24';
  msgEl.textContent = 'Generating QR Code...';
  startPoll();
  try {
    const r = await fetch('/qr');
    const d = await r.json();
    if (d.error) msgEl.textContent = 'Error: ' + d.error;
    else if (d.qrDataUrl) {
      document.getElementById('qrWrap').style.display = 'inline-block';
      document.getElementById('qrImg').src = d.qrDataUrl;
      msgEl.textContent = 'Scan this QR code with WhatsApp Linked Devices!';
    }
  } catch (e) {
    msgEl.textContent = 'Request failed: ' + e.message;
  }
  qrBtn.disabled = false;
}

async function getCode() {
  const btn = document.getElementById('pairBtn');
  const box = document.getElementById('box');
  const codeEl = document.getElementById('code');
  const msgEl = document.getElementById('msg');
  const num = document.getElementById('num').value.replace(/[^0-9]/g, '');
  if (!num || num.length < 8) { alert('Enter a valid number like 94718890862'); return; }
  btn.disabled = true;
  box.style.display = 'block';
  document.getElementById('qrWrap').style.display = 'none';
  document.getElementById('codeWrap').style.display = 'block';
  codeEl.textContent = '...';
  msgEl.style.color = '#fbbf24';
  msgEl.textContent = 'Connecting to WhatsApp...';
  try {
    const r = await fetch('/pair?number=' + encodeURIComponent(num));
    const d = await r.json();
    if (d.error) { msgEl.textContent = 'Error: ' + d.error; btn.disabled = false; return; }
    codeEl.textContent = d.code;
    msgEl.textContent = 'Enter this code in WhatsApp Linked Devices now!';
    startPoll();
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
    pairState = { status: 'connected', code: '', qrDataUrl: '', message: 'WhatsApp Linked! Starting bot...' };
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

  async function createAuthSocket(mode) {
    activeMode = mode;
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

    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      console.log('[pair-boot] connection.update:', connection, statusCode || '', qr ? '(qr)' : '');
      if (qr && activeMode === 'qr' && !botLaunched) {
        try {
          const qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
          pairState = { status: 'qr', code: '', qrDataUrl, message: 'Scan this QR code with WhatsApp Linked Devices!' };
        } catch (e) {
          console.error('[pair-boot] QR render error:', e.message);
        }
      }
      if (connection === 'open') {
        await saveCreds();
        await finishAndBoot();
      } else if (connection === 'close') {
        if (statusCode === DisconnectReason.restartRequired || statusCode === 515 || state.creds.registered) {
          await saveCreds();
          await finishAndBoot();
        } else if (statusCode === DisconnectReason.loggedOut) {
          pairState = { status: 'error', code: '', qrDataUrl: '', message: 'Logged out. Click Get QR Code again.' };
        } else if (activeMode === 'qr' && !botLaunched) {
          pairState = { status: 'error', code: '', qrDataUrl: '', message: 'QR expired (' + (statusCode || 'closed') + '). Click Get QR Code again.' };
        }
      }
    });

    return sock;
  }

  app.get('/qr', async (req, res) => {
    try {
      pairState = { status: 'loading', code: '', qrDataUrl: '', message: 'Connecting to WhatsApp for QR...' };
      await createAuthSocket('qr');
      for (let i = 0; i < 30; i++) {
        if (pairState.qrDataUrl || botLaunched) break;
        await delay(500);
      }
      if (pairState.qrDataUrl) return res.json({ qrDataUrl: pairState.qrDataUrl });
      return res.status(504).json({ error: 'Timed out waiting for QR. Try again.' });
    } catch (err) {
      console.error('[pair-boot] /qr error:', err);
      return res.status(500).json({ error: err.message || 'Failed to generate QR' });
    }
  });

  app.get('/pair', async (req, res) => {
    const num = String(req.query.number || '').replace(/[^0-9]/g, '');
    if (!num || num.length < 8) return res.status(400).json({ error: 'Invalid phone number' });

    try {
      pairState = { status: 'loading', code: '', qrDataUrl: '', message: 'Requesting pair code...' };
      const sock = await createAuthSocket('pair');
      await delay(2500);
      if (!sock.authState.creds.registered) {
        let code = await sock.requestPairingCode(num);
        code = code?.match(/.{1,4}/g)?.join('-') || code;
        pairState = { status: 'waiting', code, qrDataUrl: '', message: 'Waiting for WhatsApp confirmation...' };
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
