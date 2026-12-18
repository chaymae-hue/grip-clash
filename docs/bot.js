// Grip Clash — robot opponent for solo play.
// The match runs locally (host.js); the robot plays as the guest, sending taps and arrow keys.
const BOT_LEVELS = {
  easy:   { name: 'Rusty',    rate: 5.5,  jitter: .35, react: [700, 1150], acc: .7,  rest: false },
  medium: { name: 'Iron Joe', rate: 8,    jitter: .25, react: [430, 760],  acc: .86, rest: true },
  hard:   { name: 'The Vice', rate: 10.5, jitter: .15, react: [250, 470],  acc: .96, rest: true },
};
const BOT_LINES = {
  start: ['Beep boop. Prepare to lose.', 'My servos are warmed up.', 'Calibrating grip strength… done.', 'I never get tired. Probably.'],
  botWin: ['Too easy for my circuits.', 'Victory logged.', 'Need an oil change? No? Just you then.', 'That was 3% of my power.'],
  botLose: ['Recalibrating…', 'My battery was low, I swear.', 'Lucky. Run it back.', 'Error 404: strength not found.'],
  matchWin: ['GG. The machines win again.', 'Rematch? I could do this all day.'],
  matchLose: ['You beat a robot. Tell your friends.', 'Respect, human. Rematch?'],
  chat: ['I only speak fluent arm wrestling.', 'Less typing, more pushing.', 'Beep.', 'Interesting. Anyway, I am winning.', '01101000 01101001'],
};
let bot = null;
const pick = a => a[Math.floor(Math.random() * a.length)];
const KEYS4 = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];

function botSay(text, delay = 500) {
  const b = bot;
  setTimeout(() => { if (bot === b) { addChat(`🤖 ${b.L.name}`, text); beep(1500, .05); } }, delay);
}
function botHear(obj) {   // the player chatted to the robot
  if (obj.t === 'chat' && Math.random() < .7) botSay(pick(BOT_LINES.chat), 900 + Math.random() * 800);
}

function startBotMatch(name, level) {
  teardown();
  const L = BOT_LEVELS[level] || BOT_LEVELS.medium;
  bot = { L, level, stamina: 1, timers: [], tapTimer: null, alive: true };
  isHost = true;
  hostRoom = createHostRoom('BOT', name, m => handle(m));
  const b = bot;
  const later = (fn, ms) => { const t = setTimeout(() => { if (bot === b) fn(); }, ms); b.timers.push(t); };
  const toHost = m => hostRoom && bot === b && hostRoom.fromGuest(m);

  // tapping loop: a little irregular, like a human; smarter robots rest when tired
  let restUntil = 0;
  const tapLoop = () => {
    if (bot !== b) return;
    const now = Date.now();
    if (L.rest && b.stamina < .22 && now > restUntil) restUntil = now + 350 + Math.random() * 300;
    if (now >= restUntil) toHost({ t: 'tap' });
    const base = 1000 / L.rate;
    b.tapTimer = setTimeout(tapLoop, base * (1 + (Math.random() * 2 - 1) * L.jitter));
  };
  tapLoop();

  hostRoom.addGuest(`🤖 ${L.name}`, m => {
    if (bot !== b) return;
    switch (m.t) {
      case 'lobby':
        if (m.players[1] && !m.players[1].ready) later(() => toHost({ t: 'ready' }), 500);
        break;
      case 'matchStart': botSay(pick(BOT_LINES.start), 300); break;
      case 'state': b.stamina = m.p[1].s; break;
      case 'prompt': {
        const [lo, hi] = L.react;
        later(() => toHost({ t: 'key', key: Math.random() < L.acc ? m.key : pick(KEYS4.filter(k => k !== m.key)) }), lo + Math.random() * (hi - lo));
        break;
      }
      case 'roundEnd':
        if (m.matchOver) botSay(pick(m.winner === 1 ? BOT_LINES.matchWin : BOT_LINES.matchLose), 900);
        else if (Math.random() < .6) botSay(pick(m.winner === 1 ? BOT_LINES.botWin : BOT_LINES.botLose), 700);
        break;
    }
  });
  socialPeer(true);
  send({ t: 'ready' });   // jump straight into the match
}
function stopBot() {
  if (!bot) return;
  bot.timers.forEach(clearTimeout); clearTimeout(bot.tapTimer);
  bot = null;
}

// menu: difficulty picker + start button
let botLevel = localStorage.getItem('gc-bot') || 'medium';
function renderLevels() {
  document.querySelectorAll('#levels button').forEach(b => b.classList.toggle('sel', b.dataset.l === botLevel));
}
document.querySelectorAll('#levels button').forEach(b => b.onclick = () => { botLevel = b.dataset.l; localStorage.setItem('gc-bot', botLevel); renderLevels(); });
renderLevels();
$('vsBot').onclick = () => { $('err').textContent = ''; startBotMatch(myName(), botLevel); };
