// Grip Clash client
const $ = id => document.getElementById(id);
const cv = $('c'), ctx = cv.getContext('2d');
let W, H, DPR;
function resize() {
  DPR = Math.min(2, window.devicePixelRatio || 1);
  W = innerWidth; H = innerHeight;
  cv.width = W * DPR; cv.height = H * DPR;
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
}
addEventListener('resize', resize); resize();

// ---------- state ----------
let you = 0, names = ['', ''], wins = [0, 0];
let serverPos = 0, viewPos = 0, players = [{ f: 0, s: 1 }, { f: 0, s: 1 }];
let phase = 'menu', shake = 0, sparks = [], lastPromptWinner = -1, flash = 0;
const ARROW = { ArrowUp: '▲', ArrowDown: '▼', ArrowLeft: '◀', ArrowRight: '▶' };

$('name').value = localStorage.getItem('gc-name') || '';

// ---------- network ----------
// The room creator's browser runs the match (see host.js). Messages travel
// through a free public MQTT broker over secure WebSockets, so it works
// between any two networks (no direct peer-to-peer link needed).
const BROKERS = ['wss://broker.hivemq.com:8884/mqtt', 'wss://broker.emqx.io:8084/mqtt'];
const NS = 'gripclash/v2/';
const sid = Math.random().toString(36).slice(2, 10);
let mq = null, hostRoom = null, isHost = false, roomCode = '', guest = null, timers = [];
let lastHostMsg = 0, lastStateSent = 0;

function connectBroker(i = 0) {
  return new Promise((resolve, reject) => {
    const c = mqtt.connect(BROKERS[i], { connectTimeout: 6000, reconnectPeriod: 2000, clean: true });
    let done = false;
    c.on('connect', () => { if (!done) { done = true; resolve(c); } });
    c.on('error', () => {});
    setTimeout(() => {
      if (done) return;
      done = true; c.end(true);
      if (i + 1 < BROKERS.length) connectBroker(i + 1).then(resolve, reject);
      else reject(new Error('no broker'));
    }, 7000);
  });
}
function pub(topic, obj) { mq && mq.publish(NS + roomCode + topic, JSON.stringify(obj)); }

// chat / voice messages go straight to the other player
function sendPeer(obj) {
  if (typeof bot !== 'undefined' && bot) return botHear(obj);
  if (isHost) { if (guest) pub('/g/' + guest.sid, obj); }
  else pub('/h', { from: sid, m: obj });
}
function send(m) {
  if (isHost) hostRoom && hostRoom.fromHost(m);
  else pub('/h', { from: sid, m });
}
function teardown() {
  if (typeof stopBot === 'function') stopBot();
  timers.forEach(clearInterval); timers = [];
  if (hostRoom) hostRoom.close();
  if (mq) { if (!isHost && roomCode) pub('/h', { from: sid, m: { t: 'bye' } });
    if (isHost && guest) pub('/g/' + guest.sid, { t: 'error', msg: 'The host left the room' }); const c = mq; setTimeout(() => c.end(true), 200); }
  mq = hostRoom = guest = null; isHost = false; roomCode = '';
  socialReset();
}
function lostConnection(msg) {
  teardown();
  if (phase !== 'menu') { phase = 'menu'; show('menu'); hide('banner'); hide('prompt'); }
  $('err').textContent = msg;
}
function randCode() {
  const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from({ length: 4 }, () => c[Math.floor(Math.random() * c.length)]).join('');
}
function setBusy(b) {
  $('create').disabled = $('join').disabled = b;
  if (b) $('err').textContent = 'Connecting…';
}
addEventListener('pagehide', teardown);

async function createRoom(name) {
  teardown(); setBusy(true);
  try { mq = await connectBroker(); } catch { setBusy(false); $('err').textContent = 'Cannot reach the game relay. Check your internet.'; return; }
  roomCode = randCode(); isHost = true;
  const code = roomCode;
  mq.subscribe(NS + code + '/h');
  mq.on('message', (topic, payload) => {
    let d; try { d = JSON.parse(payload); } catch { return; }
    if (!d || !d.m || !hostRoom) return;
    const toGuest = m => {
      if (m.t === 'state') { const now = Date.now(); if (now - lastStateSent < 55) return; lastStateSent = now; }
      pub('/g/' + d.from, m);
    };
    if (d.m.t === 'hello') {
      if (guest && guest.sid !== d.from) return pub('/g/' + d.from, { t: 'error', msg: 'Room is full' });
      if (guest) return; // duplicate hello
      if (!hostRoom.addGuest(d.m.name, toGuest)) return pub('/g/' + d.from, { t: 'error', msg: 'Room is full' });
      guest = { sid: d.from, seen: Date.now() };
      socialPeer(true);
      return;
    }
    if (!guest || d.from !== guest.sid) return;
    guest.seen = Date.now();
    if (d.m.t === 'bye') { guest = null; socialPeer(false); hostRoom.guestLeft(); return; }
    if (SOCIAL[d.m.t]) return onSocial(d.m);
    if (d.m.t !== 'ping') hostRoom.fromGuest(d.m);
  });
  hostRoom = createHostRoom(code, name, m => handle(m));
  setBusy(false); $('err').textContent = '';
  timers.push(setInterval(() => {
    if (!guest) return;
    pub('/g/' + guest.sid, { t: 'ping' });
    if (Date.now() - guest.seen > 8000) { guest = null; socialPeer(false); hostRoom.guestLeft(); }
  }, 2000));
}

