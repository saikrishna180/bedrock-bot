// DonutSMP Java AFK bots: join, stay online, auto-reconnect. Live dashboard with Connect / Disconnect buttons.
// Works on your PC and on Railway (npm start). No variables required.
const express = require('express');
const mineflayer = require('mineflayer');
const fs = require('fs');

process.on('uncaughtException', (err) => console.error('⚠️ Uncaught Exception:', err && err.stack ? err.stack : err));
process.on('unhandledRejection', (r) => console.error('⚠️ Unhandled Rejection:', r));

const app = express();
const PORT = process.env.PORT || 8080;

const TARGET_HOST = 'donutsmp.net';
const TARGET_PORT = 25565;
// DonutSMP accepts 1.20+ (1.21.11 recommended). mineflayer must support the version you pick.
// If you get "unsupported protocol/version" errors, try: MC_VERSION=1.21.1  (PowerShell: $env:MC_VERSION="1.21.1")
const MC_VERSION = process.env.MC_VERSION || '1.21.4';

// ---- Tuning ---------------------------------------------------------------
const RECONNECT_BASE_MS = 8000;
const RECONNECT_MAX_MS = 60000;
const KICK_COOLDOWN_MS = 25000;
const ALREADY_ONLINE_COOLDOWN_MS = 45000;
const CONNECT_STUCK_MS = 90000;
const SILENCE_TIMEOUT_MS = 60000;
const STABLE_AFTER_MS = 60000;
// Physics stays OFF: the bot just sits there and sends no movement packets (avoids
// "invalid_player_movement" kicks). PHYSICS=1 turns mineflayer's movement simulation back on.
const PHYSICS = process.env.PHYSICS === '1';
// Outgoing packets that report the player's position/rotation. The bot never sends these,
// so the server can never reject its movement. Teleport confirms and keep-alives still go through.
const BLOCKED_MOVEMENT_PACKETS = new Set([
  'position', 'position_look', 'look', 'flying',
  'move_player_pos', 'move_player_pos_rot', 'move_player_rot', 'move_player_status_only'
]);
// ---------------------------------------------------------------------------

const botsConfig = [
  { id: 1, label: 'Java Bot 1', username: 'java.bot1@outlook.com', folder: './java-profiles/bot1' },
  { id: 2, label: 'Java Bot 2', username: 'java.bot2@outlook.com', folder: './java-profiles/bot2' }
];

botsConfig.forEach((cfg) => {
  if (!fs.existsSync(cfg.folder)) fs.mkdirSync(cfg.folder, { recursive: true });
});

// phase: offline | connecting | login | online | waiting
const bots = botsConfig.map((cfg) => ({
  ...cfg,
  enabled: false,
  phase: 'offline',
  mc: null,
  gen: 0,
  loginData: null,
  connectStartedAt: 0,
  lastPacketAt: 0,
  sawPacket: false,
  onlineSince: 0,
  attempts: 0,
  nextAttemptAt: 0,
  kickUntil: 0,
  reconnectTimer: null,
  lastEvent: ''
}));

