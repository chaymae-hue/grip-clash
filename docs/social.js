// Grip Clash — in-room chat + optional voice call.
// Chat and voice set-up messages go through the same relay as the game (sendPeer).
// Voice audio itself is a direct WebRTC link between the two browsers.
const SOCIAL = { chat: 1, rtc: 1, voice: 1 };
let peerOnline = false, unread = 0;

// ---------- chat ----------
const chatLog = $('chatLog'), chatInput = $('chatInput');
function addChat(who, text, cls) {
  const div = document.createElement('div');
  div.className = 'msg ' + (cls || '');
  div.innerHTML = who ? `<b>${esc(who)}:</b> ${esc(text)}` : esc(text);
  chatLog.appendChild(div);
  while (chatLog.children.length > 80) chatLog.firstChild.remove();
  chatLog.scrollTop = chatLog.scrollHeight;
  if (cls !== 'me' && $('social').classList.contains('collapsed')) { unread++; updateBadge(); }
}
function updateBadge() { $('chatBadge').textContent = unread ? unread : ''; $('chatBadge').classList.toggle('hidden', !unread); }
function sendChat() {
  const text = chatInput.value.trim().slice(0, 200);
  if (!text) return;
  if (!peerOnline) { addChat('', 'Nobody else is in the room yet.', 'sys'); return; }
  sendPeer({ t: 'chat', name: myName(), text });
  addChat('You', text, 'me');
  chatInput.value = '';
}
$('chatSend').onclick = sendChat;
chatInput.addEventListener('keydown', e => {
  e.stopPropagation();
  if (e.key === 'Enter') sendChat();
  if (e.key === 'Escape') chatInput.blur();
});
$('socialToggle').onclick = () => {
  const s = $('social'); s.classList.toggle('collapsed');
  if (!s.classList.contains('collapsed')) { unread = 0; updateBadge(); }
};
if (innerWidth < 700) $('social').classList.add('collapsed');
// quick keyboard shortcut: Enter focuses chat (when not already typing)
addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.tagName !== 'INPUT' && peerOnline) {
    $('social').classList.remove('collapsed'); unread = 0; updateBadge(); chatInput.focus(); e.preventDefault();
  }
});

// ---------- voice ----------
const ICE = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
let pc = null, micStream = null, micSender = null, makingOffer = false, ignoreOffer = false, micOn = false, theirMicOn = false;
const remoteAudio = new Audio(); remoteAudio.autoplay = true;

function ensurePc() {
  if (pc) return pc;
  pc = new RTCPeerConnection({ iceServers: ICE });
  pc.onnegotiationneeded = async () => {
    try { makingOffer = true; await pc.setLocalDescription(); sendPeer({ t: 'rtc', d: pc.localDescription.toJSON() }); }
    catch (e) { console.warn(e); } finally { makingOffer = false; }
  };
  pc.onicecandidate = e => { if (e.candidate) sendPeer({ t: 'rtc', c: e.candidate.toJSON() }); };
  pc.ontrack = e => {
    remoteAudio.srcObject = e.streams[0] || new MediaStream([e.track]);
    remoteAudio.play().catch(() => {});
  };
  pc.onconnectionstatechange = () => {
    if (pc && pc.connectionState === 'failed') { pc.restartIce(); setVoiceStatus('Voice could not connect on this network'); }
    else setVoiceStatus();
  };
  return pc;
}
async function onRtc(m) {
  const p = ensurePc();
  try {
    if (m.d) {
      const polite = !isHost;
      const collision = m.d.type === 'offer' && (makingOffer || p.signalingState !== 'stable');
      ignoreOffer = !polite && collision;
      if (ignoreOffer) return;
      await p.setRemoteDescription(m.d);
      if (m.d.type === 'offer') { await p.setLocalDescription(); sendPeer({ t: 'rtc', d: p.localDescription.toJSON() }); }
    } else if (m.c) {
      try { await p.addIceCandidate(m.c); } catch (e) { if (!ignoreOffer) console.warn(e); }
    }
  } catch (e) { console.warn('rtc', e); }
}
async function toggleMic() {
  if (!peerOnline) { addChat('', 'Voice starts once your opponent joins.', 'sys'); return; }
  if (micOn) {
    micOn = false;
    if (micSender) micSender.replaceTrack(null);
    if (micStream) micStream.getTracks().forEach(t => t.stop());
    micStream = null;
  } else {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch { addChat('', 'Microphone blocked. Allow mic access in your browser to use voice.', 'sys'); return; }
    const track = micStream.getAudioTracks()[0];
    const p = ensurePc();
    if (micSender) await micSender.replaceTrack(track);
    else micSender = p.addTrack(track, micStream);
    micOn = true;
  }
  sendPeer({ t: 'voice', on: micOn });
  remoteAudio.play().catch(() => {});
  setVoiceStatus();
}
function setVoiceStatus(msg) {
  const btn = $('micBtn');
  btn.textContent = micOn ? '🎤 Mic on' : '🎤 Mic off';
  btn.classList.toggle('on', micOn);
  btn.disabled = !peerOnline || !!(typeof bot !== 'undefined' && bot);
  $('spkBtn').textContent = remoteAudio.muted ? '🔇' : '🔊';
  const st = pc ? pc.connectionState : 'new';
  if (typeof bot !== 'undefined' && bot) { $('voiceStatus').textContent = 'Robot match: chat only'; return; }
  $('voiceStatus').textContent = msg || (!peerOnline ? 'Waiting for opponent'
    : st === 'connected' ? (theirMicOn ? 'Opponent mic on' : 'Voice connected')
    : (micOn || theirMicOn) ? 'Connecting voice…'
    : 'Turn on your mic to talk');
}
$('micBtn').onclick = toggleMic;
$('spkBtn').onclick = () => { remoteAudio.muted = !remoteAudio.muted; setVoiceStatus(); };

function resetVoice() {
  if (micStream) micStream.getTracks().forEach(t => t.stop());
  if (pc) pc.close();
  pc = micStream = micSender = null; micOn = theirMicOn = false; makingOffer = ignoreOffer = false;
  remoteAudio.srcObject = null;
}

// ---------- hooks called from game.js ----------
function onSocial(m) {
  if (m.t === 'chat') { addChat(m.name || 'Opponent', String(m.text || '').slice(0, 200)); beep(1500, .05); }
  if (m.t === 'rtc') onRtc(m);
  if (m.t === 'voice') { theirMicOn = !!m.on; addChat('', `Opponent turned their mic ${m.on ? 'on' : 'off'}.`, 'sys'); setVoiceStatus(); }
}
function socialPeer(online) {
  if (online === peerOnline) return;
  peerOnline = online;
  if (online) addChat('', 'Opponent joined. Say hi!', 'sys');
  else { resetVoice(); if (chatLog.children.length) addChat('', 'Opponent left.', 'sys'); }
  setVoiceStatus();
}
function socialReset() { peerOnline = false; resetVoice(); chatLog.innerHTML = ''; unread = 0; updateBadge(); setVoiceStatus(); }
setVoiceStatus();