async function joinRoom(code, name) {
  teardown(); setBusy(true);
  try { mq = await connectBroker(); } catch { setBusy(false); $('err').textContent = 'Cannot reach the game relay. Check your internet.'; return; }
  roomCode = code;
  let joined = false;
  mq.subscribe(NS + code + '/g/' + sid, () => {
    mq.on('message', (topic, payload) => {
      let m; try { m = JSON.parse(payload); } catch { return; }
      lastHostMsg = Date.now();
      if (m.t === 'joined') { joined = true; setBusy(false); $('err').textContent = ''; socialPeer(true); }
      if (SOCIAL[m.t]) return onSocial(m);
      if (m.t === 'error') { setBusy(false); return lostConnection(m.msg); }
      if (m.t !== 'ping') handle(m);
    });
    // say hello a few times in case the first message is lost
    let tries = 0;
    const hello = setInterval(() => {
      if (joined) return clearInterval(hello);
      if (++tries > 4) { clearInterval(hello); setBusy(false); return lostConnection(`Room ${code} not found. Check the code, and make sure the host still has the game open.`); }
      pub('/h', { from: sid, m: { t: 'hello', name } });
    }, 1500);
    pub('/h', { from: sid, m: { t: 'hello', name } });
    timers.push(hello);
  });
  timers.push(setInterval(() => {
    if (!joined) return;
    pub('/h', { from: sid, m: { t: 'ping' } });
    if (Date.now() - lastHostMsg > 8000) lostConnection('Lost connection to the host');
  }, 2000));
}
// "me" = left side on screen always. Map server index -> screen side.
const side = i => (i === you ? 0 : 1);

function handle(m) {
  switch (m.t) {
    case 'error': $('err').textContent = m.msg; break;
    case 'joined': {
      you = m.you; phase = 'lobby'; show('lobby');
      const vsBot = m.code === 'BOT';
      $('roomCode').textContent = vsBot ? 'VS ROBOT' : m.code; $('roomCode').classList.toggle('small', vsBot);
      $('codeLabel').classList.toggle('hidden', vsBot); $('codeHint').classList.toggle('hidden', vsBot);
      break;
    }
    case 'lobby': {
      $('plist').innerHTML = [0, 1].map(i => {
        const p = m.players[i];
        if (!p) return `<li><span class="wait">Waiting for opponent…</span></li>`;
        return `<li><span>${esc(p.name)}${i === you ? ' (you)' : ''}</span><span class="${p.ready ? 'ok' : 'wait'}">${p.ready ? 'READY' : 'not ready'}</span></li>`;
      }).join('');
      const me = m.players[you];
      $('ready').disabled = !!(me && me.ready);
      $('ready').textContent = me && me.ready ? 'Waiting…' : (m.players.length < 2 ? "I'm ready" : "I'm ready");
      if (phase === 'matchEnd' || phase === 'lobby') { phase = 'lobby'; show('lobby'); }
      break;
    }
    case 'matchStart':
      names = m.names; wins = [0, 0];
      $('n0').textContent = names[you]; $('n1').textContent = names[1 - you];
      updatePips();
      break;
    case 'countdown': {
      phase = 'countdown'; show('game'); serverPos = viewPos = 0;
      hide('prompt');
      const goAt = Date.now() + m.goIn;
      const tickC = () => {
        const left = Math.ceil((goAt - Date.now()) / 1000);
        if (phase !== 'countdown') return;
        if (left > 0) { banner(`${left}<small>Round ${m.round}</small>`); setTimeout(tickC, 100); }
        else { phase = 'fight'; banner('GO!'); beep(880, .15); setTimeout(() => phase === 'fight' && hide('banner'), 600); }
      };
      tickC();
      break;
    }
    case 'state':
      if (phase === 'countdown' && Math.abs(m.pos) > 0) phase = 'fight';
      serverPos = m.pos; players = m.p;
      $('s0').style.width = (players[you].s * 100) + '%';
      $('s1').style.width = (players[1 - you].s * 100) + '%';
      $('s0').style.background = players[you].stun ? '#ff7a7a' : players[you].s < .3 ? '#ffd23f' : '#3dff9a';
      break;
    case 'prompt':
      $('prompt').textContent = ARROW[m.key]; showEl('prompt'); beep(1200, .08);
      break;
    case 'promptEnd':
      hide('prompt');
      if (m.winner >= 0) {
        lastPromptWinner = side(m.winner); shake = 14; flash = 1;
        burst(lastPromptWinner === 0 ? '#00e5ff' : '#ff3d7f', 40);
        beep(lastPromptWinner === 0 ? 660 : 220, .2);
      }
      break;
    case 'stunned': shake = 6; beep(120, .2); break;
    case 'roundEnd': {
      wins = m.wins; updatePips();
      const iWon = m.winner === you;
      shake = 22; burst(iWon ? '#00e5ff' : '#ff3d7f', 80);
      hide('prompt');
      if (m.matchOver) {
        phase = 'matchEnd';
        banner(iWon ? 'YOU WIN!<small>Champion of the table</small>' : 'DEFEATED<small>Better luck next time</small>');
        setTimeout(() => { if (phase === 'matchEnd') { hide('banner'); show('lobby'); $('ready').disabled = false; $('ready').textContent = 'Rematch'; } }, 3200);
      } else {
        phase = 'roundEnd';
        banner(iWon ? 'ROUND WON' : 'ROUND LOST');
      }
      beep(iWon ? 990 : 160, .35);
      break;
    }
    case 'opponentLeft':
      phase = 'lobby'; hide('banner'); hide('prompt'); show('lobby');
      $('err').textContent = '';
      break;
  }
}

