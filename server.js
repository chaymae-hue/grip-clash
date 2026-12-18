// Grip Clash — authoritative 2-player arm-wrestling server
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'docs');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const file = path.join(PUBLIC, path.normalize(p));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });
const rooms = new Map();

const TICK = 1000 / 30;
const ROUNDS_TO_WIN = 2;
const KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];

function code() {
  const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s;
  do { s = Array.from({ length: 4 }, () => c[Math.floor(Math.random() * c.length)]).join(''); }
  while (rooms.has(s));
  return s;
}

function send(ws, msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); }
function broadcast(room, msg) { room.players.forEach(p => send(p.ws, msg)); }

function newPlayer(ws, name) {
  return { ws, name: (name || 'Player').slice(0, 14), force: 0, stamina: 1, stunUntil: 0, wins: 0, taps: 0, ready: false };
}

function resetRound(room) {
  room.pos = 0;              // -1 = player 0 wins, +1 = player 1 wins
  room.prompt = null;
  room.nextPrompt = Date.now() + 3000 + 2500 + Math.random() * 2000;
  room.players.forEach(p => { p.force = 0; p.stamina = 1; p.stunUntil = 0; p.taps = 0; });
}

function startCountdown(room) {
  resetRound(room);
  room.state = 'countdown';
  room.goAt = Date.now() + 3000;
  broadcast(room, { t: 'countdown', goAt: room.goAt, round: room.round });
}

function lobby(room) {
  broadcast(room, {
    t: 'lobby', code: room.code,
    players: room.players.map(p => ({ name: p.name, ready: p.ready, wins: p.wins })),
  });
}

function tick(room) {
  const now = Date.now();
  if (room.state === 'countdown' && now >= room.goAt) room.state = 'fight';
  if (room.state !== 'fight') return;

  const [a, b] = room.players;
  for (const p of room.players) {
    p.force *= 0.86;                                  // force decays — keep mashing
    p.stamina = Math.min(1, p.stamina + 0.012);       // stamina regenerates
  }
  // pushing: player 0 pushes pos toward -1, player 1 toward +1
  room.pos += (b.force - a.force) * 0.0022;
  room.pos = Math.max(-1, Math.min(1, room.pos));

  // power-key prompt
  if (!room.prompt && now >= room.nextPrompt) {
    room.prompt = { key: KEYS[Math.floor(Math.random() * 4)], until: now + 1600 };
    broadcast(room, { t: 'prompt', key: room.prompt.key, until: room.prompt.until });
  }
  if (room.prompt && now > room.prompt.until) {
    room.prompt = null;
    room.nextPrompt = now + 2500 + Math.random() * 3000;
    broadcast(room, { t: 'promptEnd', winner: -1 });
  }

  if (Math.abs(room.pos) >= 1) {
    const w = room.pos < 0 ? 0 : 1;
    room.players[w].wins++;
    room.state = 'roundEnd';
    room.prompt = null;
    const matchOver = room.players[w].wins >= ROUNDS_TO_WIN;
    broadcast(room, { t: 'roundEnd', winner: w, wins: room.players.map(p => p.wins), matchOver });
    if (matchOver) {
      room.state = 'matchEnd';
      room.players.forEach(p => { p.ready = false; });
    } else {
      room.round++;
      setTimeout(() => { if (rooms.has(room.code) && room.players.length === 2) startCountdown(room); }, 2500);
    }
  }

  broadcast(room, {
    t: 'state', pos: room.pos,
    p: room.players.map(p => ({ f: p.force, s: p.stamina, stun: p.stunUntil > now })),
  });
}

function onTap(room, idx) {
  if (room.state !== 'fight') return;
  const p = room.players[idx];
  const now = Date.now();
  if (p.stunUntil > now) return;
  // each tap costs a little stamina; low stamina = weaker taps
  const power = 4 + 6 * p.stamina;
  p.force = Math.min(60, p.force + power);
  p.stamina = Math.max(0, p.stamina - 0.035);
  p.taps++;
}

function onKey(room, idx, key) {
  if (room.state !== 'fight' || !room.prompt) return;
  const now = Date.now();
  const p = room.players[idx];
  if (p.stunUntil > now) return;
  if (key === room.prompt.key) {
    // big surge toward the winner's side
    room.pos += idx === 0 ? -0.28 : 0.28;
    room.prompt = null;
    room.nextPrompt = now + 2500 + Math.random() * 3000;
    broadcast(room, { t: 'promptEnd', winner: idx });
  } else {
    p.stunUntil = now + 700;
    p.force = 0;
    send(p.ws, { t: 'stunned' });
  }
}

function leave(ws) {
  const room = ws.room;
  if (!room) return;
  room.players = room.players.filter(p => p.ws !== ws);
  ws.room = null;
  if (room.players.length === 0) {
    clearInterval(room.timer);
    rooms.delete(room.code);
    return;
  }
  room.state = 'lobby';
  room.players.forEach(p => { p.wins = 0; p.ready = false; });
  broadcast(room, { t: 'opponentLeft' });
  lobby(room);
}

wss.on('connection', ws => {
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const room = ws.room;
    const idx = room ? room.players.findIndex(p => p.ws === ws) : -1;

    switch (m.t) {
      case 'create': {
        if (room) leave(ws);
        const r = { code: code(), players: [newPlayer(ws, m.name)], state: 'lobby', round: 1, pos: 0 };
        r.timer = setInterval(() => tick(r), TICK);
        rooms.set(r.code, r);
        ws.room = r;
        send(ws, { t: 'joined', code: r.code, you: 0 });
        lobby(r);
        break;
      }
      case 'join': {
        const r = rooms.get(String(m.code || '').toUpperCase());
        if (!r) return send(ws, { t: 'error', msg: 'Room not found' });
        if (r.players.length >= 2) return send(ws, { t: 'error', msg: 'Room is full' });
        if (room) leave(ws);
        r.players.push(newPlayer(ws, m.name));
        ws.room = r;
        send(ws, { t: 'joined', code: r.code, you: 1 });
        lobby(r);
        break;
      }
      case 'ready': {
        if (!room || idx < 0) return;
        if (room.state !== 'lobby' && room.state !== 'matchEnd') return;
        room.players[idx].ready = true;
        if (room.state === 'matchEnd') room.state = 'lobby';
        lobby(room);
        if (room.players.length === 2 && room.players.every(p => p.ready)) {
          room.players.forEach(p => { p.wins = 0; });
          room.round = 1;
          broadcast(room, { t: 'matchStart', names: room.players.map(p => p.name) });
          startCountdown(room);
        }
        break;
      }
      case 'tap': if (room && idx >= 0) onTap(room, idx); break;
      case 'key': if (room && idx >= 0) onKey(room, idx, m.key); break;
      case 'leave': leave(ws); break;
    }
  });
  ws.on('close', () => leave(ws));
});

server.listen(PORT, () => {
  console.log(`\n  Grip Clash running!\n`);
  console.log(`  This laptop:   http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal) console.log(`  Other laptop:  http://${i.address}:${PORT}   (same Wi-Fi)`);
    }
  }
  console.log('');
});
