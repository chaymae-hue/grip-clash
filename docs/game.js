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
  if (isHost) { if (guest) pub('/g/' + guest.sid, obj); }
  else pub('/h', { from: sid, m: obj });
}
function send(m) {
  if (isHost) hostRoom && hostRoom.fromHost(m);
  else pub('/h', { from: sid, m });
}
function teardown() {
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
    case 'joined': you = m.you; phase = 'lobby'; show('lobby'); $('roomCode').textContent = m.code; break;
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
function geom() {
  const S = Math.min(W / 900, H / 650);
  const cx = W / 2, tableY = H * 0.68;
  return { S, cx, tableY, elbowDX: 150 * S, fore: 175 * S };
}
function hands() {
  const g = geom();
  // pos -1 = I (left) win -> hands slam to the right side
  const ang = -viewPos * 1.35;  // radians from vertical
  const pivotY = g.tableY - 10 * g.S;
  return { x: g.cx + Math.sin(ang) * g.fore * .95, y: pivotY - Math.cos(ang) * g.fore * .95, ang };
}

function drawBackground(t) {
  const g = geom();
  const grd = ctx.createRadialGradient(g.cx, H * .35, 20, g.cx, H * .35, Math.max(W, H) * .8);
  grd.addColorStop(0, '#3b1f7a'); grd.addColorStop(.5, '#1d1240'); grd.addColorStop(1, '#0b0718');
  ctx.fillStyle = grd; ctx.fillRect(0, 0, W, H);

  // spotlight beams
  ctx.save(); ctx.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 3; i++) {
    const x = W * (.2 + i * .3) + Math.sin(t / 1400 + i) * 60;
    const b = ctx.createLinearGradient(x, 0, g.cx, g.tableY);
    b.addColorStop(0, i === 1 ? '#ffd23f22' : i ? '#ff3d7f18' : '#00e5ff18'); b.addColorStop(1, '#0000');
    ctx.fillStyle = b; ctx.beginPath(); ctx.moveTo(x - 30, 0); ctx.lineTo(x + 30, 0);
    ctx.lineTo(g.cx + 260 * g.S, g.tableY); ctx.lineTo(g.cx - 260 * g.S, g.tableY); ctx.fill();
  }
  ctx.restore();

  // crowd silhouettes
  ctx.fillStyle = '#08051288';
  for (let i = 0; i < 26; i++) {
    const x = (i / 25) * W, bob = Math.sin(t / 300 + i * 1.7) * (phase === 'fight' ? 6 : 2);
    const y = g.tableY - 40 * g.S + (i % 3) * 14 + bob;
    ctx.beginPath(); ctx.arc(x, y - 40 * g.S, 22 * g.S, 0, 7); ctx.fill();
    ctx.fillRect(x - 32 * g.S, y - 20 * g.S, 64 * g.S, 200 * g.S);
  }

  // neon sign
  ctx.save(); ctx.font = `italic 900 ${46 * g.S}px Trebuchet MS, sans-serif`; ctx.textAlign = 'center';
  ctx.shadowColor = '#ff3d7f'; ctx.shadowBlur = 25 + Math.sin(t / 120) * 6; ctx.fillStyle = '#ffb3cf';
  ctx.fillText('GRIP CLASH', g.cx, H * 0.18); ctx.restore();
}

function drawTable() {
  const g = geom();
  const w = 420 * g.S;
  ctx.fillStyle = '#5b3a1f';
  ctx.beginPath(); ctx.moveTo(g.cx - w, g.tableY); ctx.lineTo(g.cx + w, g.tableY);
  ctx.lineTo(g.cx + w * 1.15, g.tableY + 70 * g.S); ctx.lineTo(g.cx - w * 1.15, g.tableY + 70 * g.S); ctx.fill();
  ctx.fillStyle = '#3a2412'; ctx.fillRect(g.cx - w * 1.15, g.tableY + 70 * g.S, w * 2.3, 24 * g.S);
  ctx.fillStyle = '#2a1a0d'; ctx.fillRect(g.cx - 40 * g.S, g.tableY + 94 * g.S, 80 * g.S, H);
  // pads
  ctx.fillStyle = '#c0283f';
  [-1, 1].forEach(d => { ctx.beginPath(); ctx.ellipse(g.cx + d * g.elbowDX, g.tableY + 14 * g.S, 48 * g.S, 14 * g.S, 0, 0, 7); ctx.fill(); });
  // win zones
  [-1, 1].forEach(d => {
    ctx.fillStyle = d < 0 ? '#ff3d7f55' : '#00e5ff55';
    ctx.beginPath(); ctx.ellipse(g.cx + d * 230 * g.S, g.tableY - 4 * g.S, 50 * g.S, 10 * g.S, 0, 0, 7); ctx.fill();
  });
}

function limb(x1, y1, x2, y2, w, fill, stroke) {
  ctx.lineCap = 'round';
  ctx.strokeStyle = stroke; ctx.lineWidth = w + 6; ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
  ctx.strokeStyle = fill; ctx.lineWidth = w; ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
}