// ---------- UI ----------
function esc(s) { return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function hide(id) { $(id).classList.add('hidden'); }
function showEl(id) { $(id).classList.remove('hidden'); }
function show(screen) {
  ['menu', 'lobby', 'hud', 'mash', 'arrows'].forEach(hide);
  if (screen === 'menu') { showEl('menu'); hide('social'); } else showEl('social');
  if (screen === 'lobby') { showEl('lobby'); hide('banner'); }
  if (screen === 'game') { showEl('hud'); showEl('mash'); showEl('arrows'); }
}
function banner(html) { const b = $('banner'); b.innerHTML = html; b.classList.remove('hidden'); b.style.animation = 'none'; b.offsetHeight; b.style.animation = ''; }
function updatePips() {
  $('w0').textContent = '★'.repeat(wins[you]) + '☆'.repeat(2 - wins[you]);
  $('w1').textContent = '☆'.repeat(2 - wins[1 - you]) + '★'.repeat(wins[1 - you]);
}
function myName() { const n = $('name').value.trim() || 'Player'; localStorage.setItem('gc-name', n); return n; }

$('create').onclick = () => { $('err').textContent = ''; createRoom(myName()); };
$('join').onclick = () => {
  const code = $('code').value.trim().toUpperCase();
  if (code.length !== 4) { $('err').textContent = 'Enter the 4-letter room code'; return; }
  $('err').textContent = ''; joinRoom(code, myName());
};
$('code').onkeydown = e => { if (e.key === 'Enter') $('join').click(); };
$('ready').onclick = () => send({ t: 'ready' });
$('leave').onclick = () => { teardown(); phase = 'menu'; show('menu'); };

// ---------- input ----------
let lastTap = 0;
function tap() {
  if (phase !== 'fight') return;
  const now = performance.now();
  if (now - lastTap < 35) return;   // anti auto-clicker cap (~28/s)
  lastTap = now;
  send({ t: 'tap' });
  myPunch = 1;
}
let myPunch = 0;
addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT') return;   // typing in chat
  if (phase === 'menu' || phase === 'lobby') return;
  if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) tap(); }
  if (ARROW[e.key]) { e.preventDefault(); if (!e.repeat && phase === 'fight') send({ t: 'key', key: e.key }); }
});
$('mash').addEventListener('pointerdown', e => { e.preventDefault(); tap(); });
document.querySelectorAll('#arrows button').forEach(b =>
  b.addEventListener('pointerdown', e => { e.preventDefault(); if (phase === 'fight') send({ t: 'key', key: b.dataset.k }); }));

// ---------- audio ----------
let actx;
function beep(freq, dur) {
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    const o = actx.createOscillator(), g = actx.createGain();
    o.type = 'square'; o.frequency.value = freq;
    g.gain.setValueAtTime(.08, actx.currentTime);
    g.gain.exponentialRampToValueAtTime(.001, actx.currentTime + dur);
    o.connect(g).connect(actx.destination); o.start(); o.stop(actx.currentTime + dur);
  } catch {}
}

// ---------- rendering ----------
function burst(color, n) {
  const c = hands();
  for (let i = 0; i < n; i++) {
    const a = Math.random() * Math.PI * 2, s = 3 + Math.random() * 9;
    sparks.push({ x: c.x, y: c.y, vx: Math.cos(a) * s, vy: Math.sin(a) * s - 3, life: 1, color });
  }
}
// Realistic look: everything is painted procedurally (no photos), lit by a warm lamp above the table.
function geom() {
  const S = Math.min(W / 900, H / 650);
  const cx = W / 2, tableY = H * 0.74;
  return { S, cx, tableY, elbowDX: 150 * S, R: 205 * S };
}
function hands() {
  if (typeof photoMode === 'function' && photoMode()) return photoClasp();
  const g = geom();
  // pos -1 = I (left) win -> hands slam to the right side
  const ang = -viewPos * 1.12;  // radians from vertical
  const pivotY = g.tableY - 16 * g.S;
  return { x: g.cx + Math.sin(ang) * g.R, y: pivotY - Math.cos(ang) * g.R, ang };
}