const log = (bot, msg) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${bot.label}: ${msg}`);

// ---------------------------------------------------------------------------
// Real-time dashboard (SSE)
// ---------------------------------------------------------------------------
const sseClients = new Set();
let pushScheduled = false;

function statusText(bot) {
  return { online: 'Online', login: 'Awaiting Login', connecting: 'Connecting...', waiting: 'Reconnecting' }[bot.phase] || 'Offline';
}

function snapshot() {
  const now = Date.now();
  return {
    now,
    target: { host: TARGET_HOST, port: TARGET_PORT, version: MC_VERSION },
    bots: bots.map((b) => ({
      id: b.id,
      label: b.label,
      username: b.username,
      phase: b.phase,
      status: statusText(b),
      uptimeSec: b.phase === 'online' ? Math.floor((now - b.onlineSince) / 1000) : null,
      retryInSec: b.phase === 'waiting' ? Math.max(0, Math.ceil((b.nextAttemptAt - now) / 1000)) : null,
      attempts: b.attempts,
      lastEvent: b.lastEvent,
      verification_uri: b.loginData ? b.loginData.verification_uri : null,
      user_code: b.loginData ? b.loginData.user_code : null
    }))
  };
}

function push() {
  if (pushScheduled) return;
  pushScheduled = true;
  setTimeout(() => {
    pushScheduled = false;
    if (sseClients.size === 0) return;
    const data = `data: ${JSON.stringify(snapshot())}\n\n`;
    for (const res of sseClients) {
      try { res.write(data); } catch (e) { sseClients.delete(res); }
    }
  }, 30);
}
setInterval(push, 1000);

// ---------------------------------------------------------------------------
// Connection logic
// ---------------------------------------------------------------------------
function teardown(bot) {
  if (bot.mc) {
    const mc = bot.mc;
    bot.mc = null;
    try {
      mc.removeAllListeners();
      mc.on('error', () => {});
      if (mc._client) {
        mc._client.removeAllListeners();
        mc._client.on('error', () => {});
      }
      mc.end();
    } catch (e) {}
  }
  bot.loginData = null;
}

function handleDown(bot, gen, reason) {
  if (bot.gen !== gen || bot.phase === 'waiting' || bot.phase === 'offline') return;

  teardown(bot);
  bot.lastEvent = reason;
  log(bot, `down: ${reason}`);

  if (/banned/i.test(reason)) {
    bot.enabled = false;
    bot.phase = 'offline';
    log(bot, '🚫 looks like a ban - auto-reconnect stopped for this bot.');
    push();
    return;
  }

  if (!bot.enabled) {
    bot.phase = 'offline';
    push();
    return;
  }

  bot.attempts++;
  const now = Date.now();
  const backoff = Math.min(RECONNECT_BASE_MS * 2 ** Math.min(bot.attempts - 1, 4), RECONNECT_MAX_MS);
  const delay = Math.max(backoff, bot.kickUntil - now);

  bot.phase = 'waiting';
  bot.nextAttemptAt = now + delay;
  clearTimeout(bot.reconnectTimer);
  bot.reconnectTimer = setTimeout(() => connect(bot), delay);
  log(bot, `reconnecting in ${Math.round(delay / 1000)}s (attempt ${bot.attempts})`);
  push();
}

function connect(bot) {
  if (!bot.enabled) return;

  clearTimeout(bot.reconnectTimer);
  bot.reconnectTimer = null;
  teardown(bot);

  const gen = ++bot.gen;
  bot.phase = 'connecting';
  bot.connectStartedAt = Date.now();
  bot.lastPacketAt = Date.now();
  bot.sawPacket = false;
  bot.nextAttemptAt = 0;
  log(bot, `connecting to ${TARGET_HOST}:${TARGET_PORT} (MC ${MC_VERSION})...`);
  push();

  let mc;
  try {
    mc = mineflayer.createBot({
      host: TARGET_HOST,
      port: TARGET_PORT,
      username: bot.username,
      auth: 'microsoft',
      version: MC_VERSION,
      profilesFolder: bot.folder,
      checkTimeoutInterval: 60000,
      onMsaCode: (data) => {
        if (bot.gen !== gen) return;
        bot.loginData = {
          verification_uri: data.verification_uri || 'https://www.microsoft.com/link',
          user_code: data.user_code
        };
        bot.phase = 'login';
        console.log(`\n=== MICROSOFT LOGIN FOR ${bot.label} (${bot.username}) ===`);
        console.log(`🔗 Link: ${bot.loginData.verification_uri}`);
        console.log(`🔢 Code: ${bot.loginData.user_code}`);
        console.log('======================================================\n');
        push();
      }
    });
  } catch (err) {
    handleDown(bot, gen, `failed to start: ${err.message}`);
    return;
  }

  bot.mc = mc;
  const alive = () => bot.gen === gen && bot.mc === mc;
  const applyPhysics = () => { try { mc.physicsEnabled = PHYSICS; } catch (e) {} };
  applyPhysics();

  if (!PHYSICS && mc._client && typeof mc._client.write === 'function') {
    const origWrite = mc._client.write.bind(mc._client);
    mc._client.write = (name, params) => {
      if (BLOCKED_MOVEMENT_PACKETS.has(name)) return;
      return origWrite(name, params);
    };
  }

  if (mc._client) {
    mc._client.on('packet', () => {
      if (!alive()) return;
      bot.sawPacket = true;
      bot.lastPacketAt = Date.now();
    });
  }

  mc.on('login', () => {
    if (!alive()) return;
    applyPhysics();
    bot.loginData = null;
    if (bot.phase === 'login') bot.phase = 'connecting';
    bot.connectStartedAt = Date.now();
    push();
  });

  mc.on('respawn', applyPhysics);
  mc.on('spawn', () => {
    if (!alive()) return;
    applyPhysics();
    if (bot.phase === 'online') return;
    bot.phase = 'online';
    bot.onlineSince = Date.now();
    bot.lastPacketAt = Date.now();
    bot.loginData = null;
    bot.lastEvent = '';
    log(bot, `✅ spawned on ${TARGET_HOST}:${TARGET_PORT}`);
    push();
  });

  mc.on('kicked', (reason) => {
    if (!alive()) return;
    let text = typeof reason === 'string' ? reason : JSON.stringify(reason);
    try { // make the chat component readable (handles both JSON and the newer NBT-style format)
      const raw = typeof reason === 'string' ? reason : JSON.stringify(reason);
      const parts = [];
      const re = /"(?:translate|text)"\s*:\s*(?:\{\s*"type"\s*:\s*"string"\s*,\s*"value"\s*:\s*)?"((?:[^"\\]|\\.)*)"/g;
      let m;
      while ((m = re.exec(raw))) parts.push(m[1]);
      const readable = parts.join(' ').trim();
      if (readable) text = readable;
    } catch (e) {}
    bot.kickUntil = Date.now() + (/already (online|connected|logged)/i.test(text) ? ALREADY_ONLINE_COOLDOWN_MS : KICK_COOLDOWN_MS);
    bot.lastEvent = `Kicked: ${text}`;
    log(bot, `⚠️ kicked: ${text}`);
    setTimeout(() => handleDown(bot, gen, `Kicked: ${text}`), 3000); // safety net; 'end' normally follows
  });

  mc.on('error', (err) => {
    if (!alive()) return;
    const msg = err && err.message ? err.message : String(err);
    log(bot, `❌ error: ${msg}`);
    bot.lastEvent = `Error: ${msg}`;
    push();
  });

  mc.on('end', (reason) => {
    handleDown(bot, gen, bot.lastEvent && bot.lastEvent.startsWith('Kicked') ? bot.lastEvent : `connection closed${reason ? ' (' + reason + ')' : ''}`);
  });
}

function requestConnect(bot) {
  bot.enabled = true;
  bot.kickUntil = 0;
  if (bot.mc) return;
  bot.attempts = 0;
  connect(bot);
}

function requestDisconnect(bot) {
  bot.enabled = false;
  bot.gen++;
  clearTimeout(bot.reconnectTimer);
  bot.reconnectTimer = null;
  teardown(bot);
  bot.phase = 'offline';
  bot.attempts = 0;
  bot.kickUntil = 0;
  bot.lastEvent = '';
  log(bot, '🛑 disconnected, auto-reconnect paused.');
  push();
}

// Watchdog for zombie connections
setInterval(() => {
  const now = Date.now();
  for (const bot of bots) {
    if (!bot.enabled || !bot.mc) continue;
    if (bot.phase === 'connecting' && now - bot.connectStartedAt > CONNECT_STUCK_MS) {
      handleDown(bot, bot.gen, 'connect timeout');
    } else if (bot.phase === 'online') {
      if (bot.sawPacket && now - bot.lastPacketAt > SILENCE_TIMEOUT_MS) {
        handleDown(bot, bot.gen, `no packets from server for ${Math.round((now - bot.lastPacketAt) / 1000)}s`);
      } else if (bot.attempts > 0 && now - bot.onlineSince > STABLE_AFTER_MS) {
        bot.attempts = 0;
      }
    }
  }
}, 3000);

// ---------------------------------------------------------------------------
// HTTP API + dashboard
// ---------------------------------------------------------------------------
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.get('/events', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders();
  res.write('retry: 2000\n\n');
  res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

app.get('/status', (req, res) => res.json(snapshot()));

app.post('/bot/:id/:action', (req, res) => {
  const bot = bots.find((b) => b.id === parseInt(req.params.id, 10));
  if (!bot) return res.status(404).json({ error: 'Bot not found' });
  if (req.params.action === 'connect') requestConnect(bot);
  else if (req.params.action === 'disconnect') requestDisconnect(bot);
  else return res.status(400).json({ error: 'Invalid action' });
  res.json({ success: true });
});

app.post('/bots/:action', (req, res) => {
  const action = req.params.action;
  if (action === 'connect') {
    bots.forEach((bot, idx) => {
      bot.enabled = true;
      setTimeout(() => { if (bot.enabled) requestConnect(bot); }, idx * 5000);
    });
  } else if (action === 'disconnect') {
    bots.forEach(requestDisconnect);
  } else {
    return res.status(400).json({ error: 'Invalid action' });
  }
  push();
  res.json({ success: true });
});

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DonutSMP Java Bot Controller</title>
  <style>
    body { margin:0; padding:32px; font-family:system-ui,-apple-system,sans-serif; background:#090d16; color:#f8fafc; }
    .wrap { max-width:900px; margin:0 auto; }
    h1 { margin:0 0 6px 0; font-size:2rem; }
    .sub { color:#94a3b8; margin:0 0 18px 0; }
    .target-pill { display:inline-block; background:#111827; border:1px solid #334155; border-radius:8px; padding:8px 14px; font-size:.85rem; color:#38bdf8; margin-bottom:20px; }
    .banner { background:#7f1d1d; border:1px solid #f87171; color:#fecaca; padding:10px 14px; border-radius:8px; margin-bottom:16px; font-size:.9rem; }
    .top-actions { display:flex; gap:12px; margin-bottom:24px; flex-wrap:wrap; }
    .grid { display:grid; grid-template-columns:repeat(2,1fr); gap:20px; }
    @media (max-width:640px){ .grid{ grid-template-columns:1fr;} }
    .card { background:#111827; border:1px solid #1f2937; border-radius:14px; padding:20px; }
    .card h2 { margin:0 0 4px 0; font-size:1.15rem; }
    .acct { color:#94a3b8; font-size:.82rem; margin-bottom:12px; word-break:break-all; }
    .status { font-weight:700; margin-bottom:6px; font-size:.95rem; }
    .detail { color:#94a3b8; font-size:.78rem; min-height:1.1em; margin-bottom:10px; word-break:break-word; }
    .online { color:#4ade80; } .offline { color:#f87171; } .connecting,.login { color:#38bdf8; } .waiting { color:#fbbf24; }
    .login-box { background:#090d16; border:1px solid #38bdf8; border-radius:8px; padding:10px; margin-bottom:12px; font-size:.8rem; }
    .login-row { display:flex; justify-content:space-between; align-items:center; gap:8px; margin-top:6px; }
    .copy-btn { background:#38bdf8; color:#090d16; padding:4px 8px; font-size:.72rem; border-radius:6px; font-weight:700; cursor:pointer; border:none; }
    .btns { display:flex; gap:10px; margin-top:12px; }
    button.action { border:none; border-radius:8px; padding:10px 14px; font-weight:600; cursor:pointer; }
    .connect { background:#16a34a; color:#fff; flex:1; }
    .disconnect { background:#dc2626; color:#fff; flex:1; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>DonutSMP Java Controller</h1>
    <p class="sub">2 Java Microsoft Accounts &bull; Strict Auto-Reconnect &bull; Live status</p>
    <div class="target-pill" id="target">Target: ...</div>
    <div class="banner" id="banner" hidden>Lost connection to the controller server &mdash; statuses below may be stale. Retrying...</div>
    <div class="top-actions">
      <button class="action connect" id="all-on">Connect All</button>
      <button class="action disconnect" id="all-off">Disconnect All</button>
    </div>
    <div class="grid" id="grid"></div>
  </div>
  <script>
    var grid = document.getElementById('grid');
    var banner = document.getElementById('banner');
    var cards = {};
    var lastMsg = Date.now();

    function el(tag, cls, text) {
      var e = document.createElement(tag);
      if (cls) e.className = cls;
      if (text !== undefined) e.textContent = text;
      return e;
    }
    function post(url) { return fetch(url, { method: 'POST' }); }
    function fmt(sec) {
      var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
      return (h ? h + 'h ' : '') + (h || m ? m + 'm ' : '') + s + 's';
    }
    function copy(text, btn) {
      navigator.clipboard.writeText(text).then(function () {
        var prev = btn.textContent; btn.textContent = 'Copied';
        setTimeout(function () { btn.textContent = prev; }, 1500);
      });
    }
    function build(bot) {
      var card = el('div', 'card');
      card.appendChild(el('h2', '', bot.label));
      card.appendChild(el('div', 'acct', bot.username));
      var status = el('div', 'status offline', 'Status: Offline');
      var detail = el('div', 'detail', '');
      var login = el('div', '');
      var btns = el('div', 'btns');
      var on = el('button', 'action connect', 'Connect');
      var off = el('button', 'action disconnect', 'Disconnect');
      on.onclick = function () { post('/bot/' + bot.id + '/connect'); };
      off.onclick = function () { post('/bot/' + bot.id + '/disconnect'); };
      btns.appendChild(on); btns.appendChild(off);
      card.appendChild(status); card.appendChild(detail); card.appendChild(login); card.appendChild(btns);
      grid.appendChild(card);
      return { status: status, detail: detail, login: login, loginKey: '' };
    }
    function render(s) {
      document.getElementById('target').textContent = 'Target: ' + s.target.host + ':' + s.target.port + ' (Java, MC ' + s.target.version + ')';
      s.bots.forEach(function (b) {
        var c = cards[b.id] || (cards[b.id] = build(b));
        var text = b.status;
        if (b.phase === 'online' && b.uptimeSec !== null) text += ' \\u2022 ' + fmt(b.uptimeSec);
        if (b.phase === 'waiting') text += ' in ' + b.retryInSec + 's';
        c.status.textContent = 'Status: ' + text;
        c.status.className = 'status ' + b.phase;
        var d = b.lastEvent ? 'Last: ' + b.lastEvent.slice(0, 160) : '';
        if (b.attempts > 0 && b.phase !== 'online') d += (d ? ' \\u2022 ' : '') + 'retries: ' + b.attempts;
        c.detail.textContent = d;
        var key = b.verification_uri ? b.verification_uri + '|' + b.user_code : '';
        if (key !== c.loginKey) {
          c.loginKey = key;
          c.login.textContent = '';
          if (key) {
            var box = el('div', 'login-box');
            box.appendChild(el('div', '', 'Microsoft Sign-In'));
            var r1 = el('div', 'login-row');
            var a = el('a', '', 'Open Link'); a.href = b.verification_uri; a.target = '_blank'; a.style.color = '#38bdf8';
            var cb1 = el('button', 'copy-btn', 'Copy Link'); cb1.onclick = function () { copy(b.verification_uri, cb1); };
            r1.appendChild(a); r1.appendChild(cb1);
            var r2 = el('div', 'login-row');
            var code = el('span', '', 'Code: '); code.appendChild(el('strong', '', b.user_code));
            var cb2 = el('button', 'copy-btn', 'Copy Code'); cb2.onclick = function () { copy(b.user_code, cb2); };
            r2.appendChild(code); r2.appendChild(cb2);
            box.appendChild(r1); box.appendChild(r2);
            c.login.appendChild(box);
          }
        }
      });
    }
    document.getElementById('all-on').onclick = function () { post('/bots/connect'); };
    document.getElementById('all-off').onclick = function () { post('/bots/disconnect'); };
    var es = new EventSource('/events');
    es.onmessage = function (e) { lastMsg = Date.now(); banner.hidden = true; render(JSON.parse(e.data)); };
    es.onerror = function () { banner.hidden = false; };
    setInterval(function () { if (Date.now() - lastMsg > 5000) banner.hidden = false; }, 1000);
  </script>
</body>
</html>`;

app.get('/', (req, res) => res.send(PAGE));

// Railway stops the old copy (SIGTERM) every time you redeploy or restart. Leave the server cleanly first,
// otherwise the account stays "already online" for a while and the new copy gets kicked.
function shutdown(sig) {
  console.log(`${sig} received, disconnecting bots...`);
  bots.forEach((b) => { try { requestDisconnect(b); } catch (e) {} });
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🌐 DonutSMP Java Dashboard running on http://localhost:${PORT}`);
  if (process.env.AUTO_START === '1') {
    bots.forEach((bot, idx) => setTimeout(() => requestConnect(bot), idx * 5000));
  }
});