function drawArm(dir, h, skin, sleeve, strain, t) {
  const g = geom();
  const ex = g.cx + dir * g.elbowDX, ey = g.tableY + 6 * g.S;
  const sx = g.cx + dir * (g.elbowDX + 230 * g.S), sy = g.tableY - 120 * g.S;
  const jitter = strain * Math.sin(t / 25 + dir) * 2;
  // upper arm (bulges with strain)
  limb(sx, sy, ex, ey, (78 + strain * 10) * g.S, skin, '#1a0f0a');
  // sleeve
  limb(sx + dir * 40 * g.S, sy - 30 * g.S, sx, sy, 110 * g.S, sleeve, '#1a0f0a');
  // forearm
  limb(ex, ey, h.x + jitter, h.y, (58 + strain * 6) * g.S, skin, '#1a0f0a');
  // vein when straining
  if (strain > .5) {
    ctx.strokeStyle = '#00000033'; ctx.lineWidth = 3 * g.S; ctx.beginPath();
    const mx = (ex + h.x) / 2, my = (ey + h.y) / 2;
    ctx.moveTo(ex, ey - 10 * g.S); ctx.quadraticCurveTo(mx + 10 * g.S, my, h.x, h.y + 20 * g.S); ctx.stroke();
  }
  // wristband
  const k = .78, wx = ex + (h.x - ex) * k, wy = ey + (h.y - ey) * k;
  ctx.save(); ctx.translate(wx, wy); ctx.rotate(Math.atan2(h.y - ey, h.x - ex) + Math.PI / 2);
  ctx.fillStyle = sleeve; ctx.strokeStyle = '#1a0f0a'; ctx.lineWidth = 3;
  ctx.beginPath(); ctx.roundRect(-36 * g.S, -9 * g.S, 72 * g.S, 18 * g.S, 6 * g.S); ctx.fill(); ctx.stroke(); ctx.restore();
}

function drawFists(h, skinL, skinR) {
  const g = geom();
  ctx.save(); ctx.translate(h.x, h.y); ctx.rotate(h.ang);
  ctx.strokeStyle = '#1a0f0a'; ctx.lineWidth = 3;
  ctx.fillStyle = skinR; ctx.beginPath(); ctx.ellipse(10 * g.S, 0, 42 * g.S, 38 * g.S, 0, 0, 7); ctx.fill(); ctx.stroke();
  ctx.fillStyle = skinL; ctx.beginPath(); ctx.ellipse(-10 * g.S, 4 * g.S, 40 * g.S, 36 * g.S, 0, 0, 7); ctx.fill(); ctx.stroke();
  // knuckles
  ctx.strokeStyle = '#00000044';
  for (let i = -1; i <= 1; i++) { ctx.beginPath(); ctx.arc(-14 * g.S, i * 14 * g.S, 10 * g.S, -1.2, 1.2); ctx.stroke(); }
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
  drawBackground(t);
  drawTable();

  if (phase !== 'menu' && phase !== 'lobby') {
    const h = hands();
    const me = players[you] || { f: 0 }, op = players[1 - you] || { f: 0 };
    drawArm(1, h, '#c98a5b', '#ff3d7f', Math.min(1, op.f / 30), t);  // opponent (right)
    drawArm(-1, h, '#f1c7a0', '#00e5ff', Math.min(1, me.f / 30 + myPunch * .3), t); // me (left)
    drawFists(h, '#f1c7a0', '#c98a5b');

    // tension meter
    const g = geom(), bw = 360 * g.S, by = g.tableY + 120 * g.S;
    ctx.fillStyle = '#0008'; ctx.fillRect(g.cx - bw / 2 - 4, by - 4, bw + 8, 22);
    const lg = ctx.createLinearGradient(g.cx - bw / 2, 0, g.cx + bw / 2, 0);
    lg.addColorStop(0, '#ff3d7f'); lg.addColorStop(.5, '#555'); lg.addColorStop(1, '#00e5ff');
    ctx.fillStyle = lg; ctx.fillRect(g.cx - bw / 2, by, bw, 14);
    const mx = g.cx - viewPos * bw / 2;
    ctx.fillStyle = '#fff'; ctx.fillRect(mx - 4, by - 6, 8, 26);
  } else {
    // idle demo arms in menu
    viewPos = Math.sin(t / 900) * .25;
    const h = hands();
    drawArm(1, h, '#c98a5b', '#ff3d7f', .3, t);
    drawArm(-1, h, '#f1c7a0', '#00e5ff', .3, t);
    drawFists(h, '#f1c7a0', '#c98a5b');
  }

  // sparks
  sparks = sparks.filter(s => s.life > 0);
  for (const s of sparks) {
    s.x += s.vx; s.y += s.vy; s.vy += .35; s.life -= .022;
    ctx.globalAlpha = Math.max(0, s.life); ctx.fillStyle = s.color;
    ctx.fillRect(s.x, s.y, 5, 5);
  }
  ctx.globalAlpha = 1;
  if (flash > .05) { ctx.fillStyle = `rgba(255,255,255,${flash * .25})`; ctx.fillRect(0, 0, W, H); }
  ctx.restore();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