// ---- colour + random helpers ----
function hexToRgb(h) { const n = parseInt(h.slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; }
function shade(hex, amt, a = 1) { // amt -1..1 (darken..lighten)
  const [r, g, b] = hexToRgb(hex), f = amt < 0 ? 0 : 255, k = Math.abs(amt);
  return `rgba(${Math.round(r + (f - r) * k)},${Math.round(g + (f - g) * k)},${Math.round(b + (f - b) * k)},${a})`;
}
function rng(seed) { return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const SKIN_ME = '#e8a47c', SKIN_OP = '#a8673f';
const SHIRT_ME = '#1c7f93', SHIRT_OP = '#a3263c';

// ---- static background (rebuilt on resize) ----
let bg = null, bgKey = '';
function buildBackground() {
  const g = geom();
  bg = document.createElement('canvas'); bg.width = W * DPR; bg.height = H * DPR;
  const b = bg.getContext('2d'); b.setTransform(DPR, 0, 0, DPR, 0, 0);
  const r = rng(7);
  // brick wall
  b.fillStyle = '#1a1210'; b.fillRect(0, 0, W, H);
  const bw = 64 * g.S, bh = 26 * g.S;
  for (let y = 0, row = 0; y < g.tableY; y += bh, row++) {
    for (let x = (row % 2) * -bw / 2; x < W; x += bw) {
      const v = r();
      b.fillStyle = `rgb(${58 + v * 30 | 0},${30 + v * 14 | 0},${24 + v * 10 | 0})`;
      b.fillRect(x + 2, y + 2, bw - 4, bh - 4);
    }
  }
  // grime noise
  for (let i = 0; i < 2500; i++) { b.fillStyle = `rgba(0,0,0,${r() * .25})`; b.fillRect(r() * W, r() * g.tableY, 2 + r() * 3, 2 + r() * 3); }
  // crowd silhouettes, out of focus
  b.save(); b.filter = `blur(${5 * g.S}px)`; b.fillStyle = '#07050a';
  for (let i = 0; i < 22; i++) {
    const x = (i / 21) * W + (r() - .5) * 40 * g.S, y = g.tableY - (60 + r() * 50) * g.S, sc = .8 + r() * .5;
    b.beginPath(); b.ellipse(x, y - 70 * g.S * sc, 26 * g.S * sc, 32 * g.S * sc, 0, 0, 7); b.fill();
    b.beginPath(); b.roundRect(x - 55 * g.S * sc, y - 35 * g.S * sc, 110 * g.S * sc, 300 * g.S, 40 * g.S * sc); b.fill();
  }
  b.restore();
  // neon sign on the wall
  b.save(); b.font = `italic 800 ${44 * g.S}px "Trebuchet MS", sans-serif`; b.textAlign = 'center';
  b.shadowColor = '#ff2d6f'; b.shadowBlur = 30 * g.S; b.fillStyle = '#ffd0df';
  b.fillText('GRIP CLASH', g.cx, H * 0.15); b.shadowBlur = 12 * g.S; b.fillText('GRIP CLASH', g.cx, H * 0.15); b.restore();

  // table: top surface (perspective) + front edge, wood grain
  const tw = 470 * g.S, depth = 70 * g.S, top = g.tableY - depth * .35;
  b.save();
  b.beginPath(); b.moveTo(g.cx - tw * .88, top); b.lineTo(g.cx + tw * .88, top);
  b.lineTo(g.cx + tw, top + depth); b.lineTo(g.cx - tw, top + depth); b.closePath(); b.clip();
  const wood = b.createLinearGradient(0, top, 0, top + depth);
  wood.addColorStop(0, '#3d2414'); wood.addColorStop(1, '#5a3620');
  b.fillStyle = wood; b.fillRect(g.cx - tw, top, tw * 2, depth);
  for (let i = 0; i < 60; i++) {
    const y = top + r() * depth; b.strokeStyle = `rgba(${r() < .5 ? '20,10,5' : '120,80,50'},${.12 + r() * .15})`;
    b.lineWidth = .5 + r() * 1.5; b.beginPath(); b.moveTo(g.cx - tw, y);
    b.bezierCurveTo(g.cx - tw / 3, y + (r() - .5) * 8, g.cx + tw / 3, y + (r() - .5) * 8, g.cx + tw, y + (r() - .5) * 4); b.stroke();
  }
  b.restore();
  const edge = b.createLinearGradient(0, top + depth, 0, top + depth + 34 * g.S);
  edge.addColorStop(0, '#4a2c18'); edge.addColorStop(1, '#1e120a');
  b.fillStyle = edge; b.fillRect(g.cx - tw, top + depth, tw * 2, 34 * g.S);
  b.fillStyle = '#0e0805'; b.fillRect(g.cx - tw * .9, top + depth + 34 * g.S, tw * 1.8, H);
  // leather elbow pads
  [-1, 1].forEach(d => {
    const x = g.cx + d * g.elbowDX, y = g.tableY + 4 * g.S;
    const pad = b.createRadialGradient(x - 10 * g.S, y - 6 * g.S, 2, x, y, 60 * g.S);
    pad.addColorStop(0, '#8a2a2a'); pad.addColorStop(1, '#3a0e0e');
    b.fillStyle = pad; b.beginPath(); b.ellipse(x, y, 62 * g.S, 18 * g.S, 0, 0, 7); b.fill();
  });
  // touch pads (where the loser's hand lands)
  [-1, 1].forEach(d => {
    const x = g.cx + d * 250 * g.S, y = g.tableY - 6 * g.S;
    b.fillStyle = d < 0 ? 'rgba(163,38,60,.55)' : 'rgba(28,127,147,.55)';
    b.beginPath(); b.ellipse(x, y, 48 * g.S, 11 * g.S, 0, 0, 7); b.fill();
  });
  bgKey = W + 'x' + H;
}

function drawBackground(t) {
  if (!bg || bgKey !== W + 'x' + H) buildBackground();
  ctx.drawImage(bg, 0, 0, W, H);
  const g = geom();
  // warm hanging lamp light pool (slight flicker)
  const fl = .92 + Math.sin(t / 90) * .02 + Math.sin(t / 37) * .015;
  ctx.save(); ctx.globalCompositeOperation = 'screen';
  const pool = ctx.createRadialGradient(g.cx, g.tableY - 160 * g.S, 10, g.cx, g.tableY - 80 * g.S, 520 * g.S);
  pool.addColorStop(0, `rgba(255,200,140,${.32 * fl})`); pool.addColorStop(.5, `rgba(255,170,100,${.1 * fl})`); pool.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = pool; ctx.fillRect(0, 0, W, H);
  ctx.restore();
  // lamp shade
  const ly = H * 0.2;
  ctx.strokeStyle = '#111'; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(g.cx, 0); ctx.lineTo(g.cx, ly); ctx.stroke();
  const shadeG = ctx.createLinearGradient(g.cx - 60 * g.S, 0, g.cx + 60 * g.S, 0);
  shadeG.addColorStop(0, '#0d0d0d'); shadeG.addColorStop(.4, '#3a3a3a'); shadeG.addColorStop(1, '#0d0d0d');
  ctx.fillStyle = shadeG; ctx.beginPath(); ctx.moveTo(g.cx - 18 * g.S, ly); ctx.lineTo(g.cx + 18 * g.S, ly);
  ctx.lineTo(g.cx + 62 * g.S, ly + 40 * g.S); ctx.lineTo(g.cx - 62 * g.S, ly + 40 * g.S); ctx.fill();
  ctx.fillStyle = `rgba(255,230,180,${fl})`; ctx.beginPath(); ctx.ellipse(g.cx, ly + 40 * g.S, 60 * g.S, 7 * g.S, 0, 0, 7); ctx.fill();
}
function drawVignette() {
  const v = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * .3, W / 2, H / 2, Math.max(W, H) * .75);
  v.addColorStop(0, 'rgba(0,0,0,0)'); v.addColorStop(1, 'rgba(0,0,0,.7)');
  ctx.fillStyle = v; ctx.fillRect(0, 0, W, H);
}

// ---- limbs ----
// cylinder-shaded tapered limb from p0 (radius r0) to p1 (radius r1); bulge = extra radius on the upper side
function limbPath(p0, p1, r0, r1, bulge = 0) {
  const dx = p1.x - p0.x, dy = p1.y - p0.y, L = Math.hypot(dx, dy) || 1;
  const ax = dx / L, ay = dy / L, nx = -ay, ny = ax;
  const N = 18, pts = [];
  for (let i = 0; i <= N; i++) {            // side +n, from p0 to p1
    const t = i / N, r = r0 + (r1 - r0) * t;
    const bl = t < .65 ? bulge * Math.sin(Math.PI * t / .65) : 0;
    pts.push([p0.x + dx * t + nx * (r + bl), p0.y + dy * t + ny * (r + bl)]);
  }
  for (let j = 1; j < 10; j++) {             // rounded end at p1
    const f = Math.PI * j / 10, c = Math.cos(f), sn = Math.sin(f);
    pts.push([p1.x + (nx * c + ax * sn) * r1, p1.y + (ny * c + ay * sn) * r1]);
  }
  for (let i = N; i >= 0; i--) {            // side -n, back to p0
    const t = i / N, r = r0 + (r1 - r0) * t;
    pts.push([p0.x + dx * t - nx * r, p0.y + dy * t - ny * r]);
  }
  for (let j = 1; j < 10; j++) {             // rounded end at p0
    const f = Math.PI * j / 10, c = Math.cos(f), sn = Math.sin(f);
    pts.push([p0.x + (-nx * c - ax * sn) * r0, p0.y + (-ny * c - ay * sn) * r0]);
  }
  ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.closePath();
  return { ax, ay, nx, ny, L };
}
function cylFill(p0, p1, r, base, info, light = .5) {
  // gradient across the limb; the side facing up gets the lamp light
  const mx = (p0.x + p1.x) / 2, my = (p0.y + p1.y) / 2;
  let nx = info.nx, ny = info.ny; if (ny > 0) { nx = -nx; ny = -ny; }
  const gr = ctx.createLinearGradient(mx + nx * r, my + ny * r, mx - nx * r, my - ny * r);
  gr.addColorStop(0, shade(base, -.25)); gr.addColorStop(.18, shade(base, .18 * light * 2));
  gr.addColorStop(.42, shade(base, .05)); gr.addColorStop(.8, shade(base, -.28)); gr.addColorStop(1, shade(base, -.5));
  ctx.fillStyle = gr; ctx.fill();
  ctx.strokeStyle = shade(base, -.6, .35); ctx.lineWidth = 1.2; ctx.stroke();
}
const HAIR = { me: makeHair(11), op: makeHair(29) };
function makeHair(seed) { const r = rng(seed); return Array.from({ length: 90 }, () => [r(), r() * 2 - 1, r() * .6 - .3, .5 + r()]); }

function drawForearm(e, w, r0, r1, skin, strain, hair, t) {
  const bulge = (6 + strain * 9) * geom().S;
  const info = limbPath(e, w, r0, r1, bulge);
  cylFill(e, w, r0, skin, info);
  ctx.save(); ctx.clip();
  // hair
  ctx.strokeStyle = shade(skin, -.65, .35); ctx.lineWidth = .7;
  for (const [tt, off, a, len] of hair) {
    if (tt < .08 || tt > .88) continue;
    const r = r0 + (r1 - r0) * tt, x = e.x + (w.x - e.x) * tt + info.nx * off * r * .85, y = e.y + (w.y - e.y) * tt + info.ny * off * r * .85;
    const l = len * 5 * geom().S, ca = Math.cos(a), sa = Math.sin(a);
    const hx = info.ax * ca - info.ay * sa, hy = info.ax * sa + info.ay * ca;
    ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + hx * l, y + hy * l); ctx.stroke();
  }
  // veins & tendons when straining
  if (strain > .15) {
    const S = geom().S, k = Math.min(1, strain);
    for (const [o, wob] of [[.35, 6], [-.15, -5]]) {
      ctx.beginPath();
      const p = tt => ({ x: e.x + (w.x - e.x) * tt + info.nx * o * r0, y: e.y + (w.y - e.y) * tt + info.ny * o * r0 });
      const a0 = p(.18), a1 = p(.45), a2 = p(.7), a3 = p(.95);
      ctx.moveTo(a0.x, a0.y);
      ctx.bezierCurveTo(a1.x + info.nx * wob * S, a1.y + info.ny * wob * S, a2.x - info.nx * wob * S, a2.y - info.ny * wob * S, a3.x, a3.y);
      ctx.strokeStyle = `rgba(70,80,110,${.22 * k})`; ctx.lineWidth = 4.5 * S; ctx.stroke();
      ctx.strokeStyle = `rgba(255,225,200,${.07 * k})`; ctx.lineWidth = 1.5 * S; ctx.stroke();
    }
  }
  // elbow ambient occlusion
  const ao = ctx.createRadialGradient(e.x, e.y + r0 * .6, 1, e.x, e.y + r0 * .6, r0 * 1.4);
  ao.addColorStop(0, 'rgba(40,15,5,.45)'); ao.addColorStop(1, 'rgba(40,15,5,0)');
  ctx.fillStyle = ao; ctx.fillRect(e.x - r0 * 2, e.y - r0 * 2, r0 * 4, r0 * 4);
  ctx.restore();
}

