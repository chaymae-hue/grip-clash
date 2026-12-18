// Grip Clash — match logic that runs in the HOST player's browser.
// Same protocol the old Node server used; "sockets" are tiny adapters.
window.createHostRoom = function (code, hostName, toHost) {
  const TICK = 1000 / 30, ROUNDS_TO_WIN = 2;
  const KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
  const room = { code, players: [], state: 'lobby', round: 1, pos: 0 };

  const send = (sock, msg) => sock && sock.send(msg);
  const broadcast = msg => room.players.forEach(p => send(p.sock, msg));
  const newPlayer = (sock, name) => ({ sock, name: (name || 'Player').slice(0, 14), force: 0, stamina: 1, stunUntil: 0, wins: 0, ready: false });

  function resetRound() {
    room.pos = 0; room.prompt = null;
    room.nextPrompt = Date.now() + 3000 + 2500 + Math.random() * 2000;
    room.players.forEach(p => { p.force = 0; p.stamina = 1; p.stunUntil = 0; });
  }
  function startCountdown() {
    resetRound(); room.state = 'countdown'; room.goAt = Date.now() + 3000;
    broadcast({ t: 'countdown', goIn: 3000, round: room.round });
  }
  function lobby() {
    broadcast({ t: 'lobby', code, players: room.players.map(p => ({ name: p.name, ready: p.ready, wins: p.wins })) });
  }

  function tick() {
    const now = Date.now();
    if (room.state === 'countdown' && now >= room.goAt) room.state = 'fight';
    if (room.state !== 'fight' || room.players.length < 2) return;
    const [a, b] = room.players;
    for (const p of room.players) { p.force *= 0.86; p.stamina = Math.min(1, p.stamina + 0.012); }
    room.pos = Math.max(-1, Math.min(1, room.pos + (b.force - a.force) * 0.0022));

    if (!room.prompt && now >= room.nextPrompt) {
      room.prompt = { key: KEYS[Math.floor(Math.random() * 4)], until: now + 1600 };
      broadcast({ t: 'prompt', key: room.prompt.key, until: room.prompt.until });
    }
    if (room.prompt && now > room.prompt.until) {
      room.prompt = null; room.nextPrompt = now + 2500 + Math.random() * 3000;
      broadcast({ t: 'promptEnd', winner: -1 });
    }
    if (Math.abs(room.pos) >= 1) {
      const w = room.pos < 0 ? 0 : 1;
      room.players[w].wins++; room.state = 'roundEnd'; room.prompt = null;
      const matchOver = room.players[w].wins >= ROUNDS_TO_WIN;
      broadcast({ t: 'roundEnd', winner: w, wins: room.players.map(p => p.wins), matchOver });
      if (matchOver) { room.state = 'matchEnd'; room.players.forEach(p => { p.ready = false; }); }
      else { room.round++; setTimeout(() => { if (room.players.length === 2) startCountdown(); }, 2500); }
    }
    broadcast({ t: 'state', pos: room.pos, p: room.players.map(p => ({ f: p.force, s: p.stamina, stun: p.stunUntil > now })) });
  }

  function onTap(idx) {
    if (room.state !== 'fight') return;
    const p = room.players[idx];
    if (p.stunUntil > Date.now()) return;
    p.force = Math.min(60, p.force + 4 + 6 * p.stamina);
    p.stamina = Math.max(0, p.stamina - 0.035);
  }
  function onKey(idx, key) {
    if (room.state !== 'fight' || !room.prompt) return;
    const now = Date.now(), p = room.players[idx];
    if (p.stunUntil > now) return;
    if (key === room.prompt.key) {
      room.pos += idx === 0 ? -0.28 : 0.28;
      room.prompt = null; room.nextPrompt = now + 2500 + Math.random() * 3000;
      broadcast({ t: 'promptEnd', winner: idx });
    } else { p.stunUntil = now + 700; p.force = 0; send(p.sock, { t: 'stunned' }); }
  }

  function handle(idx, m) {
    switch (m.t) {
      case 'ready':
        if (room.state !== 'lobby' && room.state !== 'matchEnd') return;
        room.players[idx].ready = true;
        if (room.state === 'matchEnd') room.state = 'lobby';
        lobby();
        if (room.players.length === 2 && room.players.every(p => p.ready)) {
          room.players.forEach(p => { p.wins = 0; }); room.round = 1;
          broadcast({ t: 'matchStart', names: room.players.map(p => p.name) });
          startCountdown();
        }
        break;
      case 'tap': onTap(idx); break;
      case 'key': onKey(idx, m.key); break;
    }
  }

  // host = player 0 (local)
  room.players.push(newPlayer({ send: toHost }, hostName));
  const timer = setInterval(tick, TICK);
  toHost({ t: 'joined', code, you: 0 });
  lobby();

  return {
    fromHost: m => handle(0, m),
    // returns false if room full
    addGuest(name, sendToGuest) {
      if (room.players.length >= 2) return false;
      room.players.push(newPlayer({ send: sendToGuest }, name));
      sendToGuest({ t: 'joined', code, you: 1 });
      lobby();
      return true;
    },
    fromGuest: m => room.players[1] && handle(1, m),
    guestLeft() {
      room.players = room.players.slice(0, 1);
      room.state = 'lobby'; room.prompt = null;
      room.players.forEach(p => { p.wins = 0; p.ready = false; });
      broadcast({ t: 'opponentLeft' }); lobby();
    },
    close() { clearInterval(timer); },
  };
};