function drawUpperArm(side, e, skin, shirt, strain) {
  const g = geom(), S = g.S;
  const sh = { x: g.cx + side * 360 * S, y: g.tableY + 250 * S };
  const r0 = (50 + strain * 6) * S;
  let info = limbPath(sh, e, r0 + 8 * S, 44 * S, 4 * S);
  cylFill(sh, e, r0, skin, info, .35);
  // T-shirt sleeve with folds
  const sl = { x: sh.x + (e.x - sh.x) * .55, y: sh.y + (e.y - sh.y) * .55 };
  info = limbPath({ x: sh.x + side * 30 * S, y: sh.y + 40 * S }, sl, 80 * S, 64 * S);
  cylFill(sh, sl, 70 * S, shirt, info, .3);
  ctx.save(); ctx.clip(); ctx.strokeStyle = shade(shirt, -.5, .4); ctx.lineWidth = 3 * S;
  for (let i = 0; i < 3; i++) {
    const t = .55 + i * .14, x = sh.x + (sl.x - sh.x) * t, y = sh.y + (sl.y - sh.y) * t;
    ctx.beginPath(); ctx.moveTo(x + info.nx * 60 * S, y + info.ny * 60 * S);
    ctx.quadraticCurveTo(x + info.ax * 14 * S, y + info.ay * 14 * S, x - info.nx * 40 * S, y - info.ny * 40 * S); ctx.stroke();
  }
  ctx.restore();
}

// ---- the clasped hands (local coords, ~1 unit = 1px at S=1/1.25) ----
function cap(x0, y0, x1, y1, r0, r1, base, light) {
  const info = limbPath({ x: x0, y: y0 }, { x: x1, y: y1 }, r0, r1);
  cylFill({ x: x0, y: y0 }, { x: x1, y: y1 }, Math.max(r0, r1), base, info, light);
  return info;
}
function nail(x, y, rot, s) {
  ctx.save(); ctx.translate(x, y); ctx.rotate(rot);
  const n = ctx.createLinearGradient(0, -6 * s, 0, 6 * s);
  n.addColorStop(0, '#f8dcd0'); n.addColorStop(1, '#d49b88');
  ctx.fillStyle = n; ctx.beginPath(); ctx.ellipse(0, 0, 8.5 * s, 6.5 * s, 0, 0, 7); ctx.fill();
  ctx.strokeStyle = 'rgba(120,60,45,.45)'; ctx.lineWidth = .8; ctx.stroke();
  ctx.fillStyle = 'rgba(255,255,255,.35)'; ctx.beginPath(); ctx.ellipse(-2 * s, -2.5 * s, 4 * s, 1.5 * s, 0, 0, 7); ctx.fill();
  ctx.restore();
}
function crease(x, y, h) {
  ctx.strokeStyle = 'rgba(110,55,35,.28)'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(x - 2, y - h); ctx.quadraticCurveTo(x + 2, y, x - 2, y + h); ctx.stroke();
}
function blob(points, base, lx, ly, rad) {
  ctx.beginPath(); ctx.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i++) {
    const p = points[i], q = points[(i + 1) % points.length];
    ctx.quadraticCurveTo(p[0], p[1], (p[0] + q[0]) / 2, (p[1] + q[1]) / 2);
  }
  ctx.closePath();
  const gr = ctx.createRadialGradient(lx, ly, 4, lx, ly, rad);
  gr.addColorStop(0, shade(base, .2)); gr.addColorStop(.55, base); gr.addColorStop(1, shade(base, -.45));
  ctx.fillStyle = gr; ctx.fill(); ctx.strokeStyle = shade(base, -.6, .35); ctx.lineWidth = 1.2; ctx.stroke();
}
const WRIST_ME = [-58, 78], WRIST_OP = [58, 70];
function toWorld(h, k, p) {
  const c = Math.cos(h.ang * .75), s = Math.sin(h.ang * .75);
  return { x: h.x + (p[0] * c - p[1] * s) * k, y: h.y + (p[0] * s + p[1] * c) * k };
}
function drawClasp(h, k, strainMe, strainOp, t) {
  ctx.save(); ctx.translate(h.x, h.y); ctx.rotate(h.ang * .75); ctx.scale(k, k);
  const jm = Math.sin(t / 23) * strainMe * .8, jo = Math.sin(t / 19 + 1) * strainOp * .8;
  // opponent hand mass (back of fist, knuckles on top)
  blob([[30, 86], [80, 72], [84, 10], [64, -46], [30, -66], [-8, -70], [-34, -58], [-20, 20], [10, 80]], SKIN_OP, 40, -30, 110);
  // opponent knuckles row
  for (let i = 0; i < 4; i++) {
    const x = -22 + i * 22 + jo, y = -62 + i * 5;
    const kn = ctx.createRadialGradient(x - 3, y - 4, 1, x, y, 13);
    kn.addColorStop(0, shade(SKIN_OP, .25)); kn.addColorStop(1, shade(SKIN_OP, 0, 0));
    ctx.fillStyle = kn; ctx.beginPath(); ctx.ellipse(x, y, 12, 9, .2, 0, 7); ctx.fill();
    if (i) { ctx.strokeStyle = 'rgba(80,40,20,.35)'; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.moveTo(x - 11, y - 4); ctx.lineTo(x - 13, y + 14); ctx.stroke(); }
  }
  // my hand back (left)
  blob([[-40, 96], [-88, 70], [-92, 0], [-74, -52], [-40, -64], [-22, -40], [-20, 40], [-26, 92]], SKIN_ME, -70, -30, 120);
  // tendons on back of my hand
  ctx.strokeStyle = shade(SKIN_ME, -.4, .25); ctx.lineWidth = 2;
  for (let i = 0; i < 3; i++) { ctx.beginPath(); ctx.moveTo(-62 + i * 6, 70); ctx.quadraticCurveTo(-56 + i * 8, 10, -40 + i * 2, -36 + i * 22); ctx.stroke(); }
  // my four fingers wrapped across the front (pinky first so upper fingers overlap)
  const F = [[36, 34, 11.5], [46, 10, 13], [52, -15, 13.5], [48, -40, 13]];
  for (const [tip, y, r] of F) {
    cap(-36, y + 3 + jm, tip, y + jm, r + 1, r - 1, SKIN_ME, .6);
    nail(tip - 4, y - 1 + jm, 0.05, r / 13);
    crease(tip - 26, y + jm, r * .7); crease(-6, y + 1 + jm, r * .75);
    // knuckle highlight
    ctx.fillStyle = shade(SKIN_ME, .3, .35); ctx.beginPath(); ctx.ellipse(-30, y - r * .4 + jm, 7, 4, 0, 0, 7); ctx.fill();
  }
  // opponent fingers curling over the back of my hand
  cap(-30, -62, -70, -44, 12, 11, SKIN_OP, .5); cap(-70, -44, -84, -16, 11, 10, SKIN_OP, .5); nail(-83, -18, 1.6, .8);
  cap(-26, -44, -66, -24, 11.5, 10.5, SKIN_OP, .45); cap(-66, -24, -78, 4, 10.5, 9.5, SKIN_OP, .45); nail(-77, 2, 1.6, .75);
  // opponent thumb over my index finger
  cap(46, -52, -20, -66 + jo, 15, 12.5, SKIN_OP, .7);
  nail(-14, -67 + jo, Math.PI + .2, .95);
  crease(14, -59 + jo, 9);
  ctx.restore();
}

function drawArms(t, strainMe, strainOp) {
  const g = geom(), S = g.S, h = hands(), k = 0.92 * S;
  const shiftX = (h.x - g.cx) * .3;
  const eMe = { x: g.cx - g.elbowDX + shiftX, y: g.tableY };
  const eOp = { x: g.cx + g.elbowDX + shiftX, y: g.tableY };
  const wMe = toWorld(h, k, WRIST_ME), wOp = toWorld(h, k, WRIST_OP);
  // soft contact shadow of the clasp on the table
  ctx.save(); ctx.filter = `blur(${12 * S}px)`;
  const hgt = Math.max(0, g.tableY - h.y) / g.R;
  ctx.fillStyle = `rgba(0,0,0,${.55 - hgt * .3})`;
  ctx.beginPath(); ctx.ellipse(h.x, g.tableY - 4 * S, (70 + hgt * 40) * S, 14 * S, 0, 0, 7); ctx.fill();
  ctx.restore();
  drawUpperArm(1, eOp, SKIN_OP, SHIRT_OP, strainOp);
  drawUpperArm(-1, eMe, SKIN_ME, SHIRT_ME, strainMe);
  drawForearm(eOp, wOp, 50 * S, 33 * S, SKIN_OP, strainOp, HAIR.op, t);
  drawForearm(eMe, wMe, 48 * S, 31 * S, SKIN_ME, strainMe, HAIR.me, t);
  drawClasp(h, k, strainMe, strainOp, t);
}

// ---- photo scene: the original picture, never cut. The arms move by smoothly warping the photo
// (WebGL): each forearm pivots from its planted elbow and the fists travel toward the loser.
// The warp fades out gradually, so there is no edge or hole anywhere.
const PHOTO = { scene: new Image(), skin: new Image(), ready: 0 };
PHOTO.scene.onload = () => { PHOTO.ready++; };
PHOTO.skin.onload = () => { PHOTO.ready++; };
PHOTO.skin.src = 'assets/skin.png?v=1797622599';
PHOTO.scene.src = 'assets/scene.jpg?v=1797622599';
const photoMode = () => PHOTO.ready > 1;
const IMG_W = 1152, IMG_H = 864;
const P0 = [570, 382];                    // the fists
const E1 = [405, 632], E2 = [712, 606];   // elbows (left, right)

function photoGeom() {
  // show the whole picture (nothing cropped); spare space gets a blurred backdrop
  const sc = Math.min(W / IMG_W, H / IMG_H);
  return { sc, ox: (W - IMG_W * sc) / 2, oy: (H - IMG_H * sc) / 2 };
}
function handShift(t, strain) {          // where the fists move to, in picture pixels
  const k = -viewPos;                     // > 0: I (left) am winning
  return [62 * k + Math.sin(t / 23) * strain * 2, 62 * Math.pow(Math.abs(k), 1.2) + Math.cos(t / 19) * strain * 1.5, 0.45 * k];
}
function photoClasp() {
  const g = photoGeom(), d = handShift(0, 0);
  return { x: g.ox + (P0[0] + d[0]) * g.sc, y: g.oy + (P0[1] + d[1]) * g.sc, ang: 0 };
}

let warp = null;
function initWarp() {
  const c = document.createElement('canvas'); c.width = IMG_W; c.height = IMG_H;
  const gl = c.getContext('webgl', { premultipliedAlpha: false });
  if (!gl) return (warp = false);
  const sh = (type, src) => { const o = gl.createShader(type); gl.shaderSource(o, src); gl.compileShader(o); return o; };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, 'attribute vec2 p;varying vec2 v;void main(){v=p*.5+.5;gl_Position=vec4(p,0.,1.);}'));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, `precision highp float;
varying vec2 v; uniform sampler2D tex, soft, skin; uniform vec2 D; uniform float A;
const vec2 S = vec2(${IMG_W}.,${IMG_H}.), P = vec2(${P0}.), E1 = vec2(${E1}.), E2 = vec2(${E2}.);
float arm(vec2 q, vec2 e){            // 1 along the forearm near the fist, 0 at the elbow and away from the arm
  vec2 a = P - e; float L = length(a); vec2 u = a / L;
  vec2 r = q - e; float t = dot(r, u) / L; float side = abs(r.x*u.y - r.y*u.x);
  return smoothstep(0., 1., t) * (1. - smoothstep(1.05, 1.35, t)) * (1. - smoothstep(40., 190., side));
}
void main(){
  vec2 q = vec2(v.x, 1. - v.y) * S;
  vec2 o = q - P; o.y *= o.y < 0. ? 1.3 : 1.;                   // reach less into the trees above
  float w = max(max(arm(q, E1), arm(q, E2)), 1. - smoothstep(60., 210., length(o)));
  w *= smoothstep(95., 165., length(q - vec2(349., 255.))) * smoothstep(95., 165., length(q - vec2(814., 245.)));   // faces stay still
  float up = smoothstep(235., 315., q.y);                        // trees above the fists stay still
  w *= up;
  float a = -A * (1. - smoothstep(45., 110., length(q - P))) * up;   // the fists tilt toward the loser
  vec2 r = q - D * w - P;
  vec2 uv = (P + vec2(cos(a)*r.x - sin(a)*r.y, sin(a)*r.x + cos(a)*r.y)) / S;
  // stretched background goes softly out of focus (depth of field); skin stays sharp
  float bend = clamp((length(D) * w + abs(a) * 90.) / 45., 0., 1.) * (1. - texture2D(skin, uv).r);
  gl_FragColor = mix(texture2D(tex, uv), texture2D(soft, uv), bend);
}`));
  gl.linkProgram(prog); gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const blurred = document.createElement('canvas'); blurred.width = IMG_W; blurred.height = IMG_H;
  const bx = blurred.getContext('2d'); bx.filter = 'blur(16px)'; bx.drawImage(PHOTO.scene, 0, 0);
  [['tex', PHOTO.scene], ['soft', blurred], ['skin', PHOTO.skin]].forEach(([name, img], i) => {
    gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    for (const k of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, k, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.uniform1i(gl.getUniformLocation(prog, name), i);
  });
  gl.viewport(0, 0, IMG_W, IMG_H);
  warp = { c, gl, D: gl.getUniformLocation(prog, 'D'), A: gl.getUniformLocation(prog, 'A') };
}

let backdrop = null, backdropKey = '';
function drawPhotoBackground() {
  const g = photoGeom();
  if (backdropKey !== W + 'x' + H) {           // blurred, darker copy of the scene for the margins
    backdrop = document.createElement('canvas'); backdrop.width = Math.ceil(W / 4); backdrop.height = Math.ceil(H / 4);
    const b = backdrop.getContext('2d'), cs = Math.max(backdrop.width / IMG_W, backdrop.height / IMG_H);
    b.filter = 'blur(6px) brightness(.55)';
    b.drawImage(PHOTO.scene, (backdrop.width - IMG_W * cs) / 2, (backdrop.height - IMG_H * cs) / 2, IMG_W * cs, IMG_H * cs);
    backdropKey = W + 'x' + H;
  }
  ctx.drawImage(backdrop, 0, 0, W, H);
}
function drawPhotoArms(t, strainMe, strainOp) {
  const g = photoGeom(), strain = Math.max(strainMe, strainOp);
  if (warp === null) initWarp();
  let src = PHOTO.scene;
  if (warp) {
    const d = handShift(t, strain);
    warp.gl.uniform2f(warp.D, d[0], d[1]); warp.gl.uniform1f(warp.A, d[2]);
    warp.gl.drawArrays(warp.gl.TRIANGLE_STRIP, 0, 4);
    src = warp.c;
  }
  ctx.save(); ctx.shadowColor = 'rgba(0,0,0,.6)'; ctx.shadowBlur = 40;
  ctx.filter = `saturate(${1 + strain * .15}) contrast(${1.02 + strain * .04})`;
  ctx.drawImage(src, g.ox, g.oy, IMG_W * g.sc, IMG_H * g.sc);
  ctx.restore();
}

let last = performance.now();
function frame(t) {
  const dt = Math.min(50, t - last); last = t;
  // my perspective: I'm always on the left. Server pos -1 means player 0 winning.
  const target = you === 0 ? serverPos : -serverPos;
  viewPos += (target - viewPos) * Math.min(1, dt / 60);
  myPunch *= .85; flash *= .9;

  ctx.save();
  if (shake > .5) { ctx.translate((Math.random() - .5) * shake, (Math.random() - .5) * shake); shake *= .88; }
  if (photoMode()) drawPhotoBackground(); else drawBackground(t);

  if (phase !== 'menu' && phase !== 'lobby') {
    const h = hands();
    const me = players[you] || { f: 0 }, op = players[1 - you] || { f: 0 };
    const sM = Math.min(1, me.f / 30 + myPunch * .3), sO = Math.min(1, op.f / 30);
    if (photoMode()) drawPhotoArms(t, sM, sO); else drawArms(t, sM, sO);

    // tension meter
    const g = geom(), bw = 360 * g.S, by = photoMode() ? H * .9 : g.tableY + 120 * g.S;
    ctx.fillStyle = '#0008'; ctx.fillRect(g.cx - bw / 2 - 4, by - 4, bw + 8, 22);
    const lg = ctx.createLinearGradient(g.cx - bw / 2, 0, g.cx + bw / 2, 0);
    lg.addColorStop(0, '#a3263c'); lg.addColorStop(.5, '#444'); lg.addColorStop(1, '#1c9bb3');
    ctx.fillStyle = lg; ctx.fillRect(g.cx - bw / 2, by, bw, 14);
    const mx = g.cx - viewPos * bw / 2;
    ctx.fillStyle = '#fff'; ctx.fillRect(mx - 4, by - 6, 8, 26);
  } else {
    // idle demo arms in menu
    viewPos = Math.sin(t / 900) * .25;
    if (photoMode()) drawPhotoArms(t, .25, .25); else drawArms(t, .35 + Math.sin(t / 700) * .2, .35 - Math.sin(t / 700) * .2);
  }

  // sparks
  sparks = sparks.filter(s => s.life > 0);
  for (const s of sparks) {
    s.x += s.vx; s.y += s.vy; s.vy += .35; s.life -= .022;
    ctx.globalAlpha = Math.max(0, s.life); ctx.fillStyle = s.color;
    ctx.fillRect(s.x, s.y, 5, 5);
  }
  ctx.globalAlpha = 1;
  drawVignette();
  if (flash > .05) { ctx.fillStyle = `rgba(255,255,255,${flash * .25})`; ctx.fillRect(0, 0, W, H); }
  ctx.restore();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
