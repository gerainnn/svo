// ============================================================
//  Prosto Zvonki — полная логика приложения
// ============================================================

// ===== Состояние =====
let peer = null;
let me = null;           // текущий пользователь
let friends = {};        // username -> { conn, status, messages, unread, files }
let groups = {};         // groupId -> { name, code, owner, members, channels, messages, threads, voiceMembers, unread }
let lobbyPeers = {};     // groupId -> Peer
let activeView = null;   // { type:'dm'|'group', target, channelId? }
let activeThread = null;
let replyTo = null;
let emojiCat = 'smileys';

let localStream = null;
let screenStream = null;
let micOn = true;
let camOn = false;
let sharing = false;
let callStart = null;
let callTimerId = null;
let call = null;         // { type, target?, groupId?, channelId?, participants:{}, connections:{} }
let pendingCall = null;
let callWatchdogId = null;   // авто-завершение DM-звонка при отсутствии ответа
let callHeartbeatId = null;  // пинг по дата-каналу / контроль ICE
let lastHeartbeat = 0;       // timestamp последнего полученного пинга от собеседника
let recvFiles = {};
let progEls = {};

let settings = {};
let actx = null;
let micGain = null;
let micAnalyser = null;
let micMeterId = null;
let micTesting = false;
let winFocused = true;
let typingTimers = {};
let myTypingTimer = null;
let amTyping = false;
let deafened = false;
let userVolumes = {};   // pid -> 0-200 (gain)
let userMuted = {};     // pid -> bool (locally muted)
let noiseGateNode = null;   // gain node для шумоподавления
let noiseGateFilter = null; // highpass фильтр
let noiseCompressor = null; // компрессор
let noiseGateEnabled = true;
let noiseGateThresh = 8;    // порог шумоподавления (0-100)
let remoteAudioNodes = {}; // pid -> { source, gain }
let remoteAnalysers = {};  // pid -> { src, an } (пассивный анализатор для индикации речи)
let speakingIntervalId = null;
const SPK_THRESH = 7;
let profile = {};
let myAvatar = null;
let activity = {};      // dateStr -> count
let lastSeen = {};      // username -> timestamp

const PFX = 'pz_';
const GPFX = 'pzgrp_';
const CHUNK = 60 * 1024;
const MAX_FILE = Infinity; // без ограничения размера

// ===== Утилиты =====
const pid = u => PFX + u;
const gpid = c => GPFX + c;
const uname = id => (id && id.startsWith(PFX)) ? id.slice(PFX.length) : (id || '');

const validName = s => /^[A-Za-z0-9]+(?:[ _-][A-Za-z0-9]+)*$/.test(s);

function genCode() {
  const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let r = '';
  for (let i = 0; i < 6; i++) r += c[Math.floor(Math.random() * c.length)];
  return r;
}

function genId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

function avColor(name) {
  const cs = ['#5865f2', '#23a559', '#f23f43', '#f0b232', '#00a8fc', '#eb459e', '#9b59b6', '#2ecc71', '#e67e22', '#3498db'];
  let h = 0;
  for (let i = 0; i < name.length; i++) h = name.charCodeAt(i) + ((h << 5) - h);
  return cs[Math.abs(h) % cs.length];
}

const initials = n => (n || '?').charAt(0).toUpperCase();

function applyAvatar(el, dataUrl, name) {
  if (!el) return;
  el.innerHTML = '';
  el.style.background = '';
  el.textContent = '';
  if (dataUrl) {
    const img = document.createElement('img');
    img.src = dataUrl;
    img.alt = '';
    el.appendChild(img);
  } else {
    el.style.background = avColor(name);
    el.textContent = initials(name);
  }
}

function fmtBytes(b) {
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
  if (b < 1073741824) return (b / 1048576).toFixed(1) + ' MB';
  return (b / 1073741824).toFixed(1) + ' GB';
}

function fmtTime(t) {
  const d = new Date(t);
  return d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0');
}

function esc(text) {
  const d = document.createElement('div');
  d.textContent = text;
  return d.innerHTML;
}

function linkify(text) {
  const wrap = document.createElement('div');
  const parts = esc(text).split(/(https?:\/\/[^\s]+)/);
  for (const p of parts) {
    if (/^https?:\/\//.test(p)) {
      const a = document.createElement('a');
      a.href = p; a.target = '_blank'; a.rel = 'noopener';
      a.style.cssText = 'color:inherit;text-decoration:underline';
      a.textContent = p;
      wrap.appendChild(a);
    } else if (p) {
      wrap.appendChild(document.createTextNode(p));
    }
  }
  return wrap.innerHTML;
}

function scrollBottom(id) { const el = document.getElementById(id); if (el) el.scrollTop = el.scrollHeight; }

async function hashPass(password, salt) {
  if (!salt) {
    const sb = crypto.getRandomValues(new Uint8Array(16));
    salt = Array.from(sb).map(b => b.toString(16).padStart(2, '0')).join('');
  }
  const km = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const db = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: new TextEncoder().encode(salt), iterations: 100000, hash: 'SHA-256' }, km, 256);
  return salt + ':' + Array.from(new Uint8Array(db)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function verifyPass(password, stored) {
  const ci = stored.indexOf(':');
  if (ci === -1) return false;
  const result = await hashPass(password, stored.slice(0, ci));
  return result.split(':')[1] === stored.slice(ci + 1);
}

// ===== Хранилище =====
function load(key, def) { try { return JSON.parse(localStorage.getItem(key) || JSON.stringify(def)); } catch { return def; } }
function save(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); } catch {} }

let saveTimers = {};
function debouncedSave(key, val) {
  if (saveTimers[key]) clearTimeout(saveTimers[key]);
  saveTimers[key] = setTimeout(() => { save(key, val); delete saveTimers[key]; }, 500);
}

const getUsers = () => load('pz_users', {});
const saveUsers = u => save('pz_users', u);
const getFriendList = () => load('pz_friends_' + me, []);
const saveFriendList = l => save('pz_friends_' + me, l);
const getDmMsgs = u => load('pz_dm_' + me + '_' + u, []);
const saveDmMsgs = (u, m) => debouncedSave('pz_dm_' + me + '_' + u, m);
const getGroupsData = () => load('pz_groups_' + me, {});
const saveGroupsData = () => {
  const d = {};
  for (const id in groups) {
    const g = groups[id];
    d[id] = { name: g.name, code: g.code, owner: g.owner, members: g.members, channels: g.channels, voiceMembers: g.voiceMembers || {} };
  }
  save('pz_groups_' + me, d);
};
const getGMsgs = (gid, cid) => load('pz_gmsg_' + me + '_' + gid + '_' + cid, []);
const saveGMsgs = (gid, cid, m) => debouncedSave('pz_gmsg_' + me + '_' + gid + '_' + cid, m);
const getThreadMsgs = (gid, mid) => load('pz_thread_' + me + '_' + gid + '_' + mid, []);
const saveThreadMsgs = (gid, mid, m) => debouncedSave('pz_thread_' + me + '_' + gid + '_' + mid, m);

function getSettings() {
  const s = load('pz_settings_' + me, {});
  return {
    audioInput: s.audioInput || 'default',
    videoInput: s.videoInput || 'default',
    audioOutput: s.audioOutput || 'default',
    outputVolume: s.outputVolume !== undefined ? s.outputVolume : 100,
    micGain: s.micGain !== undefined ? s.micGain : 100,
    notifications: s.notifications !== undefined ? s.notifications : true,
    sounds: s.sounds !== undefined ? s.sounds : true,
    noiseSuppression: s.noiseSuppression !== undefined ? s.noiseSuppression : true,
    noiseThresh: s.noiseThresh !== undefined ? s.noiseThresh : 8,
    screenRes: s.screenRes || '720p',
    screenFps: s.screenFps || '60',
  };
}
function saveSettings() { save('pz_settings_' + me, settings); }

const getProfile = () => load('pz_profile_' + me, { status: '', displayName: '', bio: '' });
function saveProfile() { save('pz_profile_' + me, profile); }
const getAvatar = () => localStorage.getItem('pz_avatar_' + me) || null;
function saveAvatar(dataUrl) { try { localStorage.setItem('pz_avatar_' + me, dataUrl); } catch {} myAvatar = dataUrl; }
const getActivity = () => load('pz_activity_' + me, {});
function saveActivity() { save('pz_activity_' + me, activity); }
const getLastSeen = () => load('pz_lastseen', {});
function saveLastSeen() { save('pz_lastseen', lastSeen); }
const getTheme = () => localStorage.getItem('pz_theme') || 'light';
function setTheme(t) { localStorage.setItem('pz_theme', t); document.body.classList.remove('light', 'dark'); document.body.classList.add(t); }

const ACCENT_PRESETS = ['#5865f2', '#7c5cfc', '#23a559', '#f0b232', '#f23f43', '#00a8fc', '#eb459e', '#ff7b00'];
function getAccent() { return localStorage.getItem('pz_accent') || '#5865f2'; }
function applyAccent(color) {
  if (!color) return;
  localStorage.setItem('pz_accent', color);
  const root = document.documentElement.style;
  root.setProperty('--accent', color);
  root.setProperty('--accent-hover', shadeColor(color, -18));
  root.setProperty('--accent-grad', 'linear-gradient(135deg, ' + color + ', ' + shadeColor(color, 18) + ')');
  const m = color.match(/^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i);
  if (m) { const r = parseInt(m[1], 16), g = parseInt(m[2], 16), b = parseInt(m[3], 16); root.setProperty('--accent-soft', 'rgba(' + r + ',' + g + ',' + b + ',0.15)'); root.setProperty('--accent-glow', 'rgba(' + r + ',' + g + ',' + b + ',0.4)'); }
}
function shadeColor(hex, percent) {
  let R, G, B; const m = hex.replace('#', '').match(/.{2}/g); if (!m) return hex;
  R = parseInt(m[0], 16); G = parseInt(m[1], 16); B = parseInt(m[2], 16);
  R = Math.max(0, Math.min(255, Math.round(R + R * percent / 100)));
  G = Math.max(0, Math.min(255, Math.round(G + G * percent / 100)));
  B = Math.max(0, Math.min(255, Math.round(B + B * percent / 100)));
  return '#' + R.toString(16).padStart(2, '0') + G.toString(16).padStart(2, '0') + B.toString(16).padStart(2, '0');
}

// Масштаб приложения под размер окна (как в нормальных приложениях)
function getScalePref() { return localStorage.getItem('pz_scale') || 'auto'; }
function setScalePref(v) { localStorage.setItem('pz_scale', v); updateAppScale(); }
function updateAppScale() {
  const pref = getScalePref();
  let zoom;
  if (pref === 'auto') {
    const w = window.innerWidth;
    zoom = w >= 1600 ? 1.3 : w >= 1400 ? 1.2 : w >= 1200 ? 1.1 : w >= 1000 ? 1.0 : w >= 800 ? 0.88 : 0.75;
  } else { zoom = parseFloat(pref) || 1.0; }
  document.body.style.zoom = zoom;
}

// Кастомный фон чата по вью (DM/канал)
function viewKey() {
  if (!activeView) return null;
  return activeView.type === 'dm' ? 'dm_' + activeView.target : 'grp_' + activeView.target + '_' + activeView.channelId;
}
function getBg(key) { return localStorage.getItem('pz_bg_' + me + '_' + key) || null; }
function setBg(key, dataUrl) { if (dataUrl) { try { localStorage.setItem('pz_bg_' + me + '_' + key, dataUrl); } catch {} } else localStorage.removeItem('pz_bg_' + me + '_' + key); applyChatBg(); }
function applyChatBg() {
  const ms = document.querySelector('.msg-scroll');
  const key = viewKey();
  const bg = key ? getBg(key) : null;
  if (bg) { ms.style.backgroundImage = "url('" + bg + "')"; ms.style.backgroundSize = 'cover'; ms.style.backgroundPosition = 'center'; ms.style.backgroundAttachment = 'local'; ms.classList.add('has-bg'); }
  else { ms.style.backgroundImage = ''; ms.classList.remove('has-bg'); }
}

function todayStr() { const d = new Date(); return d.getFullYear() + '-' + (d.getMonth()+1) + '-' + d.getDate(); }
function recordActivity() { const t = todayStr(); activity[t] = (activity[t] || 0) + 1; saveActivity(); }

function relativeTime(ts) {
  const diff = Date.now() - ts;
  if (diff < 60000) return 'только что';
  if (diff < 3600000) return Math.floor(diff/60000) + ' мин назад';
  if (diff < 86400000) return Math.floor(diff/3600000) + ' ч назад';
  if (diff < 604800000) return Math.floor(diff/86400000) + ' дн назад';
  const d = new Date(ts);
  return d.getDate() + '.' + (d.getMonth()+1) + '.' + d.getFullYear();
}

// ===== Вход =====
async function doLogin() {
  const u = document.getElementById('login-username').value.trim();
  const p = document.getElementById('login-password').value;
  const err = document.getElementById('login-error');
  err.textContent = '';
  if (!u || !p) { err.textContent = 'Введите имя и пароль'; return; }
  if (!validName(u)) { err.textContent = 'Имя: буквы, цифры, _ и -'; return; }
  const users = getUsers();
  if (users[u]) {
    if (!(await verifyPass(p, users[u]))) { err.textContent = 'Неверный пароль'; return; }
  } else {
    users[u] = await hashPass(p);
    saveUsers(users);
  }
  me = u;
  save('pz_current_user', me);
  if (document.getElementById('remember-me').checked) save('pz_remember', { user: u, pass: p });
  else localStorage.removeItem('pz_remember');
  settings = getSettings();
  noiseGateEnabled = settings.noiseSuppression;
  noiseGateThresh = settings.noiseThresh;
  profile = getProfile();
  myAvatar = getAvatar();
  activity = getActivity();
  setTheme(getTheme());
  recordActivity();
  showApp();
}

function showApp() {
  document.getElementById('login-screen').classList.add('hidden');
  document.getElementById('app-screen').classList.remove('hidden');
  applyAvatar(document.getElementById('user-avatar'), myAvatar, me);
  document.getElementById('user-name').textContent = profile.displayName || me;

  const sg = getGroupsData();
  lastSeen = getLastSeen();
  groups = {};
  for (const id in sg) {
    groups[id] = { ...sg[id], messages: {}, threads: {} };
    groups[id].channels.forEach(ch => { groups[id].messages[ch.id] = getGMsgs(id, ch.id); });
    groups[id].channels.filter(c => c.type === 'text').forEach(ch => {
      (groups[id].messages[ch.id] || []).filter(m => !m.threadId).forEach(m => {
        const tm = getThreadMsgs(id, m.id);
        if (tm.length) groups[id].threads[m.id] = tm;
      });
    });
  }

  initPeer();
  renderGuilds();
  renderChannels();
}

function doLogout() {
  leaveVoice();
  endCall();
  if (peer) try { peer.destroy(); } catch {}
  for (const g in lobbyPeers) try { lobbyPeers[g].destroy(); } catch {}
  lobbyPeers = {};
  peer = null; me = null; friends = {}; groups = {}; activeView = null; activeThread = null;
  localStorage.removeItem('pz_current_user');
  localStorage.removeItem('pz_remember');
  document.getElementById('app-screen').classList.add('hidden');
  document.getElementById('login-screen').classList.remove('hidden');
  document.getElementById('login-username').value = '';
  document.getElementById('login-password').value = '';
  document.getElementById('login-error').textContent = '';
  document.getElementById('login-username').focus();
}

// ===== Peer =====
function initPeer() {
  const st = document.getElementById('user-status');
  st.textContent = 'Подключение…';
  st.className = 'user-status connecting';

  peer = new Peer(pid(me), {
    debug: 0,
    config: { iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' },
      { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' },
    ]},
  });

  peer.on('open', () => {
    st.textContent = 'В сети';
    st.className = 'user-status';
    reconnectAttempts = 0;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (Notification && Notification.permission === 'default' && settings.notifications) Notification.requestPermission();
    getFriendList().forEach(u => connectTo(u));
    for (const gid in groups) {
      if (groups[gid].owner === me) startLobby(gid);
      groups[gid].members.forEach(m => { if (m !== me) connectTo(m); });
    }
    renderGuilds();
    renderChannels();
  });

  peer.on('error', err => {
    console.error('Peer error:', err);
    if (err.type === 'unavailable-id') { st.textContent = 'Имя занято'; st.className = 'user-status offline'; alert('Это имя уже используется.'); }
    else if (['network', 'socket-error', 'socket-closed'].includes(err.type)) { st.textContent = 'Нет связи'; st.className = 'user-status offline'; }
  });

  peer.on('connection', c => setupConn(c, uname(c.peer)));
  peer.on('call', c => onIncomingCall(c));
  peer.on('disconnected', () => {
    st.textContent = 'Переподключение…';
    st.className = 'user-status connecting';
    if (call) {
      // Во время звонка PeerJS-сокет мог отвалиться, но WebRTC-соединение
      // может жить. Не рвём звонок сразу — ждём heartbeat/ICE.
      console.warn('PeerJS disconnected во время звонка — WebRTC может продолжать');
    }
    scheduleReconnect(0);
  });
}

let reconnectTimer = null;
let reconnectAttempts = 0;
function scheduleReconnect(delay) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    if (peer && !peer.destroyed) {
      try {
        peer.reconnect();
        reconnectAttempts++;
        if (peer.socket && peer.socket._ws && peer.socket._ws.readyState === 1) {
          reconnectAttempts = 0;
        }
      } catch (e) { scheduleReconnect(Math.min(5000, 1000 * Math.pow(1.5, reconnectAttempts))); }
    }
  }, delay || 1000);
}

function connectTo(u) {
  if (u === me) return;
  if (friends[u] && friends[u].conn && friends[u].conn.open) return;
  setupConn(peer.connect(pid(u), { reliable: true }), u);
}

function setupConn(conn, u) {
  if (!friends[u]) friends[u] = { conn: null, status: 'connecting', files: {}, messages: getDmMsgs(u), unread: 0 };
  conn.on('open', () => {
    const wasOffline = !friends[u] || friends[u].status !== 'online';
    friends[u].conn = conn; friends[u].status = 'online';
    lastSeen[u] = Date.now(); saveLastSeen();
    conn.send({ type: 'hello', from: me, friends: getFriendList(), profile: { status: profile.status, displayName: profile.displayName, bio: profile.bio, avatar: myAvatar } });
    renderChannels();
    if (wasOffline && getFriendList().includes(u) && settings.sounds) playCallSound('online', true);
  });
  conn.on('data', d => onData(d, u, conn));
  conn.on('close', () => { if (friends[u]) { friends[u].status = 'offline'; friends[u].conn = null; renderChannels(); peerOfflineVoice(u); } });
  conn.on('error', () => { if (friends[u]) { friends[u].status = 'offline'; friends[u].conn = null; renderChannels(); } });
  setTimeout(() => { if (friends[u] && friends[u].status === 'connecting') { friends[u].status = 'offline'; renderChannels(); } }, 15000);
}

// ===== Lobby (владелец группы) =====
function startLobby(gid) {
  const g = groups[gid]; if (!g) return;
  if (lobbyPeers[gid]) try { lobbyPeers[gid].destroy(); } catch {}
  const lp = new Peer(gpid(g.code), { debug: 0, config: peer.options.config });
  lp.on('connection', c => {
    c.on('open', () => c.send({ type: 'group-info', group: { id: gid, name: g.name, code: g.code, owner: g.owner, channels: g.channels, voiceMembers: g.voiceMembers || {} }, members: g.members }));
    c.on('data', d => {
      if (d.type === 'join') {
        if (!g.members.includes(d.user)) { g.members.push(d.user); saveGroupsData(); }
        g.members.forEach(m => { if (m !== me && friends[m]?.conn?.open) friends[m].conn.send({ type: 'member-add', gid, user: d.user, members: g.members }); });
        renderChannels();
      }
    });
  });
  lp.on('error', e => console.error('Lobby error:', e));
  lobbyPeers[gid] = lp;
}

// ===== Обработка данных =====
function onData(d, u, conn) {
  if (!d || !d.type) return;
  switch (d.type) {
    case 'hello':
      if (friends[u]) { friends[u].status = 'online'; friends[u].conn = conn; }
      lastSeen[u] = Date.now(); saveLastSeen();
      if (d.profile) { if (!friends[u]) friends[u] = { conn: null, status: 'online', files: {}, messages: getDmMsgs(u), unread: 0 }; friends[u].profile = d.profile; friends[u].displayName = d.profile.displayName || u; }
      if (d.friends && d.friends.includes(me) && !getFriendList().includes(u)) {
        const fl = getFriendList(); fl.push(u); saveFriendList(fl);
        if (!friends[u]) friends[u] = { conn: null, status: 'online', files: {}, messages: getDmMsgs(u), unread: 0 };
      }
      if (d.groups) d.groups.forEach(gid => { if (groups[gid] && !groups[gid].members.includes(u)) { groups[gid].members.push(u); saveGroupsData(); } });
      renderChannels();
      break;

    case 'friend-req':
      showFriendReq(u);
      break;
    case 'friend-accept':
      const fl = getFriendList(); if (!fl.includes(u)) { fl.push(u); saveFriendList(fl); }
      if (!friends[u]) friends[u] = { conn: null, status: 'online', files: {}, messages: getDmMsgs(u), unread: 0 };
      else friends[u].status = 'online';
      renderChannels();
      showToast(u + ' принял(а) запрос в друзья', 'Теперь вы можете общаться', '🤝');
      break;

    case 'dm-msg':
      addDmMsg(u, { id: d.id, sender: 'them', name: u, text: d.text, time: d.time, reply: d.reply });
      break;
    case 'dm-file-meta': recvFileStart('dm', u, d); break;
    case 'dm-file-chunk': recvFileChunk('dm', u, d); break;
    case 'dm-file-end': recvFileDone('dm', u, d); break;
    case 'dm-folder-meta': recvFolderMeta('dm', u, d); break;
    case 'dm-folder-end': recvFolderEnd('dm', u, d); break;

    case 'g-msg': onGroupMsg(d); break;
    case 'g-thread-msg': onGroupThread(d); break;
    case 'g-file-meta': recvFileStart('group', u, d); break;
    case 'g-file-chunk': recvFileChunk('group', u, d); break;
    case 'g-file-end': recvFileDone('group', u, d); break;
    case 'g-folder-meta': recvFolderMeta('group', u, d); break;
    case 'g-folder-end': recvFolderEnd('group', u, d); break;
    case 'member-add':
      if (groups[d.gid]) { if (!groups[d.gid].members.includes(d.user)) groups[d.gid].members.push(d.user); groups[d.gid].members = d.members || groups[d.gid].members; saveGroupsData(); if (d.user !== me) connectTo(d.user); renderChannels(); }
      break;
    case 'channel-add':
      if (groups[d.gid] && !groups[d.gid].channels.find(c => c.id === d.channel.id)) { groups[d.gid].channels.push(d.channel); groups[d.gid].messages[d.channel.id] = []; saveGroupsData(); renderChannels(); }
      break;
    case 'group-rename':
      if (groups[d.gid]) { groups[d.gid].name = d.name; groups[d.gid].members = d.members || groups[d.gid].members; saveGroupsData(); renderGuilds(); renderChannels(); }
      break;
    case 'kick':
      if (d.gid && groups[d.gid]) { groups[d.gid].members = d.members || groups[d.gid].members.filter(x => x !== d.user); saveGroupsData(); renderChannels(); }
      break;
    case 'kick-notify':
      if (groups[d.gid]) { delete groups[d.gid]; saveGroupsData(); activeView = null; showEmpty(); renderGuilds(); renderChannels(); }
      showToast('Вас исключили', 'Из группы «' + (d.name || 'группа') + '»', '⚠'); playCallSound('disconnect', true);
      break;
    case 'voice-join': onVoiceJoin(d); break;
    case 'voice-leave': onVoiceLeave(d); break;
    case 'typing': onTyping(d, u); break;
    case 'call-end': endCall(); break;
    case 'call-mute': onCallMute(d, u); break;
    case 'call-ping': onCallPong(d, u); break;
    case 'nudge': onNudge(d, u); break;
    case 'reaction': onReaction(d, u); break;
    case 'group-call-invite': onGroupCallInvite(d, u); break;
    case 'group-call-end':
      if (call?.type === 'groupcall' && call.groupId === d.gid) {
        const p = pid(u);
        if (call.connections[p]) { try { call.connections[p].close(); } catch {} delete call.connections[p]; }
        if (remoteAnalysers[p]) { try { remoteAnalysers[p].src.disconnect(); } catch {} delete remoteAnalysers[p]; }
        if (call.participants[p]) { delete call.participants[p]; renderCallGrid(); }
      }
      break;
    case 'profile': onProfile(d, u); break;
  }
}

// ===== Друзья =====
function addFriend() {
  const inp = document.getElementById('friend-input');
  const u = inp.value.trim();
  inp.value = '';
  document.getElementById('add-friend-modal').classList.add('hidden');
  if (!u) return;
  if (u === me) { showToast('Ошибка', 'Нельзя добавить себя', '⚠'); return; }
  if (!validName(u)) { showToast('Ошибка', 'Имя может содержать буквы, цифры, _ и -', '⚠'); return; }
  const fl = getFriendList();
  if (fl.includes(u)) { showToast('Уже в друзьях', u + ' уже в списке', 'ℹ'); selectDm(u); return; }
  connectTo(u);
  setTimeout(() => {
    if (friends[u]?.conn?.open) {
      friends[u].conn.send({ type: 'friend-req', from: me });
      showToast('Запрос отправлен', 'Ожидание ответа от ' + u, '📨');
    } else {
      fl.push(u); saveFriendList(fl);
      if (!friends[u]) friends[u] = { conn: null, status: 'offline', files: {}, messages: getDmMsgs(u), unread: 0 };
      else friends[u].messages = getDmMsgs(u);
      showToast('Добавлен', u + ' добавлен (не в сети — запрос будет отправлен позже)', '✅');
      renderChannels();
    }
  }, 2000);
}

function showFriendReq(u) {
  document.getElementById('friend-req-from').textContent = u + ' хочет добавить вас в друзья';
  document.getElementById('friend-req-modal').classList.remove('hidden');
  document.getElementById('friend-req-modal').dataset.from = u;
  showToast('Запрос в друзья', u + ' хочет добавить вас', '📨');
  playSound();
  if (!winFocused && window.electronAPI?.flashFrame) window.electronAPI.flashFrame(true);
}

function acceptFriend() {
  const u = document.getElementById('friend-req-modal').dataset.from;
  document.getElementById('friend-req-modal').classList.add('hidden');
  if (!u) return;
  const fl = getFriendList(); if (!fl.includes(u)) { fl.push(u); saveFriendList(fl); }
  if (!friends[u]) friends[u] = { conn: null, status: 'connecting', files: {}, messages: getDmMsgs(u), unread: 0 };
  connectTo(u);
  setTimeout(() => { if (friends[u]?.conn?.open) friends[u].conn.send({ type: 'friend-accept', from: me }); }, 2000);
  renderChannels();
  showToast('Друг добавлен', u + ' теперь в списке друзей', '✅');
}

function rejectFriend() {
  document.getElementById('friend-req-modal').classList.add('hidden');
}

// ===== DM сообщения =====
function selectDm(u) {
  activeView = { type: 'dm', target: u };
  activeThread = null;
  closeThreadPanel();
  if (friends[u]) friends[u].unread = 0;
  renderChannels();
  openChat();
}

function sendDm() {
  const inp = document.getElementById('msg-input');
  const text = inp.value.trim();
  if (!text || !activeView || activeView.type !== 'dm') return;
  const c = friends[activeView.target]?.conn;
  if (!c || !c.open) { showToast('Не в сети', 'Друг сейчас не доступен', '⚠'); return; }
  const id = genId(), t = Date.now();
  const msg = { id, sender: 'me', name: me, text, time: t, reply: replyTo };
  c.send({ type: 'dm-msg', id, text, time: t, reply: replyTo });
  addDmMsg(activeView.target, msg, true);
  inp.value = '';
  clearReply();
  stopTyping();
}

function addDmMsg(u, msg, save) {
  if (!friends[u]) friends[u] = { conn: null, status: 'offline', files: {}, messages: getDmMsgs(u), unread: 0 };
  friends[u].messages.push(msg);
  if (save) saveDmMsgs(u, friends[u].messages);
  const isActive = activeView && activeView.type === 'dm' && activeView.target === u;
  if (isActive) {
    renderMsg(msg, document.getElementById('messages'));
    scrollBottom('messages');
    if (msg.sender === 'them') { if (!winFocused) notify(u, msg.text, false); else playSound(); }
  } else {
    friends[u].unread = (friends[u].unread || 0) + 1;
    if (msg.sender === 'them') notify(u, msg.text, false);
    renderChannels();
  }
}

// ===== Группы =====
function createGroup() {
  const name = document.getElementById('guild-name-input').value.trim();
  if (!name) return;
  const code = genCode();
  const gid = 'g_' + genId();
  groups[gid] = {
    name, code, owner: me, members: [me],
    channels: [{ id: 'ch_' + genId(), name: 'общее', type: 'text' }, { id: 'ch_' + genId(), name: 'Голосовой', type: 'voice' }],
    messages: {}, threads: {}, voiceMembers: {},
  };
  groups[gid].channels.forEach(ch => { groups[gid].messages[ch.id] = []; });
  saveGroupsData();
  startLobby(gid);
  document.getElementById('add-guild-modal').classList.add('hidden');
  renderGuilds();
  selectGroup(gid);
  showGroupInfo(gid);
}

async function joinGroup() {
  const code = document.getElementById('guild-code-input').value.trim().toUpperCase();
  if (code.length < 4) { showToast('Ошибка', 'Введите корректный код', '⚠'); return; }
  const c = peer.connect(gpid(code), { reliable: true });
  let done = false;
  c.on('open', () => c.send({ type: 'join', user: me }));
  c.on('data', d => {
    if (d.type === 'group-info' && !done) {
      done = true;
      const gid = d.group.id;
      groups[gid] = { ...d.group, messages: {}, threads: {} };
      groups[gid].members = d.members.includes(me) ? d.members : [...d.members, me];
      groups[gid].channels.forEach(ch => { groups[gid].messages[ch.id] = getGMsgs(gid, ch.id); });
      saveGroupsData();
      d.members.forEach(m => { if (m !== me) connectTo(m); });
      c.close();
      document.getElementById('add-guild-modal').classList.add('hidden');
      renderGuilds();
      selectGroup(gid);
    }
  });
  c.on('error', () => { if (!done) showToast('Ошибка', 'Не удалось подключиться. Владелец группы должен быть онлайн.', '⚠'); });
  setTimeout(() => { if (!done) { try { c.close(); } catch {} showToast('Таймаут', 'Владелец группы не в сети', '⚠'); } }, 15000);
}

function leaveGroup(gid) {
  const g = groups[gid]; if (!g) return;
  leaveVoice();
  if (g.owner === me && lobbyPeers[gid]) { try { lobbyPeers[gid].destroy(); } catch {} delete lobbyPeers[gid]; }
  g.members.forEach(m => { if (m !== me && friends[m]?.conn?.open) friends[m].conn.send({ type: 'voice-leave', gid, channelId: '*', user: me }); });
  delete groups[gid]; saveGroupsData();
  activeView = null;
  document.getElementById('group-info-modal').classList.add('hidden');
  showEmpty();
  renderGuilds(); renderChannels();
}

function addChannel(type) {
  if (!activeView || activeView.type !== 'group') return;
  const g = groups[activeView.target]; if (!g) return;
  const name = document.getElementById('channel-name-input').value.trim().toLowerCase().replace(/\s+/g, '-');
  if (!name) return;
  const ch = { id: 'ch_' + genId(), name, type };
  g.channels.push(ch); g.messages[ch.id] = []; saveGroupsData();
  g.members.forEach(m => { if (m !== me && friends[m]?.conn?.open) friends[m].conn.send({ type: 'channel-add', gid: activeView.target, channel: ch }); });
  document.getElementById('add-channel-modal').classList.add('hidden');
  renderChannels();
  if (type === 'text') selectChannel(activeView.target, ch.id);
}

function showGroupInfo(gid) {
  const g = groups[gid]; if (!g) return;
  const isOwner = g.owner === me;
  document.getElementById('group-info-title').textContent = g.name + (isOwner ? ' (владелец)' : '');
  document.getElementById('group-code').textContent = g.code;
  const ml = document.getElementById('group-members');
  const titleEl = document.getElementById('group-members-title');
  if (titleEl) titleEl.textContent = 'Участники (' + g.members.length + '):';
  ml.innerHTML = '';
  const leaveBtn = document.getElementById('leave-group-btn');
  if (leaveBtn) leaveBtn.textContent = isOwner ? '🗑 Удалить группу' : 'Покинуть';
  g.members.forEach(m => {
    const d = document.createElement('div'); d.className = 'group-member';
    d.oncontextmenu = (e) => { if (m === me) return; e.preventDefault(); e.stopPropagation(); openUserMenuByUsername(m, e); };
    const a = document.createElement('div'); a.className = 'group-member-av';
    applyAvatar(a, friends[m]?.profile?.avatar, m);
    const n = document.createElement('div'); n.className = 'group-member-name';
    n.textContent = (friends[m]?.displayName || m) + (m === g.owner ? ' 👑' : '');
    const s = document.createElement('div'); s.className = 'group-member-status';
    const on = m === me || (friends[m] && friends[m].status === 'online');
    if (on) { s.textContent = 'в сети'; s.style.color = 'var(--green)'; }
    else { const ls = lastSeen[m]; s.textContent = ls ? 'был(а) ' + relativeTime(ls) : 'не в сети'; s.style.color = 'var(--text-dim)'; }
    d.appendChild(a); d.appendChild(n); d.appendChild(s);
    // Владелец может исключить
    if (isOwner && m !== me && m !== g.owner) {
      const k = document.createElement('button'); k.className = 'group-member-kick'; k.title = 'Исключить'; k.textContent = '✕';
      k.onclick = (e) => { e.stopPropagation(); kickMember(gid, m); };
      d.appendChild(k);
    }
    ml.appendChild(d);
  });
  document.getElementById('group-info-modal').classList.remove('hidden');
}

function kickMember(gid, m) {
  const g = groups[gid]; if (!g || g.owner !== me) return;
  if (!confirm('Исключить ' + (friends[m]?.displayName || m) + ' из группы?')) return;
  g.members = g.members.filter(x => x !== m); saveGroupsData();
  broadcast(gid, { type: 'kick', gid, user: m, members: g.members });
  if (friends[m]?.conn?.open) try { friends[m].conn.send({ type: 'kick-notify', gid, name: g.name }); } catch {}
  renderChannels();
  showGroupInfo(gid);
  showToast('Исключён', m + ' удалён из группы', '✅');
}

// ===== Групповые сообщения =====
function selectGroup(gid) {
  const g = groups[gid]; if (!g) return;
  const first = g.channels.find(c => c.type === 'text') || g.channels[0];
  activeView = { type: 'group', target: gid, channelId: first?.id };
  activeThread = null; closeThreadPanel();
  renderGuilds(); renderChannels(); openChat();
}

function selectChannel(gid, cid) {
  activeView = { type: 'group', target: gid, channelId: cid };
  activeThread = null; closeThreadPanel();
  if (groups[gid]?.unread) groups[gid].unread[cid] = 0;
  renderChannels(); openChat();
}

function sendGroupMsg() {
  const inp = document.getElementById('msg-input');
  const text = inp.value.trim();
  if (!text || !activeView || activeView.type !== 'group') return;
  const g = groups[activeView.target]; if (!g) return;
  const id = genId(), t = Date.now();
  const msg = { id, sender: 'me', name: me, text, time: t, reply: replyTo, threadId: null };
  broadcast(activeView.target, { type: 'g-msg', gid: activeView.target, channelId: activeView.channelId, msgId: id, sender: me, text, time: t, reply: replyTo, threadId: null });
  storeGMsg(activeView.target, activeView.channelId, msg);
  inp.value = '';
  clearReply();
  stopTyping();
}

function onGroupMsg(d) {
  const g = groups[d.gid]; if (!g) return;
  storeGMsg(d.gid, d.channelId, { id: d.msgId, sender: 'them', name: d.sender, text: d.text, time: d.time, reply: d.reply, threadId: null });
}

function storeGMsg(gid, cid, msg) {
  const g = groups[gid]; if (!g) return;
  if (!g.messages[cid]) g.messages[cid] = getGMsgs(gid, cid);
  g.messages[cid].push(msg);
  saveGMsgs(gid, cid, g.messages[cid]);
  const isActive = activeView && activeView.type === 'group' && activeView.target === gid && activeView.channelId === cid;
  if (isActive) {
    if (!activeThread) { renderMsg(msg, document.getElementById('messages')); scrollBottom('messages'); }
    if (msg.sender === 'them') { if (!winFocused || activeThread) { if (!winFocused) notify(msg.name, msg.text, true, g.name); else playSound(); } }
  } else if (!msg.threadId) {
    if (!g.unread) g.unread = {};
    g.unread[cid] = (g.unread[cid] || 0) + 1;
    if (msg.sender === 'them') notify(msg.name, msg.text, true, g.name);
    renderChannels();
  }
}

function broadcast(gid, data) {
  const g = groups[gid]; if (!g) return;
  g.members.forEach(m => { if (m !== me && friends[m]?.conn?.open) try { friends[m].conn.send(data); } catch {} });
}

// ===== Треды =====
function openThread(gid, cid, parentId) {
  activeThread = parentId;
  const g = groups[gid]; if (!g.threads) g.threads = {};
  if (!g.threads[parentId]) g.threads[parentId] = getThreadMsgs(gid, parentId);
  document.getElementById('thread-panel').classList.remove('hidden');
  renderThreadMsgs();
  document.getElementById('thread-input').focus();
  updateThreadLink(parentId);
}

function closeThreadPanel() {
  activeThread = null;
  document.getElementById('thread-panel').classList.add('hidden');
}

function sendThreadMsg() {
  const inp = document.getElementById('thread-input');
  const text = inp.value.trim();
  if (!text || !activeThread || !activeView || activeView.type !== 'group') return;
  const g = groups[activeView.target]; if (!g) return;
  const id = genId(), t = Date.now();
  const msg = { id, sender: 'me', name: me, text, time: t, threadId: activeThread };
  broadcast(activeView.target, { type: 'g-thread-msg', gid: activeView.target, channelId: activeView.channelId, threadId: activeThread, msgId: id, sender: me, text, time: t });
  if (!g.threads[activeThread]) g.threads[activeThread] = [];
  g.threads[activeThread].push(msg);
  saveThreadMsgs(activeView.target, activeThread, g.threads[activeThread]);
  renderMsg(msg, document.getElementById('thread-msgs'));
  scrollBottom('thread-msgs');
  inp.value = '';
  updateThreadLink(activeThread);
}

function onGroupThread(d) {
  const g = groups[d.gid]; if (!g) return;
  if (!g.threads) g.threads = {};
  if (!g.threads[d.threadId]) g.threads[d.threadId] = getThreadMsgs(d.gid, d.threadId);
  const msg = { id: d.msgId, sender: 'them', name: d.sender, text: d.text, time: d.time, threadId: d.threadId };
  g.threads[d.threadId].push(msg);
  saveThreadMsgs(d.gid, d.threadId, g.threads[d.threadId]);
  if (activeThread === d.threadId) { renderMsg(msg, document.getElementById('thread-msgs')); scrollBottom('thread-msgs'); }
  updateThreadLink(d.threadId);
}

function updateThreadLink(threadId) {
  if (!activeView || activeView.type !== 'group') return;
  const g = groups[activeView.target];
  if (!g?.threads?.[threadId]) return;
  const n = g.threads[threadId].length;
  const link = document.querySelector('[data-thread="' + threadId + '"]');
  if (link) link.textContent = '💬 ' + n + ' ответ' + (n === 1 ? '' : n < 5 ? 'а' : 'ов') + ' в ветке';
}

function renderThreadMsgs() {
  const c = document.getElementById('thread-msgs');
  c.innerHTML = '';
  if (!activeThread || !activeView || activeView.type !== 'group') return;
  const g = groups[activeView.target];
  (g?.threads?.[activeThread] || []).forEach(m => renderMsg(m, c));
  scrollBottom('thread-msgs');
}

// ===== Ответы =====
function setReply(msg) {
  replyTo = { sender: msg.sender === 'me' ? me : msg.name, text: msg.text };
  document.getElementById('reply-label').textContent = '↪ ' + replyTo.sender;
  document.getElementById('reply-text').textContent = replyTo.text;
  document.getElementById('reply-bar').classList.remove('hidden');
  document.getElementById('msg-input').focus();
}

function clearReply() {
  replyTo = null;
  document.getElementById('reply-bar').classList.add('hidden');
}

// ===== Файлы (любой размер + папки, стриминг через временные файлы) =====
async function sendFiles(fileList) {
  if (!activeView) return;
  const files = Array.from(fileList);
  if (!files.length) return;
  const hasWebkitDir = files.some(f => f.webkitRelativePath && f.webkitRelativePath.includes('/'));
  if (hasWebkitDir) { await sendFolder(files); return; }
  if (activeView.type === 'dm') {
    const c = friends[activeView.target]?.conn;
    if (!c || !c.open) { showToast('Не в сети', 'Друг не доступен', '⚠'); return; }
    for (const f of files) await sendFileDm(activeView.target, f, c);
  } else if (activeView.type === 'group') {
    const g = groups[activeView.target]; if (!g) return;
    const online = g.members.filter(m => m !== me && friends[m]?.conn?.open);
    if (!online.length) { showToast('Нет участников', 'Никого нет онлайн', '⚠'); return; }
    for (const f of files) {
      const fid = genId(), mid = genId(), t = Date.now();
      for (const m of online) await sendFileGroup(activeView.target, activeView.channelId, m, f, fid, mid, t);
      storeGMsg(activeView.target, activeView.channelId, { id: mid, sender: 'me', name: me, text: f.name, time: t, type: 'file', fileName: f.name, fileSize: f.size, fileMime: f.type, fileId: null, threadId: null });
    }
  }
}

// Отправка папки: отдельная мета folder-start, затем файлы с relPath, затем folder-end
async function sendFolder(files) {
  if (!activeView) return;
  const rootName = (files[0].webkitRelativePath || files[0].name).split('/')[0] || 'Папка';
  const t0 = Date.now();
  const folderMeta = { id: genId(), type: 'folder', name: rootName, count: files.length, time: t0 };

  const deliverFolderMeta = (conn, member) => {
    if (!conn?.open) return;
    if (activeView.type === 'dm') conn.send({ type: 'dm-folder-meta', id: folderMeta.id, name: rootName, count: files.length, time: t0 });
    else conn.send({ type: 'g-folder-meta', gid: activeView.target, cid: activeView.channelId, id: folderMeta.id, msgId: genId(), name: rootName, count: files.length, sender: me, time: t0 });
  };

  if (activeView.type === 'dm') {
    const c = friends[activeView.target]?.conn;
    if (!c || !c.open) { showToast('Не в сети', 'Друг не доступен', '⚠'); return; }
    deliverFolderMeta(c);
    showProg(folderMeta.id, rootName, 'Папка →');
    for (const f of files) {
      const rel = f.webkitRelativePath || f.name;
      await sendFileDm(activeView.target, f, c, { folderId: folderMeta.id, relPath: rel });
    }
    if (c.open) c.send({ type: 'dm-folder-end', id: folderMeta.id, name: rootName, time: t0 });
    hideProg(folderMeta.id);
    addDmMsg(activeView.target, { id: genId(), sender: 'me', name: me, text: rootName, time: t0, type: 'folder', fileName: rootName, fileSize: 0, fileId: 'sent_' + folderMeta.id, threadId: null }, true);
  } else if (activeView.type === 'group') {
    const g = groups[activeView.target]; if (!g) return;
    const online = g.members.filter(m => m !== me && friends[m]?.conn?.open);
    if (!online.length) { showToast('Нет участников', 'Никого нет онлайн', '⚠'); return; }
    const mid = genId();
    online.forEach(m => deliverFolderMeta(friends[m]?.conn, m));
    showProg(folderMeta.id, rootName, 'Папка → группа');
    for (const f of files) {
      const rel = f.webkitRelativePath || f.name;
      const fid = genId();
      for (const m of online) await sendFileGroup(activeView.target, activeView.channelId, m, f, fid, genId(), t0, { folderId: folderMeta.id, relPath: rel });
    }
    online.forEach(m => { const cn = friends[m]?.conn; if (cn?.open) try { cn.send({ type: 'g-folder-end', gid: activeView.target, cid: activeView.channelId, id: folderMeta.id, msgId: mid, name: rootName, sender: me, time: t0 }); } catch {} });
    hideProg(folderMeta.id);
    storeGMsg(activeView.target, activeView.channelId, { id: mid, sender: 'me', name: me, text: rootName, time: t0, type: 'folder', fileName: rootName, fileSize: 0, fileId: 'sent_' + folderMeta.id, threadId: null });
  }
}

async function sendFileDm(u, file, conn, opts) {
  opts = opts || {};
  const fid = 'f_' + genId();
  const total = Math.max(1, Math.ceil(file.size / CHUNK));
  conn.send({ type: 'dm-file-meta', id: fid, name: file.name, size: file.size, mime: file.type || 'application/octet-stream', chunks: total, folderId: opts.folderId || null, relPath: opts.relPath || file.name });
  showProg(fid, file.name, 'Отправка');
  for (let i = 0; i < total; i++) {
    if (!conn.open) { hideProg(fid); return; }
    const buf = await file.slice(i * CHUNK, Math.min(i * CHUNK + CHUNK, file.size)).arrayBuffer();
    conn.send({ type: 'dm-file-chunk', id: fid, index: i, data: buf });
    if (i % 20 === 0 || i === total - 1) updateProg(fid, (i + 1) / total);
    if (conn.dataChannel && conn.dataChannel.bufferedAmount > 6 * 1024 * 1024) {
      while (conn.dataChannel && conn.dataChannel.bufferedAmount > 3 * 1024 * 1024) await new Promise(r => setTimeout(r, 30));
    }
    if (i % 300 === 0) await new Promise(r => setTimeout(r, 0));
  }
  conn.send({ type: 'dm-file-end', id: fid, folderId: opts.folderId || null, relPath: opts.relPath || file.name });
  hideProg(fid);
  if (!opts.folderId) addDmMsg(u, { id: genId(), sender: 'me', name: me, text: file.name, time: Date.now(), type: 'file', fileName: file.name, fileSize: file.size, fileMime: file.type, fileId: null, threadId: null }, true);
}

async function sendFileGroup(gid, cid, member, file, fid, mid, t, opts) {
  opts = opts || {};
  const conn = friends[member]?.conn; if (!conn || !conn.open) return;
  const total = Math.max(1, Math.ceil(file.size / CHUNK));
  conn.send({ type: 'g-file-meta', gid, cid, id: fid, msgId: mid, name: file.name, size: file.size, mime: file.type || 'application/octet-stream', chunks: total, sender: me, time: t, folderId: opts.folderId || null, relPath: opts.relPath || file.name });
  showProg(fid + '_' + member, file.name, '→ ' + member);
  for (let i = 0; i < total; i++) {
    if (!conn.open) { hideProg(fid + '_' + member); return; }
    const buf = await file.slice(i * CHUNK, Math.min(i * CHUNK + CHUNK, file.size)).arrayBuffer();
    conn.send({ type: 'g-file-chunk', id: fid, index: i, data: buf });
    if (i % 20 === 0 || i === total - 1) updateProg(fid + '_' + member, (i + 1) / total);
    if (conn.dataChannel && conn.dataChannel.bufferedAmount > 6 * 1024 * 1024) {
      while (conn.dataChannel && conn.dataChannel.bufferedAmount > 3 * 1024 * 1024) await new Promise(r => setTimeout(r, 30));
    }
    if (i % 300 === 0) await new Promise(r => setTimeout(r, 0));
  }
  conn.send({ type: 'g-file-end', id: fid, gid, cid, msgId: mid, name: file.name, size: file.size, sender: me, time: t, folderId: opts.folderId || null, relPath: opts.relPath || file.name });
  hideProg(fid + '_' + member);
}

// ===== Приём: гибридный (маленькие в память, большие в temp-файл) =====
const SMALL_FILE = 64 * 1024 * 1024; // < 64MB — собираем в память

function ensureRecvStore(u) {
  if (!friends[u]) friends[u] = { conn: null, status: 'offline', files: {}, messages: getDmMsgs(u), unread: 0 };
  if (!friends[u].files) friends[u].files = {};
  if (!friends[u].folders) friends[u].folders = {};
  return friends[u].files;
}

function recvFileStart(scope, u, d) {
  const store = ensureRecvStore(u);
  const f = { name: d.name, size: d.size, mime: d.mime, chunks: d.chunks, count: 0, scope, gid: d.gid, cid: d.cid, msgId: d.msgId, sender: d.sender, time: d.time, folderId: d.folderId || null, relPath: d.relPath || d.name };
  if (d.size <= SMALL_FILE) { f.mode = 'mem'; f.parts = new Array(d.chunks); }
  else { f.mode = 'tmp'; startTmpRecv(f, d); }
  store[d.id] = f;
  if (!f.folderId) showProg(d.id, d.name, 'Приём');
}

async function startTmpRecv(f, d) {
  f.tmpId = 'r_' + d.id;
  try {
    if (window.electronAPI?.fileTmpStart) {
      const r = await window.electronAPI.fileTmpStart(f.tmpId, f.name, f.mime, f.size, !!f.folderId, f.relPath);
      if (!r?.success) { f.mode = 'mem'; f.parts = new Array(d.chunks); }
    } else { f.mode = 'mem'; f.parts = new Array(d.chunks); }
  } catch { f.mode = 'mem'; f.parts = new Array(d.chunks); }
}

async function recvFileChunk(scope, u, d) {
  const f = friends[u]?.files?.[d.id]; if (!f) return;
  if (d.index < 0 || d.index >= f.chunks || f.done) return;
  let ch = d.data;
  if (ch instanceof ArrayBuffer) ch = new Uint8Array(ch);
  else if (ch instanceof Uint8Array) {}
  else if (ch?.buffer) ch = new Uint8Array(ch.buffer);
  else ch = new Uint8Array(ch || []);
  if (f.mode === 'mem') { f.parts[d.index] = ch; }
  else {
    if (window.electronAPI?.fileTmpAppend) { try { await window.electronAPI.fileTmpAppend(f.tmpId, ch); } catch { f.parts = f.parts || new Array(f.chunks); f.mode = 'mem'; f.parts[d.index] = ch; } }
    else { f.mode = 'mem'; if (!f.parts) f.parts = new Array(f.chunks); f.parts[d.index] = ch; }
  }
  f.count++;
  if (!f.folderId && (f.count % 20 === 0 || f.count === f.chunks)) updateProg(d.id, f.count / f.chunks);
}

async function recvFileDone(scope, u, d) {
  const f = friends[u]?.files?.[d.id]; if (!f || f.done) return;
  f.done = true;
  if (!f.folderId) hideProg(d.id);
  let fid, blob = null, tmpPath = null;
  if (f.mode === 'mem') {
    blob = new Blob(f.parts, { type: f.mime });
    fid = 'recv_' + d.id;
    recvFiles[fid] = { blob, name: f.name, size: f.size };
  } else if (window.electronAPI?.fileTmpFinish) {
    const r = await window.electronAPI.fileTmpFinish(f.tmpId);
    if (r?.success) { tmpPath = r.path; fid = 'tmp_' + d.id; recvFiles[fid] = { tmpPath, name: f.name, size: f.size, mime: f.mime, folder: !!f.folderId, relPath: f.relPath }; }
    else { fid = null; }
  }
  // Файл из папки — не показываем отдельным сообщением, копим в recvFiles для скачивания папки
  if (f.folderId) {
    const fr = friends[u].folders;
    if (!fr[f.folderId]) fr[f.folderId] = { name: f.name, files: [], count: 0, expected: 0, time: f.time, sender: f.sender, scope: f.scope, gid: f.gid, cid: f.cid, msgId: f.msgId };
    fr[f.folderId].files.push({ fid, name: f.relPath || f.name, size: f.size });
  } else {
    const msg = { id: f.msgId || genId(), sender: 'them', name: f.sender || u, text: f.name, time: f.time || Date.now(), type: 'file', fileName: f.name, fileSize: f.size, fileMime: f.mime, fileId: fid, threadId: null };
    if (f.scope === 'dm') addDmMsg(u, msg, true);
    else if (f.scope === 'group' && f.gid) storeGMsg(f.gid, f.cid, msg);
    playCallSound('file', true);
  }
  delete friends[u].files[d.id];
}

function recvFolderMeta(scope, u, d) {
  ensureRecvStore(u);
  if (!friends[u].folders) friends[u].folders = {};
  friends[u].folders[d.id] = { name: d.name, files: [], count: 0, expected: d.count, time: d.time, sender: d.sender || u, scope, gid: d.gid, cid: d.cid, msgId: d.msgId };
}

async function recvFolderEnd(scope, u, d) {
  const fr = friends[u]?.folders?.[d.id]; if (!fr) return;
  const fid = 'folder_' + d.id;
  recvFiles[fid] = { isFolder: true, name: d.name, files: fr.files, time: d.time, sender: d.sender || u };
  if (scope === 'dm') addDmMsg(u, { id: fr.msgId || genId(), sender: 'them', name: d.sender || u, text: d.name, time: d.time, type: 'folder', fileName: d.name, fileSize: 0, fileId: fid, threadId: null }, true);
  else if (scope === 'group' && d.gid) storeGMsg(d.gid, d.cid, { id: d.msgId || genId(), sender: 'them', name: d.sender || u, text: d.name, time: d.time, type: 'folder', fileName: d.name, fileSize: 0, fileId: fid, threadId: null });
  delete friends[u].folders[d.id];
}

async function downloadFile(fid) {
  const f = recvFiles[fid];
  if (!f) { showToast('Недоступно', 'Файл был получен в прошлой сессии', '⚠'); return; }
  if (f.isFolder) { await downloadFolder(f); return; }
  if (f.tmpPath) {
    if (window.electronAPI?.fileSaveFinished) {
      const r = await window.electronAPI.fileSaveFinished(f.tmpPath, f.name, false, f.relPath || f.name);
      if (r?.success) showToast('Сохранено', r.path, '✅');
    } else { showToast('Недоступно', 'Сохранение временного файла недоступно', '⚠'); }
    return;
  }
  if (f.blob) await window.electronAPI.saveFile(f.name, await f.blob.arrayBuffer());
}

async function downloadFolder(f) {
  if (!window.electronAPI?.fileSaveFinished) { showToast('Недоступно', 'Сохранение папки недоступно', '⚠'); return; }
  for (const part of f.files) {
    const pf = recvFiles[part.fid];
    if (!pf) continue;
    if (pf.tmpPath) { await window.electronAPI.fileSaveFinished(pf.tmpPath, part.name, true, part.name); }
    else if (pf.blob) { await window.electronAPI.saveFile(part.name, await pf.blob.arrayBuffer()); }
  }
  showToast('Папка сохранена', f.name + ' — ' + f.files.length + ' файл(ов)', '✅');
}

async function previewFile(fid, name) {
  const f = recvFiles[fid];
  if (!f) { showToast('Недоступно', 'Файл недоступен', '⚠'); return; }
  if (!f.blob && f.tmpPath) { showToast('Недоступно', 'Просмотр больших файлов из временной памяти не поддерживается', '⚠'); return; }
  try {
    const text = await f.blob.text();
    if (text.length > 500000) { showToast('Слишком большой', 'Файл больше 500KB для просмотра', '⚠'); return; }
    document.getElementById('file-viewer-name').textContent = name;
    document.getElementById('file-viewer-code').textContent = text;
    document.getElementById('file-scan-result').classList.add('hidden');
    document.getElementById('file-viewer-modal').classList.remove('hidden');
  } catch (e) { showToast('Ошибка', 'Не удалось прочитать файл', '⚠'); }
}

async function scanFile(fid, name) {
  const f = recvFiles[fid];
  if (!f) { showToast('Недоступно', 'Файл недоступен', '⚠'); return; }
  const result = document.getElementById('file-scan-result');
  if (document.getElementById('file-viewer-modal').classList.contains('hidden')) {
    document.getElementById('file-viewer-name').textContent = name;
    document.getElementById('file-viewer-code').textContent = '';
    document.getElementById('file-viewer-modal').classList.remove('hidden');
  }
  result.className = 'file-scan-result scanning';
  result.textContent = '🛡 Проверка через VirusTotal…';
  result.classList.remove('hidden');
  if (!f.blob && f.tmpPath) { result.className = 'file-scan-result scanning'; result.textContent = 'ℹ Скан недоступен для больших файлов во временной памяти. Скачайте файл и проверьте отдельно.'; return; }
  try {
    const buf = await f.blob.arrayBuffer();
    const hashBuf = await crypto.subtle.digest('SHA-256', buf);
    const hash = Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
    const resp = await fetch('https://www.virustotal.com/api/v3/files/' + hash, { method: 'GET', headers: { 'x-apikey': '' } });
    if (resp.ok) {
      const data = await resp.json();
      const stats = data.data?.attributes?.last_analysis_stats;
      if (stats) {
        const malicious = stats.malicious || 0;
        const suspicious = stats.suspicious || 0;
        if (malicious > 0 || suspicious > 0) { result.className = 'file-scan-result dirty'; result.textContent = '⚠ Обнаружена угроза! ' + malicious + ' антивирусов определили файл как вредоносный.'; }
        else { result.className = 'file-scan-result clean'; result.textContent = '✅ Файл чист. Проверено ' + (stats.harmless || 0) + ' антивирусами через VirusTotal.'; }
      } else { result.className = 'file-scan-result clean'; result.textContent = 'ℹ Файл ещё не проверялся VirusTotal. SHA-256: ' + hash.slice(0, 16) + '…'; }
    } else {
      result.className = 'file-scan-result clean';
      result.textContent = 'ℹ Файл не найден в базе VirusTotal (вероятно, чистый — новый файл). SHA-256: ' + hash.slice(0, 16) + '…';
    }
  } catch (e) {
    result.className = 'file-scan-result scanning';
    result.textContent = 'ℹ Онлайн-проверка недоступна. Базовая проверка: размер ' + fmtBytes(f.size) + ', тип ' + (f.blob.type || 'неизвестно') + '. Для полной проверки нужен API-ключ VirusTotal.';
  }
}

function showProg(id, name, label) {
  const c = document.getElementById('file-progress-container');
  const d = document.createElement('div'); d.className = 'file-prog'; d.id = 'prog_' + id;
  d.innerHTML = '<div class="file-prog-name">' + esc(label) + ': ' + esc(name) + '</div><div class="file-prog-bar"><div class="file-prog-fill" id="fill_' + id + '"></div></div><div class="file-prog-text" id="txt_' + id + '">0%</div>';
  c.appendChild(d); progEls[id] = d;
}
function updateProg(id, frac) {
  const pct = Math.round(frac * 100);
  const f = document.getElementById('fill_' + id), t = document.getElementById('txt_' + id);
  if (f) f.style.width = pct + '%'; if (t) t.textContent = pct + '%';
}
function hideProg(id) { const e = progEls[id]; if (e) setTimeout(() => { if (e.parentNode) e.remove(); delete progEls[id]; }, 1500); }

// ===== Звонки =====
async function getMedia(video) {
  const c = { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } };
  if (settings.audioInput !== 'default') c.audio.deviceId = { ideal: settings.audioInput };
  if (video) { c.video = { width: { ideal: 1280 }, height: { ideal: 720 } }; if (settings.videoInput !== 'default') c.video.deviceId = { ideal: settings.videoInput }; }
  try { return await setupAudio(await navigator.mediaDevices.getUserMedia(c)); }
  catch (e) {
    if (e.name === 'OverconstrainedError' || e.name === 'NotFoundError')
      return await setupAudio(await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: video ? { width: { ideal: 1280 } } : false }));
    throw e;
  }
}

function setupAudio(stream) {
  try {
    if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
    const src = actx.createMediaStreamSource(stream);

    // Цепь: src → highpass(80Гц) → noiseGate → micGain → compressor → analyser + dest
    noiseGateFilter = actx.createBiquadFilter();
    noiseGateFilter.type = 'highpass';
    noiseGateFilter.frequency.value = 85; // убираем низкочастотный гул

    noiseGateNode = actx.createGain();
    noiseGateNode.gain.value = 1;

    micGain = actx.createGain();
    micGain.gain.value = settings.micGain / 100;

    noiseCompressor = actx.createDynamicsCompressor();
    noiseCompressor.threshold.value = -35;
    noiseCompressor.knee.value = 10;
    noiseCompressor.ratio.value = 4;
    noiseCompressor.attack.value = 0.003;
    noiseCompressor.release.value = 0.15;

    micAnalyser = actx.createAnalyser();
    micAnalyser.fftSize = 256;

    const dest = actx.createMediaStreamDestination();

    src.connect(noiseGateFilter);
    noiseGateFilter.connect(noiseGateNode);
    noiseGateNode.connect(micGain);
    micGain.connect(noiseCompressor);
    noiseCompressor.connect(micAnalyser);
    noiseCompressor.connect(dest);

    startMicMeter();
    const pt = dest.stream.getAudioTracks()[0], ot = stream.getAudioTracks()[0];
    if (ot && pt) { stream.removeTrack(ot); stream.addTrack(pt); }
  } catch (e) { console.error('Audio setup error:', e); }
  return stream;
}

// Шумоподавление: контролируем gate по уровню сигнала
function updateNoiseGate(level) {
  if (!noiseGateNode || !noiseGateEnabled) return;
  const now = actx.currentTime;
  if (level < noiseGateThresh) {
    // Закрываем gate — плавно убираем звук
    noiseGateNode.gain.setTargetAtTime(0, now, 0.04);
  } else {
    // Открываем gate — плавно восстанавливаем
    noiseGateNode.gain.setTargetAtTime(1, now, 0.01);
  }
}

function startMicMeter() {
  if (micMeterId) clearInterval(micMeterId);
  micMeterId = setInterval(() => {
    if (!micAnalyser) return;
    const data = new Uint8Array(micAnalyser.frequencyBinCount);
    micAnalyser.getByteFrequencyData(data);
    let s = 0; for (let i = 0; i < data.length; i++) s += data[i];
    const lvl = Math.min(100, Math.round((s / data.length / 128) * 100));
    const fill = document.getElementById('mic-bar-fill'); if (fill) fill.style.width = lvl + '%';
    const tf = document.getElementById('mic-test-fill'); if (tf && micTesting) tf.style.width = lvl + '%';
    updateNoiseGate(lvl);
  }, 40);
}

function stopMicMeter() { if (micMeterId) { clearInterval(micMeterId); micMeterId = null; } const f = document.getElementById('mic-bar-fill'); if (f) f.style.width = '0%'; }

async function startCall(video) {
  if (!activeView || activeView.type !== 'dm') return;
  const u = activeView.target;
  if (!friends[u]?.conn?.open) { showToast('Не в сети', 'Друг не доступен', '⚠'); return; }
  if (call) { if (call.type === 'voice') leaveVoice(); else endCall(); }
  try {
    localStream = await getMedia(video);
    micOn = true; camOn = video;
    call = { type: 'dm', target: u, participants: {}, connections: {} };
    call.participants[pid(u)] = { username: u, stream: null, video };
    const c = peer.call(pid(u), localStream, { metadata: { callType: 'dm', video, from: me } });
    call.connections[pid(u)] = c;
    callHandlers(c, u, video);
    lastHeartbeat = Date.now();
    showCallOverlay(u);
    playCallSound('connecting', true);
    // Watchdog: если собеседник не ответил за 45с — завершаем
    clearCallWatchdogs();
    callWatchdogId = setTimeout(() => {
      if (call && call.type === 'dm' && call.target === u) {
        const anyStream = Object.values(call.participants).some(p => p.stream);
        if (!anyStream) { showToast('Нет ответа', 'Собеседник не ответил за 45с', '⚠'); endCall(); }
      }
    }, 45000);
  } catch (e) { console.error(e); showToast('Ошибка', 'Нет доступа к микрофону/камере', '⚠'); if (localStream) { localStream.getTracks().forEach(t => t.stop()); localStream = null; } call = null; }
}

// Звонок из текстового канала группы — «звонит» всем онлайн-участникам
async function startGroupCall(video) {
  if (!activeView || activeView.type !== 'group') return;
  const gid = activeView.target;
  const g = groups[gid]; if (!g) return;
  if (call) { if (call.type === 'voice') leaveVoice(); else endCall(); }
  const online = g.members.filter(m => m !== me && friends[m]?.conn?.open);
  if (!online.length) { showToast('Нет участников', 'Никого нет онлайн', '⚠'); return; }
  try {
    localStream = await getMedia(video);
    micOn = true; camOn = video;
    call = { type: 'groupcall', groupId: gid, channelId: activeView.channelId, participants: {}, connections: {} };
    call.participants[pid(me)] = { username: me, stream: null, video };
    showCallOverlay(g.name + ' — звонок');
    playCallSound('connecting', true);
    lastHeartbeat = Date.now();
    callStart = Date.now(); callTimerId = setInterval(updateCallTimer, 1000);
    startSpeakingMonitor();
    startCallHeartbeat();
    // Отправляем приглашение всем онлайн-участникам
    online.forEach(m => {
      const conn = friends[m]?.conn; if (!conn?.open) return;
      try { conn.send({ type: 'group-call-invite', from: me, gid, video, name: g.name }); } catch {}
      const c = peer.call(pid(m), localStream, { metadata: { callType: 'groupcall', gid, video, from: me } });
      call.connections[pid(m)] = c;
      call.participants[pid(m)] = { username: m, stream: null, video, muted: false };
      callHandlers(c, m, video);
    });
    renderCallGrid();
    broadcastCallMute();
  } catch (e) { console.error(e); showToast('Ошибка', 'Нет доступа к микрофону/камере', '⚠'); if (localStream) { localStream.getTracks().forEach(t => t.stop()); localStream = null; } call = null; }
}

function onIncomingCall(c) {
  const ct = c.metadata?.callType || 'dm';
  const from = c.metadata?.from || uname(c.peer);
  const video = c.metadata?.video || false;
  if (ct === 'voice') {
    if (call && call.type === 'voice' && call.groupId === c.metadata?.gid && call.channelId === c.metadata?.cid) {
      c.answer(localStream);
      call.connections[c.peer] = c;
      if (!call.participants[c.peer]) call.participants[c.peer] = { username: from, stream: null, video, muted: false };
      callHandlers(c, from, video);
      renderCallGrid();
    } else c.close();
    return;
  }
  if (ct === 'groupcall') {
    // Если уже в этом групповом звонке — отвечаем
    if (call && call.type === 'groupcall' && call.groupId === c.metadata?.gid) {
      c.answer(localStream);
      call.connections[c.peer] = c;
      if (!call.participants[c.peer]) call.participants[c.peer] = { username: from, stream: null, video, muted: false };
      callHandlers(c, from, video);
      renderCallGrid();
    } else c.close();
    return;
  }
  if (pendingCall) try { pendingCall.close(); } catch {}
  pendingCall = c;
  document.getElementById('incoming-call-from').textContent = from + (video ? ' (видео)' : '');
  document.getElementById('incoming-call-modal').classList.remove('hidden');
  startIncomingRing();
}

let incomingRingId = null;
function startIncomingRing() {
  stopIncomingRing();
  let n = 0;
  const ring = () => { playCallSound('incoming', true); n++; };
  ring();
  incomingRingId = setInterval(ring, 2200);
}
function stopIncomingRing() { if (incomingRingId) { clearInterval(incomingRingId); incomingRingId = null; } }

async function acceptCall() {
  if (!pendingCall) return;
  document.getElementById('incoming-call-modal').classList.add('hidden');
  const c = pendingCall;
  if (call) endCall();
  const video = c.metadata?.video || false;
  const from = c.metadata?.from || uname(c.peer);
  const fl = getFriendList(); if (!fl.includes(from)) { fl.push(from); saveFriendList(fl); }
  if (!friends[from]) friends[from] = { conn: null, status: 'online', files: {}, messages: getDmMsgs(from), unread: 0 };
  try { localStream = await getMedia(video); micOn = true; camOn = video; c.answer(localStream); }
  catch (e) { console.error(e); c.answer(); camOn = false; }
  call = { type: 'dm', target: from, participants: {}, connections: {} };
  call.participants[c.peer] = { username: from, stream: null, video };
  call.connections[c.peer] = c;
  callHandlers(c, from, video);
  showCallOverlay(from);
  stopIncomingRing();
  playCallSound('connect', true);
  pendingCall = null;
}

// ===== Приглашение в групповой звонок из текстового канала =====
let pendingGroupCall = null;

function onGroupCallInvite(d, u) {
  if (call) return; // уже в звонке
  const g = groups[d.gid]; if (!g) return;
  pendingGroupCall = { from: u, gid: d.gid, video: d.video, name: d.name || g.name };
  document.getElementById('incoming-call-from').textContent = u + ' звонит в группе «' + (d.name || g.name) + '»' + (d.video ? ' (видео)' : '');
  document.getElementById('incoming-call-modal').classList.remove('hidden');
  startIncomingRing();
}

async function acceptGroupCall() {
  if (!pendingGroupCall) return;
  document.getElementById('incoming-call-modal').classList.add('hidden');
  const { gid, video, from } = pendingGroupCall;
  if (call) endCall();
  const g = groups[gid]; if (!g) { pendingGroupCall = null; return; }
  try { localStream = await getMedia(video); micOn = true; camOn = video; }
  catch (e) { console.error(e); localStream = await getMedia(false); micOn = true; camOn = false; }
  call = { type: 'groupcall', groupId: gid, channelId: null, participants: {}, connections: {} };
  call.participants[pid(me)] = { username: me, stream: null, video };
  showCallOverlay(g.name + ' — звонок');
  stopIncomingRing();
  playCallSound('connect', true);
  lastHeartbeat = Date.now();
  callStart = Date.now(); callTimerId = setInterval(updateCallTimer, 1000);
  startSpeakingMonitor(); startCallHeartbeat();
  // Звоним всем онлайн-участникам (включая инициатора)
  g.members.filter(m => m !== me && friends[m]?.conn?.open).forEach(m => {
    const c = peer.call(pid(m), localStream, { metadata: { callType: 'groupcall', gid, video, from: me } });
    call.connections[pid(m)] = c;
    call.participants[pid(m)] = { username: m, stream: null, video, muted: false };
    callHandlers(c, m, video);
  });
  renderCallGrid();
  broadcastCallMute();
  pendingGroupCall = null;
}

function rejectCall() { if (pendingCall) { try { pendingCall.close(); } catch {} pendingCall = null; } stopIncomingRing(); document.getElementById('incoming-call-modal').classList.add('hidden'); }

function callHandlers(c, u, video) {
  let connectedSound = false;
  c.on('stream', rs => {
    if (call?.participants[c.peer]) {
      call.participants[c.peer].stream = rs; call.participants[c.peer].video = video;
      setupRemoteAnalyser(c.peer, rs);
      renderCallGrid(); applyVol();
      broadcastCallMute();
      lastHeartbeat = Date.now();
      if (!connectedSound) { connectedSound = true; stopIncomingRing(); playCallSound('connect', true); }
    }
  });
  c.on('close', () => {
    if (call?.connections[c.peer]) {
      delete call.connections[c.peer]; delete call.participants[c.peer];
      if (remoteAnalysers[c.peer]) { try { remoteAnalysers[c.peer].src.disconnect(); } catch {} delete remoteAnalysers[c.peer]; }
      if (!Object.keys(call.participants).length && call.type === 'dm') endCall(); else renderCallGrid();
    }
  });
  c.on('error', e => console.error('Call conn error:', e));
  if (!callStart) { callStart = Date.now(); callTimerId = setInterval(updateCallTimer, 1000); startCallHeartbeat(); }
  monitorIce(c, u);
}

// ===== Стабильность звонка =====
function monitorIce(c, u) {
  let settled = false;
  const pc = c.peerConnection;
  if (pc) {
    const onIce = () => {
      const st = pc.iceConnectionState;
      if (st === 'connected' || st === 'completed') { lastHeartbeat = Date.now(); settled = true; }
      else if (st === 'failed') {
        console.warn('ICE failed для', u, '— попытка рестарта ICE');
        try { pc.restartIce && pc.restartIce(); } catch {}
      } else if (st === 'disconnected' && settled) {
        // ICE отвалился — даём время, heartbeat добьёт если не восстановится
      } else if (st === 'closed') { /* обработает on('close') */ }
    };
    pc.addEventListener('iceconnectionstatechange', onIce);
  }
}

function startCallHeartbeat() {
  if (callHeartbeatId) clearInterval(callHeartbeatId);
  callHeartbeatId = setInterval(() => {
    if (!call) { clearCallWatchdogs(); return; }
    const now = Date.now();
    // Отправляем ping по дата-каналу к каждому участнику
    const targets = [];
    if (call.type === 'dm' && call.target) targets.push(call.target);
    else if (call.type === 'voice' || call.type === 'groupcall') for (const p in call.participants) { const un = call.participants[p].username; if (un && un !== me) targets.push(un); }
    targets.forEach(t => { const cn = friends[t]?.conn; if (cn?.open) try { cn.send({ type: 'call-ping', from: me }); } catch {} });
    // DM: если данных от собеседника нет давно и потоков нет — завершаем
    if (call.type === 'dm' && call.target) {
      const anyStream = Object.values(call.participants).some(p => p.stream);
      if (!anyStream && (now - lastHeartbeat) > 45000 && callStart && (now - callStart) > 45000) {
        console.warn('DM-звонок завис — нет ответа/потока 45с, завершаю');
        showToast('Звонок завершён', 'Собеседник не ответил', '⚠');
        endCall();
      }
    }
    // Голосовой/DM: удаляем участников без потока и без пинга > 90с (зависшие ноги)
    for (const p in call.participants) {
      const pp = call.participants[p];
      if (p === pid(me)) continue;
      const hasStream = !!pp.stream;
      const cn = call.connections[p];
      const pcOk = cn?.peerConnection?.iceConnectionState;
      const dead = !hasStream && (!cn || pcOk === 'failed' || pcOk === 'closed');
      if (dead && call.type === 'voice') {
        try { if (cn) cn.close(); } catch {}
        delete call.connections[p]; delete call.participants[p];
        renderCallGrid();
      }
    }
  }, 3000);
}

function clearCallWatchdogs() {
  if (callWatchdogId) { clearTimeout(callWatchdogId); callWatchdogId = null; }
  if (callHeartbeatId) { clearInterval(callHeartbeatId); callHeartbeatId = null; }
}

function onCallPong(d, u) { lastHeartbeat = Date.now(); }

// ===== Толчок (nudge) =====
function nudgeUser(u, message) {
  if (!u || u === me) return;
  const conn = friends[u]?.conn;
  if (!conn || !conn.open) { showToast('Не в сети', u + ' недоступен(а)', '⚠'); return; }
  try {
    conn.send({ type: 'nudge', from: me, msg: message || '', time: Date.now(), inCall: !!call });
    showToast('Толчок отправлен', u + ' получит уведомление' + (message ? ': «' + message + '»' : ''), '👆');
    playCallSound('nudge', true);
  } catch (e) { console.error('nudge send error', e); }
}

function onNudge(d, u) {
  const msg = d.msg || '';
  // Толчок звучит ВСЕГДА — даже если уведомления/звуки выключены
  playCallSound('nudge', true);
  // Тряска окна
  if (window.electronAPI?.flashFrame) window.electronAPI.flashFrame(true);
  document.body.classList.remove('nudge-shake'); void document.body.offsetWidth; document.body.classList.add('nudge-shake');
  setTimeout(() => document.body.classList.remove('nudge-shake'), 700);
  // Тост + системное уведомление (всегда)
  const title = '👆 ' + u + ' вас толкнул';
  showToast(title, msg || 'Толчок!', '👆');
  if (window.electronAPI?.showNotification) window.electronAPI.showNotification(title, msg || 'Вас толкнули');
  // Если в звонке — покажем вспышку по центру
  if (call) showNudgeFlash(u, msg);
}

function showNudgeFlash(u, msg) {
  let el = document.getElementById('nudge-flash');
  if (!el) {
    el = document.createElement('div'); el.id = 'nudge-flash'; el.className = 'nudge-flash';
    document.body.appendChild(el);
  }
  el.innerHTML = '<div class="nudge-flash-ic">👆</div><div class="nudge-flash-from">' + esc(u) + ' толкнул(а) вас</div>' + (msg ? '<div class="nudge-flash-msg">' + esc(msg) + '</div>' : '');
  el.classList.remove('hidden');
  el.classList.remove('show'); void el.offsetWidth; el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.classList.add('hidden'), 400); }, 3000);
}

function showCallOverlay(name) {
  document.getElementById('call-title').textContent = name;
  document.getElementById('call-overlay').classList.remove('hidden');
  document.getElementById('call-timer').textContent = '00:00';
  document.getElementById('mute-btn').classList.remove('muted'); document.getElementById('mute-btn').innerHTML = icon('mic', 22);
  document.getElementById('deafen-btn').classList.remove('deafened'); document.getElementById('deafen-btn').innerHTML = icon('deafen', 22);
  document.getElementById('cam-btn').classList.remove('muted', 'active'); document.getElementById('cam-btn').innerHTML = icon('camera', 22);
  document.getElementById('screen-btn').classList.remove('active'); document.getElementById('screen-btn').innerHTML = icon('screen', 22);
  document.getElementById('hangup-btn').innerHTML = icon('hangup', 22);
  renderCallGrid();
  startSpeakingMonitor();
  broadcastCallMute();
}

function updateCallTimer() {
  if (!callStart) return;
  const e = Math.floor((Date.now() - callStart) / 1000);
  const h = Math.floor(e / 3600), m = Math.floor((e % 3600) / 60).toString().padStart(2, '0'), s = (e % 60).toString().padStart(2, '0');
  document.getElementById('call-timer').textContent = h > 0 ? h + ':' + m + ':' + s : m + ':' + s;
}

function endCall() {
  const hadCall = !!call;
  if (call) {
    if (call.type === 'dm') { const c = friends[call.target]?.conn; if (c?.open) try { c.send({ type: 'call-end' }); } catch {} }
    else if (call.type === 'groupcall') {
      const g = groups[call.groupId];
      if (g) g.members.forEach(m => { if (m !== me && friends[m]?.conn?.open) try { friends[m].conn.send({ type: 'group-call-end', from: me, gid: call.groupId }); } catch {} });
    }
    for (const p in call.connections) try { call.connections[p].close(); } catch {}
  }
  if (localStream) { localStream.getTracks().forEach(t => t.stop()); localStream = null; }
  if (screenStream) { screenStream.getTracks().forEach(t => t.stop()); screenStream = null; }
  if (callTimerId) { clearInterval(callTimerId); callTimerId = null; }
  callStart = null; sharing = false; call = null;
  stopIncomingRing();
  stopMicMeter();
  stopSpeakingMonitor();
  if (hadCall) playCallSound('disconnect', true);
  if (micGain) try { micGain.disconnect(); } catch {} micGain = null;
  if (noiseGateNode) try { noiseGateNode.disconnect(); } catch {} noiseGateNode = null;
  if (noiseGateFilter) try { noiseGateFilter.disconnect(); } catch {} noiseGateFilter = null;
  if (noiseCompressor) try { noiseCompressor.disconnect(); } catch {} noiseCompressor = null;
  if (micAnalyser) try { micAnalyser.disconnect(); } catch {} micAnalyser = null;
  for (const p in remoteAudioNodes) { try { remoteAudioNodes[p].source.disconnect(); remoteAudioNodes[p].gain.disconnect(); } catch {} }
  remoteAudioNodes = {};
  for (const p in remoteAnalysers) { try { remoteAnalysers[p].src.disconnect(); } catch {} }
  remoteAnalysers = {};
  callTiles = {};
  clearCallWatchdogs();
  document.getElementById('call-overlay').classList.add('hidden');
  document.getElementById('call-mini').classList.add('hidden');
  document.getElementById('call-grid').innerHTML = '';
  document.getElementById('voice-panel').classList.add('hidden');
}

function toggleMute() {
  if (!localStream) return;
  micOn = !micOn;
  localStream.getAudioTracks().forEach(t => t.enabled = micOn);
  const mb = document.getElementById('mute-btn'); mb.classList.toggle('muted', !micOn); mb.innerHTML = icon(micOn ? 'mic' : 'micOff', 22);
  const v = document.getElementById('voice-mute-btn'); if (v) { v.classList.toggle('muted', !micOn); v.innerHTML = icon(micOn ? 'mic' : 'micOff', 15); }
  updateMiniCallIcons();
  setTileMuted(pid(me), !micOn);
  setTileSpeaking(pid(me), false);
  broadcastCallMute();
  if (call?.type === 'voice') renderChannels();
}

function toggleDeafen() {
  deafened = !deafened;
  const db = document.getElementById('deafen-btn'); db.classList.toggle('deafened', deafened); db.innerHTML = icon(deafened ? 'volumeMute' : 'deafen', 22);
  applyVol();
  for (const p in remoteAudioNodes) applyUserVolume(p);
  renderCallGrid();
}

function toggleCam() {
  if (!localStream) return;
  const tr = localStream.getVideoTracks();
  if (!tr.length) {
    navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 } } }).then(s => {
      const vt = s.getVideoTracks()[0]; localStream.addTrack(vt); camOn = true;
      replaceVideo(vt); updateCamBtn(); renderCallGrid();
    }).catch(e => console.error(e));
    return;
  }
  camOn = !camOn; tr.forEach(t => t.enabled = camOn); updateCamBtn(); renderCallGrid();
}

function updateCamBtn() {
  const cb = document.getElementById('cam-btn'); cb.classList.toggle('muted', !camOn); cb.innerHTML = icon(camOn ? 'camera' : 'cameraOff', 22);
  const v = document.getElementById('voice-cam-btn'); if (v) { v.classList.toggle('muted', !camOn); v.innerHTML = icon(camOn ? 'camera' : 'cameraOff', 15); }
}

async function toggleScreen() {
  if (!call) return;
  if (sharing) {
    if (screenStream) { screenStream.getTracks().forEach(t => t.stop()); screenStream = null; }
    replaceVideo(camOn && localStream.getVideoTracks().length ? localStream.getVideoTracks()[0] : null);
    sharing = false;
    document.getElementById('screen-btn').classList.remove('active');
    const v = document.getElementById('voice-screen-btn'); if (v) v.classList.remove('active');
    renderCallGrid();
  } else {
    try {
      const resMap = { '480p': { width: 854, height: 480 }, '720p': { width: 1280, height: 720 }, '1080p': { width: 1920, height: 1080 }, '1440p': { width: 2560, height: 1440 }, 'native': {} };
      const res = resMap[settings.screenRes] || resMap['720p'];
      const fps = parseInt(settings.screenFps) || 60;
      const videoConstraints = Object.keys(res).length ? { ...res, frameRate: { ideal: fps }, cursor: 'always' } : { frameRate: { ideal: fps }, cursor: 'always' };
      screenStream = await navigator.mediaDevices.getDisplayMedia({ video: videoConstraints, audio: true });
      replaceVideo(screenStream.getVideoTracks()[0]);
      sharing = true;
      document.getElementById('screen-btn').classList.add('active');
      const v = document.getElementById('voice-screen-btn'); if (v) v.classList.add('active');
      screenStream.getVideoTracks()[0].onended = () => { if (sharing) toggleScreen(); };
      renderCallGrid();
      playCallSound('screen', true);
    } catch (e) { console.error(e); sharing = false; }
  }
}

function replaceVideo(track) {
  if (!call) return;
  for (const p in call.connections) {
    const pc = call.connections[p].peerConnection;
    if (pc) { const s = pc.getSenders().find(x => x.track && x.track.kind === 'video'); if (s) try { s.replaceTrack(track); } catch {} }
  }
}

function applyVol() {
  const vol = deafened ? 0 : settings.outputVolume / 100;
  document.querySelectorAll('video, audio').forEach(v => { if (!v.muted) v.volume = vol; if (v.setSinkId && settings.audioOutput !== 'default') v.setSinkId(settings.audioOutput).catch(() => {}); });
  for (const p in remoteAudioNodes) applyUserVolume(p);
}

let callTiles = {}; // peerId -> tile element

function renderCallGrid() {
  const c = document.getElementById('call-grid');
  if (!call) { c.innerHTML = ''; callTiles = {}; return; }
  const present = {};
  const selfVid = sharing && screenStream ? screenStream : (camOn ? localStream : null);
  present[pid(me)] = true;
  ensureCallTile(c, pid(me), me, selfVid, micOn, camOn || sharing);
  for (const p in call.participants) {
    const pp = call.participants[p];
    const st = pp.stream;
    const hv = !!(st && st.getVideoTracks().some(t => t.enabled));
    present[p] = true;
    ensureCallTile(c, p, pp.username, hv ? st : null, !pp.muted, hv);
  }
  for (const p in callTiles) { if (!present[p]) { callTiles[p].remove(); delete callTiles[p]; if (remoteAnalysers[p]) { try { remoteAnalysers[p].src.disconnect(); } catch {} delete remoteAnalysers[p]; } } }
  updateSpeakingStates();
}

function ensureCallTile(c, p, u, stream, mic, vid) {
  const isMe = p === pid(me);
  const avImg = isMe ? myAvatar : (friends[u]?.profile?.avatar || null);
  const dispName = isMe ? (profile.displayName || u) : (friends[u]?.displayName || u);
  let d = callTiles[p];
  const wantClass = 'call-tile ' + (vid ? 'video' : 'audio') + (mic ? '' : ' muted');
  const currentMode = d ? (d.querySelector('video') ? 'video' : 'audio') : null;
  const wantMode = vid ? 'video' : 'audio';

  // Пересоздать плитку если новой или сменился режим (видео↔аудио)
  if (!d || currentMode !== wantMode) {
    if (d) d.remove();
    d = document.createElement('div');
    d.dataset.peer = p;
    d.className = wantClass;
    callTiles[p] = d;
    c.appendChild(d);

    if (vid && stream) {
      const a = document.createElement('div');
      a.className = 'call-tile-av';
      applyAvatar(a, avImg, u);
      d.appendChild(a);
      const v = document.createElement('video');
      v.autoplay = true; v.playsInline = true; v.muted = isMe; v.controls = false;
      v.srcObject = stream;
      v.onloadedmetadata = () => { try { v.play(); } catch {} };
      try { v.play().catch(() => {}); } catch {}
      if (!v.muted) v.volume = deafened ? 0 : settings.outputVolume / 100;
      d.appendChild(v);
    } else {
      const a = document.createElement('div');
      a.className = 'call-tile-av';
      applyAvatar(a, avImg, u);
      d.appendChild(a);
      if (stream && !isMe) {
        const au = document.createElement('audio');
        au.autoplay = true; au.controls = false;
        au.srcObject = stream;
        try { au.play().catch(() => {}); } catch {}
        au.volume = deafened ? 0 : settings.outputVolume / 100;
        d.appendChild(au);
        setupRemoteVolume(p, stream);
      }
    }
    const info = buildCallTileInfo(p, u, dispName, isMe, mic);
    d.appendChild(info);
    // ПКМ по всей плитке
    d.oncontextmenu = (e) => {
      e.preventDefault(); e.stopPropagation();
      if (isMe) showSelfCallMenu(e); else showUserContextMenu(p, u, e);
    };
    // Клик по плитке (не по инфо-бару) тоже открывает меню
    d.onclick = (e) => {
      if (e.target === d || e.target.classList.contains('call-tile-av') || e.target.tagName === 'VIDEO') {
        e.stopPropagation();
        if (isMe) showSelfCallMenu(e); else showUserContextMenu(p, u, e);
      }
    };
  } else {
    // Тот же режим — обновить на месте
    d.className = wantClass;
    if (vid && stream) {
      const v = d.querySelector('video');
      if (v && v.srcObject !== stream) { v.srcObject = stream; try { v.play().catch(() => {}); } catch {} }
      if (v && !v.muted) v.volume = deafened ? 0 : settings.outputVolume / 100;
    } else {
      const a = d.querySelector('.call-tile-av');
      if (a) applyAvatar(a, avImg, u);
      if (stream && !isMe) {
        const au = d.querySelector('audio');
        if (au) {
          if (au.srcObject !== stream) { au.srcObject = stream; try { au.play().catch(() => {}); } catch {} setupRemoteVolume(p, stream); }
          au.volume = deafened ? 0 : settings.outputVolume / 100;
        }
      }
    }
    const info = d.querySelector('.call-tile-info');
    if (info) {
      const nameEl = info.querySelector('.call-tile-name');
      if (nameEl) nameEl.textContent = dispName + (isMe ? ' (вы)' : '');
      let flag = info.querySelector('.call-tile-flag');
      if (userMuted[p] && !flag) { const f = document.createElement('span'); f.className = 'call-tile-flag'; f.title = 'Вы заглушили этого пользователя'; f.textContent = '🔇'; info.appendChild(f); }
      else if (!userMuted[p] && flag) flag.remove();
    }
  }
}

function buildCallTileInfo(p, u, dispName, isMe, mic) {
  const info = document.createElement('div'); info.className = 'call-tile-info';
  const name = document.createElement('span'); name.className = 'call-tile-name'; name.textContent = dispName + (isMe ? ' (вы)' : '');
  const micIcon = document.createElement('span'); micIcon.className = 'call-tile-mic'; micIcon.innerHTML = icon(mic ? 'mic' : 'micOff', 14);
  info.appendChild(name); info.appendChild(micIcon);
  if (userMuted[p]) { const lm = document.createElement('span'); lm.className = 'call-tile-flag'; lm.title = 'Вы заглушили этого пользователя'; lm.textContent = '🔇'; info.appendChild(lm); }
  if (isMe) {
    info.style.cursor = 'pointer';
    info.title = 'Нажмите — настройки звука';
    info.onclick = (e) => { e.stopPropagation(); showSelfCallMenu(e); };
  } else {
    info.style.cursor = 'pointer';
    info.onclick = (e) => { e.stopPropagation(); showUserContextMenu(p, u, e); };
  }
  return info;
}

function showSelfCallMenu(e) {
  let m = document.getElementById('self-call-menu');
  if (!m) {
    m = document.createElement('div'); m.id = 'self-call-menu'; m.className = 'context-menu hidden'; document.body.appendChild(m);
  }
  m.innerHTML = '';
  const h = document.createElement('div'); h.className = 'ctx-header'; h.textContent = 'Вы — настройки звука'; m.appendChild(h);
  // Усиление микрофона
  const micSec = document.createElement('div'); micSec.className = 'ctx-section';
  micSec.innerHTML = '<div class="ctx-label">Усиление микрофона</div>';
  const micRow = document.createElement('div'); micRow.className = 'slider-row';
  const micSlider = document.createElement('input'); micSlider.type = 'range'; micSlider.min = '0'; micSlider.max = '200'; micSlider.value = settings.micGain; micSlider.className = 'slider';
  const micVal = document.createElement('span'); micVal.className = 'slider-val'; micVal.textContent = settings.micGain + '%';
  micSlider.oninput = () => { settings.micGain = parseInt(micSlider.value); micVal.textContent = settings.micGain + '%'; saveSettings(); if (micGain) micGain.gain.value = settings.micGain / 100; };
  micRow.appendChild(micSlider); micRow.appendChild(micVal); micSec.appendChild(micRow); m.appendChild(micSec);
  // Громкость выхода
  const outSec = document.createElement('div'); outSec.className = 'ctx-section';
  outSec.innerHTML = '<div class="ctx-label">Громкость звука</div>';
  const outRow = document.createElement('div'); outRow.className = 'slider-row';
  const outSlider = document.createElement('input'); outSlider.type = 'range'; outSlider.min = '0'; outSlider.max = '100'; outSlider.value = settings.outputVolume; outSlider.className = 'slider';
  const outVal = document.createElement('span'); outVal.className = 'slider-val'; outVal.textContent = settings.outputVolume + '%';
  outSlider.oninput = () => { settings.outputVolume = parseInt(outSlider.value); outVal.textContent = settings.outputVolume + '%'; saveSettings(); applyVol(); };
  outRow.appendChild(outSlider); outRow.appendChild(outVal); outSec.appendChild(outRow); m.appendChild(outSec);
  // Шумоподавление
  const noiseSec = document.createElement('div'); noiseSec.className = 'ctx-section';
  const noiseToggle = document.createElement('div'); noiseToggle.className = 'settings-toggle'; noiseToggle.style.padding = '0';
  noiseToggle.innerHTML = '<span>🔇 Шумоподавление</span>';
  const noiseTog = document.createElement('div'); noiseTog.className = 'toggle' + (settings.noiseSuppression ? ' on' : ''); noiseTog.style.cursor = 'pointer';
  noiseTog.onclick = () => { settings.noiseSuppression = !settings.noiseSuppression; noiseTog.classList.toggle('on', settings.noiseSuppression); saveSettings(); noiseGateEnabled = settings.noiseSuppression; if (!noiseGateEnabled && noiseGateNode) noiseGateNode.gain.value = 1; };
  noiseToggle.appendChild(noiseTog); noiseSec.appendChild(noiseToggle);
  const noiseRow = document.createElement('div'); noiseRow.className = 'slider-row'; noiseRow.style.marginTop = '6px';
  const noiseSlider = document.createElement('input'); noiseSlider.type = 'range'; noiseSlider.min = '0'; noiseSlider.max = '30'; noiseSlider.value = settings.noiseThresh; noiseSlider.className = 'slider';
  const noiseVal = document.createElement('span'); noiseVal.className = 'slider-val'; noiseVal.textContent = settings.noiseThresh;
  noiseSlider.oninput = () => { settings.noiseThresh = parseInt(noiseSlider.value); noiseVal.textContent = settings.noiseThresh; saveSettings(); noiseGateThresh = settings.noiseThresh; };
  noiseRow.appendChild(noiseSlider); noiseRow.appendChild(noiseVal); noiseSec.appendChild(noiseRow);
  const noiseHint = document.createElement('div'); noiseHint.className = 'ctx-label'; noiseHint.style.marginTop = '4px'; noiseHint.textContent = 'Выше порог — сильнее подавление';
  noiseSec.appendChild(noiseHint); m.appendChild(noiseSec);
  // Кнопки
  const btnSec = document.createElement('div'); btnSec.className = 'ctx-section';
  const muteBtn = document.createElement('button'); muteBtn.className = 'ctx-btn'; muteBtn.textContent = micOn ? '🔇 Выключить микрофон' : '🎤 Включить микрофон'; muteBtn.onclick = () => { toggleMute(); muteBtn.textContent = micOn ? '🔇 Выключить микрофон' : '🎤 Включить микрофон'; }; btnSec.appendChild(muteBtn);
  const deafBtn = document.createElement('button'); deafBtn.className = 'ctx-btn'; deafBtn.textContent = deafened ? '🔊 Включить звук' : '🔇 Заглушить всё'; deafBtn.onclick = () => { toggleDeafen(); deafBtn.textContent = deafened ? '🔊 Включить звук' : '🔇 Заглушить всё'; }; btnSec.appendChild(deafBtn);
  const setBtn = document.createElement('button'); setBtn.className = 'ctx-btn'; setBtn.textContent = '⚙️ Открыть настройки'; setBtn.onclick = () => { m.classList.add('hidden'); openSettings(); }; btnSec.appendChild(setBtn);
  m.appendChild(btnSec);
  m.classList.remove('hidden');
  m.style.left = Math.min(e.clientX, window.innerWidth - 270) + 'px';
  m.style.top = Math.min(e.clientY, window.innerHeight - 280) + 'px';
}

// ===== Индикация речи и мьюта в звонке =====
function micLevel(analyser) {
  if (!analyser) return 0;
  const data = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(data);
  let s = 0; for (let i = 0; i < data.length; i++) s += data[i];
  return Math.min(100, Math.round((s / data.length / 128) * 100));
}

function tileEl(p) { return document.querySelector('.call-tile[data-peer="' + p + '"]'); }

function setTileSpeaking(p, on) { const t = tileEl(p); if (t) t.classList.toggle('speaking', on); }
function setTileMuted(p, on) {
  const t = tileEl(p); if (!t) return;
  t.classList.toggle('muted', on);
  const mic = t.querySelector('.call-tile-mic');
  if (mic) mic.innerHTML = icon(on ? 'micOff' : 'mic', 14);
}

function updateSpeakingStates() {
  if (!call) return;
  const selfLvl = micOn ? micLevel(micAnalyser) : 0;
  setTileSpeaking(pid(me), micOn && selfLvl > SPK_THRESH);
  setTileMuted(pid(me), !micOn);
  updateTileVolMeter(pid(me), micOn ? selfLvl : 0);
  for (const p in call.participants) {
    if (p === pid(me)) continue;
    const pp = call.participants[p];
    const lvl = pp.muted ? 0 : micLevel(remoteAnalysers[p]?.an);
    setTileSpeaking(p, !pp.muted && lvl > SPK_THRESH);
    setTileMuted(p, !!pp.muted);
    updateTileVolMeter(p, pp.muted ? 0 : lvl);
  }
}

function updateTileVolMeter(p, lvl) {
  const t = tileEl(p); if (!t) return;
  let bar = t.querySelector('.tile-vol-meter');
  if (!bar) { bar = document.createElement('div'); bar.className = 'tile-vol-meter'; t.appendChild(bar); }
  bar.style.height = Math.min(100, lvl * 1.5) + '%';
}

function startSpeakingMonitor() {
  if (speakingIntervalId) clearInterval(speakingIntervalId);
  speakingIntervalId = setInterval(updateSpeakingStates, 80);
}
function stopSpeakingMonitor() { if (speakingIntervalId) { clearInterval(speakingIntervalId); speakingIntervalId = null; } }

function setupRemoteAnalyser(p, stream) {
  try {
    if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
    if (remoteAnalysers[p]) { try { remoteAnalysers[p].src.disconnect(); } catch {} }
    const src = actx.createMediaStreamSource(stream);
    const an = actx.createAnalyser(); an.fftSize = 256;
    src.connect(an);
    remoteAnalysers[p] = { src, an };
  } catch (e) { console.error('Remote analyser error:', e); }
}

// Рассылка состояния микрофона другим участникам звонка
function broadcastCallMute() {
  if (!call) return;
  const muted = !micOn;
  const data = { type: 'call-mute', from: me, muted };
  if (call.type === 'dm') {
    const c = friends[call.target]?.conn; if (c?.open) try { c.send(data); } catch {}
  } else if (call.type === 'voice') {
    data.gid = call.groupId; data.channelId = call.channelId;
    broadcast(call.groupId, data);
  } else if (call.type === 'groupcall') {
    data.gid = call.groupId;
    broadcast(call.groupId, data);
  }
}

function onCallMute(d, u) {
  if (!call || !u) return;
  const p = pid(u);
  if (!call.participants[p]) return;
  call.participants[p].muted = !!d.muted;
  setTileMuted(p, !!d.muted);
  if (!d.muted) setTileSpeaking(p, false);
  if (call.type === 'voice') renderChannels();
}

function setupRemoteVolume(p, stream) {
  try {
    if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
    if (remoteAudioNodes[p]) { try { remoteAudioNodes[p].source.disconnect(); remoteAudioNodes[p].gain.disconnect(); } catch {} }
    const src = actx.createMediaStreamSource(stream);
    const gain = actx.createGain();
    const vol = (userVolumes[p] || 100) / 100;
    gain.gain.value = deafened || userMuted[p] ? 0 : vol;
    src.connect(gain); gain.connect(actx.destination);
    remoteAudioNodes[p] = { source: src, gain };
  } catch (e) { console.error('Remote volume setup error:', e); }
}

function showUserContextMenu(p, u, e) {
  const menu = document.getElementById('user-context-menu');
  const un = uname(p) || u;
  document.getElementById('ctx-username').textContent = friends[un]?.displayName || un;
  menu.dataset.peerId = p;
  menu.dataset.username = un;

  // Громкость / мут — только в звонке
  const inCall = !!call && call.participants[p];
  const volSection = menu.querySelector('.ctx-section:nth-of-type(2)');
  const muteSection = menu.querySelector('.ctx-section:nth-of-type(3)');
  volSection.style.display = inCall ? '' : 'none';
  muteSection.style.display = inCall ? '' : 'none';

  if (inCall) {
    const vol = userVolumes[p] || 100;
    document.getElementById('ctx-vol-slider').value = vol;
    document.getElementById('ctx-vol-val').textContent = vol + '%';
    const muteBtn = document.getElementById('ctx-mute-user-btn');
    muteBtn.classList.toggle('active', !!userMuted[p]);
    muteBtn.textContent = userMuted[p] ? '🔊 Включить звук' : '🔇 Заглушить для себя';
  }

  // Добавить в друзья / открыть ЛС / толкнуть
  const isFriend = getFriendList().includes(un);
  document.getElementById('ctx-addfriend-btn').style.display = isFriend ? 'none' : '';
  document.getElementById('ctx-dm-btn').style.display = isFriend ? '' : 'none';
  document.getElementById('ctx-nudge-quick-btn').style.display = un === me ? 'none' : '';
  // «Толчок с сообщением» — тоже скрываем для себя
  const nudgeMsgSection = menu.querySelector('.ctx-section:nth-of-type(4)');
  if (nudgeMsgSection) nudgeMsgSection.style.display = un === me ? 'none' : '';

  menu.classList.remove('hidden');
  const x = Math.min(e.clientX, window.innerWidth - 270);
  const y = Math.min(e.clientY, window.innerHeight - 320);
  menu.style.left = Math.max(4, x) + 'px';
  menu.style.top = Math.max(4, y) + 'px';
}

// Открыть меню пользователя по username (вне звонка: друзья, участники группы, голосовые участники)
function openUserMenuByUsername(u, e) {
  showUserContextMenu(pid(u), u, e);
}

function hideContextMenu() {
  document.getElementById('user-context-menu').classList.add('hidden');
}

function applyUserVolume(p) {
  if (remoteAudioNodes[p]?.gain) {
    const vol = (userVolumes[p] || 100) / 100;
    remoteAudioNodes[p].gain.gain.value = (deafened || userMuted[p]) ? 0 : vol;
  }
  document.querySelectorAll('video, audio').forEach(el => {
    if (el.srcObject && p !== pid(me)) { el.volume = (deafened || userMuted[p]) ? 0 : (userVolumes[p] || 100) / 100 * settings.outputVolume / 100; }
  });
  updateTileLocalMute(p);
}

function updateTileLocalMute(p) {
  const t = tileEl(p); if (!t) return;
  const info = t.querySelector('.call-tile-info'); if (!info) return;
  let flag = info.querySelector('.call-tile-flag');
  if (userMuted[p] && !flag) { const f = document.createElement('span'); f.className = 'call-tile-flag'; f.title = 'Вы заглушили этого пользователя'; f.textContent = '🔇'; info.appendChild(f); }
  else if (!userMuted[p] && flag) flag.remove();
}

// ===== Голосовые каналы =====
async function joinVoice(gid, cid) {
  if (call) { if (call.type === 'voice' && call.groupId === gid && call.channelId === cid) return; if (call.type === 'voice') leaveVoice(); else endCall(); }
  const g = groups[gid]; if (!g) return;
  try { localStream = await getMedia(false); micOn = true; camOn = false; sharing = false; }
  catch (e) { console.error(e); showToast('Ошибка', 'Нет доступа к микрофону', '⚠'); return; }
  call = { type: 'voice', groupId: gid, channelId: cid, participants: {}, connections: {} };
  if (!g.voiceMembers) g.voiceMembers = {};
  if (!g.voiceMembers[cid]) g.voiceMembers[cid] = [];
  if (!g.voiceMembers[cid].includes(me)) g.voiceMembers[cid].push(me);
  saveGroupsData();
  broadcast(gid, { type: 'voice-join', gid, channelId: cid, user: me, video: false });
  callStart = Date.now(); callTimerId = setInterval(updateCallTimer, 1000);
  showCallOverlay(g.name + ' / ' + chName(g, cid));
  playCallSound('join', true);
  document.getElementById('voice-panel-name').textContent = chName(g, cid);
  document.getElementById('voice-panel').classList.remove('hidden');
  document.getElementById('voice-mute-btn').innerHTML = icon('mic', 15); document.getElementById('voice-mute-btn').classList.remove('muted');
  document.getElementById('voice-cam-btn').innerHTML = icon('camera', 15); document.getElementById('voice-cam-btn').classList.remove('muted');
  document.getElementById('voice-screen-btn').innerHTML = icon('screen', 15); document.getElementById('voice-screen-btn').classList.remove('active');
  renderChannels();
  (g.voiceMembers[cid] || []).filter(m => m !== me).forEach(m => {
    if (friends[m]?.conn?.open) {
      const c = peer.call(pid(m), localStream, { metadata: { callType: 'voice', gid, cid, from: me, video: false } });
      call.connections[pid(m)] = c;
      call.participants[pid(m)] = { username: m, stream: null, video: false, muted: false };
      callHandlers(c, m, false);
    }
  });
  renderCallGrid();
}

function onVoiceJoin(d) {
  const g = groups[d.gid]; if (!g) return;
  if (!g.voiceMembers) g.voiceMembers = {};
  if (!g.voiceMembers[d.channelId]) g.voiceMembers[d.channelId] = [];
  if (!g.voiceMembers[d.channelId].includes(d.user)) { g.voiceMembers[d.channelId].push(d.user); saveGroupsData(); }
  if (call?.type === 'voice' && call.groupId === d.gid && call.channelId === d.channelId) {
    call.participants[pid(d.user)] = { username: d.user, stream: null, video: d.video, muted: false };
    renderCallGrid();
    broadcastCallMute();
    if (d.user !== me) playCallSound('viewer', true);
  }
  renderChannels();
}

function onVoiceLeave(d) {
  const g = groups[d.gid]; if (!g) return;
  if (g.voiceMembers) { for (const c in g.voiceMembers) g.voiceMembers[c] = g.voiceMembers[c].filter(m => m !== d.user); saveGroupsData(); }
  if (call?.type === 'voice') {
    const p = pid(d.user);
    if (call.connections[p]) { try { call.connections[p].close(); } catch {} delete call.connections[p]; }
    if (remoteAnalysers[p]) { try { remoteAnalysers[p].src.disconnect(); } catch {} delete remoteAnalysers[p]; }
    if (call.participants[p]) { delete call.participants[p]; renderCallGrid(); }
  }
  renderChannels();
}

function peerOfflineVoice(u) {
  for (const gid in groups) {
    const g = groups[gid];
    if (g.voiceMembers) { for (const c in g.voiceMembers) { if (g.voiceMembers[c].includes(u)) { g.voiceMembers[c] = g.voiceMembers[c].filter(m => m !== u); if (call?.type === 'voice' && call.groupId === gid && call.channelId === c) { const p = pid(u); if (call.connections[p]) { try { call.connections[p].close(); } catch {} delete call.connections[p]; } if (remoteAnalysers[p]) { try { remoteAnalysers[p].src.disconnect(); } catch {} delete remoteAnalysers[p]; } if (call.participants[p]) { delete call.participants[p]; renderCallGrid(); } } } } saveGroupsData(); }
  }
  renderChannels();
}

function leaveVoice() {
  if (!call || call.type !== 'voice') return;
  const { groupId, channelId } = call;
  const g = groups[groupId];
  if (g?.voiceMembers?.[channelId]) { g.voiceMembers[channelId] = g.voiceMembers[channelId].filter(m => m !== me); saveGroupsData(); }
  broadcast(groupId, { type: 'voice-leave', gid: groupId, channelId, user: me });
  endCall();
  renderChannels();
}

// ===== Уведомления и звуки =====
let audioUnlocked = false;
function unlockAudio() {
  if (audioUnlocked) return;
  try {
    if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
    audioUnlocked = true;
  } catch {}
}

// Проиграть мягкий тон: notes = [{f, t, d, type, vol}], мягкая атака/затухание
function playTone(notes, opts) {
  opts = opts || {};
  try {
    if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
    const now = actx.currentTime;
    const master = actx.createGain();
    master.gain.value = (opts.force ? 0.5 : (settings.sounds ? 0.28 : 0)) || 0;
    if (master.gain.value === 0) return;
    master.connect(actx.destination);
    notes.forEach(n => {
      const o = actx.createOscillator();
      const g = actx.createGain();
      o.type = n.type || 'sine';
      o.frequency.setValueAtTime(n.f, now + (n.t || 0));
      const start = now + (n.t || 0);
      const dur = n.d || 0.25;
      const vol = (n.vol || 1) * master.gain.value;
      g.gain.setValueAtTime(0.0001, start);
      g.gain.exponentialRampToValueAtTime(vol, start + 0.02);   // мягкая атака
      g.gain.exponentialRampToValueAtTime(0.0001, start + dur);  // мягкое затухание
      o.connect(g); g.connect(actx.destination);
      o.start(start); o.stop(start + dur + 0.02);
    });
  } catch {}
}

// Приятные звуки звонков (нерезкие, мягкие синусы)
function playCallSound(kind, force) {
  if (!force && !settings.sounds) return;
  unlockAudio();
  if (kind === 'incoming') {
    // две мягкие ноты (как лёгкий звоночек)
    playTone([{ f: 660, t: 0, d: 0.4, type: 'sine', vol: 0.9 }, { f: 880, t: 0.28, d: 0.5, type: 'sine', vol: 0.9 }], { force });
  } else if (kind === 'connect') {
    // восходящее мягкое «поднятие»
    playTone([{ f: 523, t: 0, d: 0.18, type: 'sine', vol: 0.8 }, { f: 784, t: 0.14, d: 0.3, type: 'sine', vol: 0.8 }], { force });
  } else if (kind === 'disconnect') {
    // нисходящее мягкое завершение
    playTone([{ f: 523, t: 0, d: 0.2, type: 'sine', vol: 0.7 }, { f: 392, t: 0.16, d: 0.35, type: 'sine', vol: 0.7 }], { force });
  } else if (kind === 'nudge') {
    // «толчок»: мягкий двойной бонк с вибрато
    playTone([
      { f: 440, t: 0, d: 0.12, type: 'sine', vol: 1 },
      { f: 440, t: 0.16, d: 0.12, type: 'sine', vol: 1 },
      { f: 660, t: 0.34, d: 0.3, type: 'triangle', vol: 0.7 },
    ], { force: true }); // толчок всегда звучит
  } else if (kind === 'connecting') {
    // мягкие гудки ожидания (как при дозвоне)
    playTone([{ f: 480, t: 0, d: 0.5, type: 'sine', vol: 0.6 }], { force });
  } else if (kind === 'join') {
    playTone([{ f: 587, t: 0, d: 0.16, type: 'sine', vol: 0.7 }], { force });
  } else if (kind === 'message') {
    // приходящее сообщение — мягкий «дзынь»
    playTone([{ f: 784, t: 0, d: 0.12, type: 'sine', vol: 0.7 }, { f: 1047, t: 0.06, d: 0.2, type: 'sine', vol: 0.5 }], { force });
  } else if (kind === 'screen') {
    // включение демонстрации — лёгкий «вжик»
    playTone([{ f: 330, t: 0, d: 0.08, type: 'sawtooth', vol: 0.3 }, { f: 660, t: 0.06, d: 0.15, type: 'sine', vol: 0.5 }], { force });
  } else if (kind === 'viewer') {
    // зритель зашёл — короткая нота
    playTone([{ f: 659, t: 0, d: 0.14, type: 'sine', vol: 0.6 }], { force });
  } else if (kind === 'file') {
    // файл получен — мягкое «бип»
    playTone([{ f: 698, t: 0, d: 0.1, type: 'sine', vol: 0.6 }, { f: 932, t: 0.08, d: 0.18, type: 'sine', vol: 0.5 }], { force });
  } else if (kind === 'reaction') {
    // реакция — лёгкий «поп»
    playTone([{ f: 880, t: 0, d: 0.08, type: 'sine', vol: 0.4 }], { force });
  } else if (kind === 'online') {
    // друг появился в сети — мягкий восходящий
    playTone([{ f: 440, t: 0, d: 0.1, type: 'sine', vol: 0.4 }, { f: 660, t: 0.08, d: 0.18, type: 'sine', vol: 0.35 }], { force });
  }
}

function playSound() {
  if (!settings.sounds) return;
  unlockAudio();
  playCallSound('message');
}

function showToast(title, text, icon) {
  const c = document.getElementById('toast-container');
  const t = document.createElement('div'); t.className = 'toast';
  t.innerHTML = '<div class="toast-icon">' + (icon || '💬') + '</div><div class="toast-body"><div class="toast-title">' + esc(title) + '</div><div class="toast-text">' + esc(text) + '</div></div><button class="toast-close">✕</button>';
  t.querySelector('.toast-close').onclick = () => removeToast(t);
  c.appendChild(t);
  setTimeout(() => removeToast(t), 5000);
}

function removeToast(t) { if (!t.parentNode) return; t.classList.add('out'); setTimeout(() => { if (t.parentNode) t.remove(); }, 300); }

function notify(sender, text, isGroup, gName) {
  const title = isGroup ? (gName || 'Группа') + ' — ' + sender : sender;
  const body = text.length > 100 ? text.slice(0, 100) + '…' : text;
  if (!winFocused) {
    if (settings.notifications && window.electronAPI?.showNotification) window.electronAPI.showNotification(title, body);
    if (window.electronAPI?.flashFrame) window.electronAPI.flashFrame(true);
  }
  showToast(title, body, '💬');
  playSound();
}

// ===== Typing =====
function sendTyping(t) {
  if (!activeView) return;
  if (activeView.type === 'dm') { const c = friends[activeView.target]?.conn; if (c?.open) c.send({ type: 'typing', isTyping: t }); }
  else if (activeView.type === 'group') broadcast(activeView.target, { type: 'typing', isTyping: t, sender: me, channelId: activeView.channelId });
}

function onTyping(d, u) {
  if (!activeView) return;
  const show = (activeView.type === 'dm' && activeView.target === u) || (activeView.type === 'group' && d.channelId === activeView.channelId && d.sender !== me);
  if (show) {
    const el = document.getElementById('typing-indicator');
    if (d.isTyping) { document.getElementById('typing-text').textContent = (d.sender || u) + ' печатает'; el.classList.remove('hidden'); }
    else el.classList.add('hidden');
  }
  if (d.isTyping) {
    const key = d.sender || u;
    if (typingTimers[key]) clearTimeout(typingTimers[key]);
    typingTimers[key] = setTimeout(() => { document.getElementById('typing-indicator').classList.add('hidden'); delete typingTimers[key]; }, 4000);
  }
}

function onInputTyping() {
  if (!activeView) return;
  if (!amTyping) { amTyping = true; sendTyping(true); }
  if (myTypingTimer) clearTimeout(myTypingTimer);
  myTypingTimer = setTimeout(() => { amTyping = false; sendTyping(false); }, 3000);
}

function stopTyping() { if (amTyping) { amTyping = false; sendTyping(false); } if (myTypingTimer) { clearTimeout(myTypingTimer); myTypingTimer = null; } }

// ===== Настройки =====
async function openSettings() {
  settings = getSettings();
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    fillSelect('set-audio-in', devs.filter(d => d.kind === 'audioinput'));
    fillSelect('set-video-in', devs.filter(d => d.kind === 'videoinput'));
    fillSelect('set-audio-out', devs.filter(d => d.kind === 'audiooutput'));
  } catch {}
  document.getElementById('set-audio-in').value = settings.audioInput;
  document.getElementById('set-video-in').value = settings.videoInput;
  document.getElementById('set-audio-out').value = settings.audioOutput;
  document.getElementById('set-out-vol').value = settings.outputVolume;
  document.getElementById('out-vol-val').textContent = settings.outputVolume + '%';
  document.getElementById('set-mic-gain').value = settings.micGain;
  document.getElementById('mic-gain-val').textContent = settings.micGain + '%';
  document.getElementById('toggle-notif').classList.toggle('on', settings.notifications);
  document.getElementById('toggle-sound').classList.toggle('on', settings.sounds);
  document.getElementById('toggle-noise').classList.toggle('on', settings.noiseSuppression);
  document.getElementById('set-noise-thresh').value = settings.noiseThresh;
  document.getElementById('noise-thresh-val').textContent = settings.noiseThresh;
  document.getElementById('set-screen-res').value = settings.screenRes;
  document.getElementById('set-screen-fps').value = settings.screenFps;
  document.getElementById('theme-dark-btn').classList.toggle('active', getTheme() === 'dark');
  document.getElementById('theme-light-btn').classList.toggle('active', getTheme() === 'light');
  renderAccentPicker();
  document.getElementById('set-scale').value = getScalePref();
  document.getElementById('settings-modal').classList.remove('hidden');
}

function renderAccentPicker() {
  const c = document.getElementById('accent-picker'); if (!c) return;
  c.innerHTML = '';
  const cur = getAccent();
  ACCENT_PRESETS.forEach(col => {
    const s = document.createElement('button'); s.className = 'accent-swatch' + (col.toLowerCase() === cur.toLowerCase() ? ' active' : '');
    s.style.background = col; s.title = col;
    s.onclick = () => { applyAccent(col); renderAccentPicker(); };
    c.appendChild(s);
  });
  const custom = document.createElement('label'); custom.className = 'accent-custom';
  custom.innerHTML = '<input type="color" value="' + cur + '">';
  custom.querySelector('input').oninput = e => { applyAccent(e.target.value); renderAccentPicker(); };
  c.appendChild(custom);
}

function fillSelect(id, devs) {
  const sel = document.getElementById(id);
  sel.innerHTML = '<option value="default">По умолчанию</option>';
  devs.forEach((d, i) => { const o = document.createElement('option'); o.value = d.deviceId; o.textContent = d.label || ('Устройство ' + (i + 1)); sel.appendChild(o); });
}

function closeSettings() {
  document.getElementById('settings-modal').classList.add('hidden');
  stopMicTest();
}

async function startMicTest() {
  try {
    const s = await getMedia(false);
    window._testStream = s;
    micTesting = true;
    document.getElementById('mic-test-btn').textContent = 'Стоп';
  } catch { showToast('Ошибка', 'Нет доступа к микрофону', '⚠'); }
}

function stopMicTest() {
  micTesting = false;
  const f = document.getElementById('mic-test-fill'); if (f) f.style.width = '0%';
  const b = document.getElementById('mic-test-btn'); if (b) b.textContent = 'Начать';
  if (window._testStream) { window._testStream.getTracks().forEach(t => t.stop()); window._testStream = null; }
  stopMicMeter();
}

// ===== Профиль =====
function openProfile() {
  profile = getProfile();
  applyAvatar(document.getElementById('profile-av'), myAvatar, me);
  document.getElementById('profile-username').textContent = profile.displayName || me;
  document.getElementById('profile-status').value = profile.status || '';
  document.getElementById('profile-displayname').value = profile.displayName || '';
  document.getElementById('profile-bio').value = profile.bio || '';
  renderProfileStats();
  document.getElementById('profile-modal').classList.remove('hidden');
}

function renderProfileStats() {
  const c = document.getElementById('profile-stats');
  c.innerHTML = '';
  let totalSessions = 0;
  for (const d in activity) totalSessions += activity[d];
  const days = Object.keys(activity).length;
  const lastSeenMe = Object.values(activity).length ? Object.keys(activity).sort().pop() : '—';
  const rows = [
    ['Всего запусков', totalSessions],
    ['Активных дней', days],
    ['Последний запуск', lastSeenMe],
    ['В сети сейчас', peer && !peer.destroyed ? 'да' : 'нет'],
  ];
  rows.forEach(([label, val]) => {
    const r = document.createElement('div'); r.className = 'stat-row';
    r.innerHTML = '<span class="stat-label">' + label + '</span><span class="stat-val">' + val + '</span>';
    c.appendChild(r);
  });
  const heat = document.createElement('div'); heat.className = 'activity-heatmap';
  const today = new Date();
  for (let i = 90; i >= 0; i--) {
    const d = new Date(today); d.setDate(d.getDate() - i);
    const key = d.getFullYear() + '-' + (d.getMonth()+1) + '-' + d.getDate();
    const cnt = activity[key] || 0;
    const cell = document.createElement('div'); cell.className = 'activity-cell' + (cnt > 0 ? ' l' + Math.min(4, Math.ceil(cnt/2)) : '');
    cell.title = key + ': ' + cnt + ' запусков';
    heat.appendChild(cell);
  }
  c.appendChild(heat);
}

function saveProfileData() {
  profile.status = document.getElementById('profile-status').value.trim();
  profile.displayName = document.getElementById('profile-displayname').value.trim();
  profile.bio = document.getElementById('profile-bio').value.trim();
  saveProfile();
  if (profile.displayName) document.getElementById('user-name').textContent = profile.displayName;
  applyAvatar(document.getElementById('user-avatar'), myAvatar, me);
  broadcastProfile();
  document.getElementById('profile-modal').classList.add('hidden');
  showToast('Сохранено', 'Профиль обновлён', '✅');
}

function broadcastProfile() {
  const data = { type: 'profile', from: me, status: profile.status, displayName: profile.displayName, bio: profile.bio, avatar: myAvatar };
  for (const u in friends) { if (friends[u]?.conn?.open) try { friends[u].conn.send(data); } catch {} }
}

function onProfile(d, u) {
  if (!friends[u]) friends[u] = { conn: null, status: 'online', files: {}, messages: getDmMsgs(u), unread: 0 };
  friends[u].profile = { status: d.status, displayName: d.displayName, bio: d.bio, avatar: d.avatar };
  friends[u].displayName = d.displayName || u;
  renderChannels();
}

// ===== Рендеринг =====
function chName(g, cid) { const ch = g.channels.find(c => c.id === cid); return ch ? ch.name : 'канал'; }

function renderGuilds() {
  const c = document.getElementById('guild-list'); c.innerHTML = '';
  for (const gid in groups) {
    const g = groups[gid];
    const b = document.createElement('button');
    b.className = 'guild-btn' + (activeView?.type === 'group' && activeView.target === gid ? ' active' : '');
    b.style.background = avColor(g.name); b.style.color = '#fff';
    b.textContent = initials(g.name); b.title = g.name;
    b.onclick = () => selectGroup(gid);
    b.oncontextmenu = (e) => { e.preventDefault(); e.stopPropagation(); showGuildMenu(gid, e); };
    c.appendChild(b);
  }
}

function showGuildMenu(gid, e) {
  const g = groups[gid]; if (!g) return;
  const isOwner = g.owner === me;
  let m = document.getElementById('guild-menu');
  if (!m) { m = document.createElement('div'); m.id = 'guild-menu'; m.className = 'context-menu hidden'; document.body.appendChild(m); }
  m.innerHTML = '';
  const h = document.createElement('div'); h.className = 'ctx-header'; h.textContent = g.name; m.appendChild(h);
  const info = document.createElement('button'); info.className = 'ctx-btn'; info.textContent = 'ℹ️ Информация и участники'; info.onclick = () => { m.classList.add('hidden'); showGroupInfo(gid); }; m.appendChild(info);
  if (isOwner) {
    const edit = document.createElement('button'); edit.className = 'ctx-btn'; edit.textContent = '✏️ Переименовать'; edit.onclick = () => { m.classList.add('hidden'); renameGroup(gid); }; m.appendChild(edit);
  }
  const code = document.createElement('button'); code.className = 'ctx-btn'; code.textContent = '📋 Копировать код'; code.onclick = () => { m.classList.add('hidden'); navigator.clipboard.writeText(g.code).then(() => showToast('Скопировано', 'Код: ' + g.code, '✅')); }; m.appendChild(code);
  const leave = document.createElement('button'); leave.className = 'ctx-btn ctx-danger'; leave.textContent = isOwner ? '🗑 Удалить группу' : '🚪 Покинуть'; leave.onclick = () => { m.classList.add('hidden'); leaveGroup(gid); }; m.appendChild(leave);
  m.classList.remove('hidden');
  m.style.left = Math.min(e.clientX, window.innerWidth - 260) + 'px';
  m.style.top = Math.min(e.clientY, window.innerHeight - 250) + 'px';
}

function renameGroup(gid) {
  const g = groups[gid]; if (!g || g.owner !== me) return;
  const name = prompt('Новое название группы:', g.name);
  if (!name || !name.trim()) return;
  g.name = name.trim(); saveGroupsData();
  broadcast(gid, { type: 'group-rename', gid, name: g.name, members: g.members });
  renderGuilds(); renderChannels();
  if (activeView?.type === 'group' && activeView.target === gid) {
    const ch = g.channels.find(c => c.id === activeView.channelId);
    document.getElementById('chat-title').textContent = '# ' + (ch ? ch.name : '');
  }
  showToast('Переименовано', g.name, '✅');
}

function renderChannels() {
  const c = document.getElementById('channel-list');
  const header = document.getElementById('view-title');
  c.innerHTML = '';

  if (!activeView) { header.textContent = 'Prosto Zvonki'; return; }

  if (activeView.type === 'dm') {
    header.textContent = 'Друзья';
    const sec = document.createElement('div');
    sec.className = 'ch-section';
    sec.innerHTML = '<span>Друзья</span><button class="ch-section-btn" id="add-friend-btn">+</button>';
    c.appendChild(sec);

    getFriendList().forEach(u => {
      if (!friends[u]) friends[u] = { conn: null, status: 'offline', files: {}, messages: getDmMsgs(u), unread: 0 };
      else if (!friends[u].messages) friends[u].messages = getDmMsgs(u);
      const d = document.createElement('div');
      d.className = 'friend-item' + (activeView.target === u ? ' active' : '');
      d.onclick = () => selectDm(u);
      d.oncontextmenu = (e) => { e.preventDefault(); e.stopPropagation(); openUserMenuByUsername(u, e); };
      const a = document.createElement('div');
      a.className = 'friend-av' + (friends[u].status === 'online' ? ' online' : '');
      applyAvatar(a, friends[u].profile?.avatar, u);
      d.appendChild(a);
      const m = document.createElement('div'); m.className = 'friend-meta';
      const dn = friends[u].displayName || u;
      const n = document.createElement('div'); n.className = 'friend-name'; n.textContent = dn; m.appendChild(n);
      const s = document.createElement('div'); s.className = 'friend-status';
      if (friends[u].status === 'online') {
        s.textContent = friends[u].profile?.status || 'в сети';
      } else {
        const ls = lastSeen[u];
        s.textContent = ls ? 'был(а) ' + relativeTime(ls) : 'не в сети';
        s.classList.add('last-seen');
      }
      m.appendChild(s);
      d.appendChild(m);
      if (friends[u].unread) { const b = document.createElement('div'); b.className = 'badge'; b.textContent = friends[u].unread; d.appendChild(b); }
      if (friends[u].status === 'online') {
        const nb = document.createElement('button'); nb.className = 'friend-nudge'; nb.title = 'Толкнуть ' + u; nb.innerHTML = icon('nudge', 14);
        nb.onclick = e => { e.stopPropagation(); nudgeUser(u, ''); };
        d.appendChild(nb);
      }
      c.appendChild(d);
    });
    const ab = document.getElementById('add-friend-btn');
    if (ab) ab.onclick = () => { document.getElementById('add-friend-modal').classList.remove('hidden'); document.getElementById('friend-input').value = ''; document.getElementById('friend-input').focus(); };
  } else if (activeView.type === 'group') {
    const g = groups[activeView.target];
    if (!g) { showEmpty(); return; }
    header.textContent = g.name;
    document.getElementById('channel-header').onclick = () => showGroupInfo(activeView.target);

    const ts = document.createElement('div'); ts.className = 'ch-section';
    ts.innerHTML = '<span>Текстовые</span><button class="ch-section-btn" id="add-text-ch-btn">+</button>';
    c.appendChild(ts);
    g.channels.filter(ch => ch.type === 'text').forEach(ch => {
      const d = document.createElement('div');
      d.className = 'ch-item' + (activeView.channelId === ch.id ? ' active' : '');
      d.innerHTML = '<span class="ch-hash">' + icon('hash', 16) + '</span><span class="ch-name">' + esc(ch.name) + '</span>';
      if (g.unread?.[ch.id]) { const b = document.createElement('div'); b.className = 'badge'; b.textContent = g.unread[ch.id]; d.appendChild(b); }
      d.onclick = () => selectChannel(activeView.target, ch.id);
      c.appendChild(d);
    });

    const vs = document.createElement('div'); vs.className = 'ch-section';
    vs.innerHTML = '<span>Голосовые</span><button class="ch-section-btn" id="add-voice-ch-btn">+</button>';
    c.appendChild(vs);
    g.channels.filter(ch => ch.type === 'voice').forEach(ch => {
      const d = document.createElement('div'); d.className = 'vc-item';
      const h = document.createElement('div'); h.className = 'vc-head' + (call?.type === 'voice' && call.channelId === ch.id ? ' active' : '');
      h.innerHTML = icon('voice', 14) + '<span class="ch-name">' + esc(ch.name) + '</span>';
      h.onclick = () => joinVoice(activeView.target, ch.id);
      d.appendChild(h);
      const ms = g.voiceMembers?.[ch.id] || [];
      if (ms.length) {
        const md = document.createElement('div'); md.className = 'vc-members';
        ms.forEach(m => {
          const mi = document.createElement('div'); mi.className = 'vc-member';
          if (m !== me) mi.oncontextmenu = (e) => { e.preventDefault(); e.stopPropagation(); openUserMenuByUsername(m, e); };
          const a = document.createElement('div'); a.className = 'vc-member-av';
          applyAvatar(a, friends[m]?.profile?.avatar, m);
          const n = document.createElement('div'); n.className = 'vc-member-name'; n.textContent = friends[m]?.displayName || m;
          const inThisCall = call?.type === 'voice' && call.channelId === ch.id;
          if (inThisCall) {
            const pp = call.participants[pid(m)];
            const isMuted = m === me ? !micOn : (pp ? !!pp.muted : false);
            const ic = document.createElement('span'); ic.className = 'vc-member-mic' + (isMuted ? ' muted' : '');
            ic.innerHTML = icon(isMuted ? 'micOff' : 'mic', 12);
            mi.appendChild(a); mi.appendChild(n); mi.appendChild(ic);
          } else {
            mi.appendChild(a); mi.appendChild(n);
          }
          md.appendChild(mi);
        });
        d.appendChild(md);
      }
      c.appendChild(d);
    });
    const tb = document.getElementById('add-text-ch-btn'); if (tb) tb.onclick = () => openChannelModal('text');
    const vb = document.getElementById('add-voice-ch-btn'); if (vb) vb.onclick = () => openChannelModal('voice');
  }
}

function showEmpty() {
  document.getElementById('empty-state').classList.remove('hidden');
  document.getElementById('chat-view').classList.add('hidden');
  document.getElementById('thread-panel').classList.add('hidden');
  activeView = null;
}

function openChat() {
  document.getElementById('empty-state').classList.add('hidden');
  document.getElementById('chat-view').classList.remove('hidden');
  document.getElementById('thread-panel').classList.add('hidden');
  document.getElementById('typing-indicator').classList.add('hidden');
  activeThread = null;
  if (activeView.type === 'dm') {
    const f = friends[activeView.target]; if (!f) return;
    document.getElementById('chat-title').textContent = '@' + activeView.target;
    f.unread = 0;
  } else {
    const g = groups[activeView.target]; if (!g) return;
    const ch = g.channels.find(c => c.id === activeView.channelId);
    document.getElementById('chat-title').textContent = '# ' + (ch ? ch.name : '');
    if (g.unread) g.unread[activeView.channelId] = 0;
  }
  renderMsgs();
  renderChannels();
  applyChatBg();
  document.getElementById('msg-input').focus();
}

function renderMsgs() {
  const c = document.getElementById('messages'); c.innerHTML = '';
  if (!activeView) return;
  let msgs;
  if (activeView.type === 'dm') { const f = friends[activeView.target]; if (!f?.messages) return; msgs = f.messages; }
  else { const g = groups[activeView.target]; if (!g?.messages[activeView.channelId]) return; msgs = g.messages[activeView.channelId].filter(m => !m.threadId); }
  msgs.forEach(m => renderMsg(m, c));
  scrollBottom('messages');
}

function renderMsg(msg, container) {
  const d = document.createElement('div');
  d.className = 'msg ' + (msg.sender === 'me' ? 'sent' : 'recv');
  d.dataset.msgId = msg.id || '';
  const isGroup = activeView && activeView.type === 'group';
  const senderName = msg.sender === 'me' ? (profile.displayName || me) : (msg.name || msg.sender);
  const senderAvatar = msg.sender === 'me' ? myAvatar : (friends[msg.name || msg.sender]?.profile?.avatar || null);

  const row = document.createElement('div'); row.className = 'msg-row';

  const av = document.createElement('div'); av.className = 'msg-avatar';
  applyAvatar(av, senderAvatar, senderName);
  row.appendChild(av);

  const body = document.createElement('div'); body.className = 'msg-body';

  const header = document.createElement('div'); header.className = 'msg-header';
  const author = document.createElement('span'); author.className = 'msg-author'; author.textContent = senderName;
  header.appendChild(author);
  const tm = document.createElement('span'); tm.className = 'msg-time'; tm.textContent = fmtTime(msg.time);
  header.appendChild(tm);
  body.appendChild(header);

  const bubbleWrap = document.createElement('div'); bubbleWrap.className = 'msg-bubble-wrap';

  if (msg.reply) { const r = document.createElement('div'); r.className = 'msg-reply-ref'; r.textContent = '↪ ' + msg.reply.sender + ': ' + (msg.reply.text || '').slice(0, 80); bubbleWrap.appendChild(r); }

  const bubble = document.createElement('div'); bubble.className = 'msg-bubble';

  if (msg.type === 'folder') {
    const f = document.createElement('div'); f.className = 'msg-file';
    const head = document.createElement('div'); head.className = 'msg-file-name'; head.innerHTML = icon('folder', 18) + ' ' + esc(msg.fileName || msg.text); head.style.display = 'flex'; head.style.alignItems = 'center'; head.style.gap = '6px'; f.appendChild(head);
    const r = recvFiles[msg.fileId];
    const cnt = r?.files?.length || 0;
    const s = document.createElement('div'); s.className = 'msg-file-size'; s.textContent = cnt ? cnt + ' файл(ов)' : (msg.sender === 'me' ? 'отправлено' : 'папка'); f.appendChild(s);
    if (msg.fileId && recvFiles[msg.fileId] && msg.sender !== 'me') {
      const dl = document.createElement('button'); dl.className = 'file-dl'; dl.innerHTML = icon('download', 14) + ' Сохранить папку'; dl.onclick = () => downloadFile(msg.fileId); f.appendChild(dl);
    } else if (msg.sender === 'me') {
      const st = document.createElement('div'); st.className = 'msg-file-size'; st.textContent = '✓ отправлено'; st.style.color = 'var(--green)'; f.appendChild(st);
    }
    bubble.appendChild(f);
  } else if (msg.type === 'file') {
    const isImage = msg.fileMime && msg.fileMime.startsWith('image/');
    if (isImage && msg.fileId && recvFiles[msg.fileId]) {
      const img = document.createElement('img'); img.className = 'msg-img'; img.src = URL.createObjectURL(recvFiles[msg.fileId].blob); img.onclick = () => window.open(img.src, '_blank'); bubble.appendChild(img);
      const fl = document.createElement('div'); fl.className = 'msg-file-name'; fl.textContent = msg.fileName + ' (' + fmtBytes(msg.fileSize || 0) + ')'; fl.style.fontSize = '11px'; fl.style.opacity = '0.6'; bubble.appendChild(fl);
    } else {
      const f = document.createElement('div'); f.className = 'msg-file';
      const n = document.createElement('div'); n.className = 'msg-file-name'; n.textContent = msg.fileName || msg.text; f.appendChild(n);
      const s = document.createElement('div'); s.className = 'msg-file-size'; s.textContent = fmtBytes(msg.fileSize || 0); f.appendChild(s);
      if (msg.fileId && recvFiles[msg.fileId]) {
        const btns = document.createElement('div'); btns.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap';
        const dl = document.createElement('button'); dl.className = 'file-dl'; dl.innerHTML = icon('download', 14) + ' Сохранить'; dl.onclick = () => downloadFile(msg.fileId); btns.appendChild(dl);
        const isText = msg.fileMime && (msg.fileMime.startsWith('text/') || /\.(txt|js|ts|json|html|css|py|java|c|cpp|rs|go|rb|php|sh|md|xml|yml|yaml|ini|conf|log|csv|sql)$/i.test(msg.fileName));
        if (isText) { const pv = document.createElement('button'); pv.className = 'file-dl'; pv.style.background = 'var(--panel-hover)'; pv.innerHTML = icon('eye', 14) + ' Просмотр'; pv.onclick = () => previewFile(msg.fileId, msg.fileName); btns.appendChild(pv); }
        const scan = document.createElement('button'); scan.className = 'file-dl'; scan.style.background = 'var(--panel-hover)'; scan.innerHTML = icon('shield', 14) + ' Вирусы'; scan.onclick = () => scanFile(msg.fileId, msg.fileName); btns.appendChild(scan);
        f.appendChild(btns);
      }
      bubble.appendChild(f);
    }
  } else {
    const t = document.createElement('div'); t.innerHTML = linkify(msg.text); bubble.appendChild(t);
  }

  if (isGroup && msg.type !== 'file' && !msg.threadId) {
    const g = groups[activeView.target];
    const tc = g?.threads?.[msg.id]?.length || 0;
    if (tc) { const l = document.createElement('div'); l.className = 'msg-thread-link'; l.dataset.thread = msg.id; l.innerHTML = icon('thread', 12) + ' ' + tc + ' ответ' + (tc === 1 ? '' : tc < 5 ? 'а' : 'ов') + ' в ветке'; l.onclick = () => openThread(activeView.target, activeView.channelId, msg.id); bubble.appendChild(l); }
  }

  bubbleWrap.appendChild(bubble);

  // Реакции
  if (msg.reactions && Object.keys(msg.reactions).length) {
    const rb = document.createElement('div'); rb.className = 'msg-reactions';
    for (const emoji in msg.reactions) {
      const list = msg.reactions[emoji];
      const chip = document.createElement('button'); chip.className = 'react-chip' + (list.includes(me) ? ' mine' : '');
      chip.innerHTML = emoji + ' <span class="react-cnt">' + list.length + '</span>';
      chip.title = list.map(u => u).join(', ');
      chip.onclick = e => { e.stopPropagation(); toggleReaction(msg, emoji); };
      rb.appendChild(chip);
    }
    bubbleWrap.appendChild(rb);
  }

  if (msg.type !== 'file' && msg.type !== 'folder') {
    const acts = document.createElement('div'); acts.className = 'msg-actions';
    const rb = document.createElement('button'); rb.className = 'msg-act'; rb.innerHTML = icon('reply', 14); rb.title = 'Ответить'; rb.onclick = e => { e.stopPropagation(); setReply(msg); }; acts.appendChild(rb);
    const rxB = document.createElement('button'); rxB.className = 'msg-act react-btn'; rxB.innerHTML = '😊'; rxB.title = 'Реакция'; rxB.onclick = e => { e.stopPropagation(); openReactionPicker(msg, acts); }; acts.appendChild(rxB);
    if (isGroup && !msg.threadId) { const tb = document.createElement('button'); tb.className = 'msg-act'; tb.innerHTML = icon('thread', 14); tb.title = 'Ветка'; tb.onclick = e => { e.stopPropagation(); openThread(activeView.target, activeView.channelId, msg.id); }; acts.appendChild(tb); }
    bubbleWrap.appendChild(acts);
  }

  body.appendChild(bubbleWrap);
  row.appendChild(body);
  d.appendChild(row);
  container.appendChild(d);
}

const QUICK_REACTIONS = ['👍', '❤️', '😂', '🔥', '😮', '😢', '👏', '🙏'];

function openReactionPicker(msg, anchor) {
  let p = document.getElementById('reaction-picker');
  if (!p) { p = document.createElement('div'); p.id = 'reaction-picker'; p.className = 'reaction-picker hidden'; document.body.appendChild(p); }
  p.innerHTML = '';
  QUICK_REACTIONS.forEach(em => {
    const b = document.createElement('button'); b.className = 'react-pick'; b.textContent = em;
    b.onclick = e => { e.stopPropagation(); p.classList.add('hidden'); toggleReaction(msg, em); };
    p.appendChild(b);
  });
  p.classList.remove('hidden');
  const r = anchor.getBoundingClientRect();
  let x = r.left, y = r.top - 44;
  if (y < 4) y = r.bottom + 6;
  p.style.left = Math.min(x, window.innerWidth - p.offsetWidth - 8) + 'px';
  p.style.top = y + 'px';
  p._msgId = msg.id;
}

function toggleReaction(msg, emoji) {
  if (!activeView || !msg.id) return;
  let list = msg.reactions?.[emoji] || [];
  let didAdd = false;
  if (list.includes(me)) list = list.filter(u => u !== me);
  else { list.push(me); didAdd = true; }
  if (!msg.reactions) msg.reactions = {};
  if (list.length) msg.reactions[emoji] = list; else delete msg.reactions[emoji];
  const data = { type: 'reaction', from: me, msgId: msg.id, emoji, on: didAdd };
  if (activeView.type === 'dm') { const c = friends[activeView.target]?.conn; if (c?.open) try { c.send(data); } catch {} saveDmMsgs(activeView.target, friends[activeView.target].messages); }
  else { data.gid = activeView.target; data.cid = activeView.channelId; data.sender = me; broadcast(activeView.target, data); saveGMsgs(activeView.target, activeView.channelId, groups[activeView.target].messages[activeView.channelId]); }
  renderMsgs();
}

function onReaction(d, u) {
  if (!activeView) return;
  let msgs = null;
  if (activeView.type === 'dm' && activeView.target === u) msgs = friends[u]?.messages;
  else if (activeView.type === 'group' && d.gid === activeView.target && d.cid === activeView.channelId) msgs = groups[d.gid]?.messages?.[d.cid];
  if (!msgs) return;
  const msg = msgs.find(m => m.id === d.msgId); if (!msg) return;
  if (!msg.reactions) msg.reactions = {};
  let list = msg.reactions[d.emoji] || [];
  if (d.on) { if (!list.includes(u)) list.push(u); }
  else list = list.filter(x => x !== u);
  if (list.length) msg.reactions[d.emoji] = list; else delete msg.reactions[d.emoji];
  if (activeView.type === 'dm') saveDmMsgs(activeView.target, friends[activeView.target].messages);
  else saveGMsgs(activeView.target, activeView.channelId, groups[activeView.target].messages[activeView.channelId]);
  renderMsgs();
  if (d.on) playCallSound('reaction', true);
}

function sendMsg() {
  if (!activeView) return;
  if (activeView.type === 'dm') sendDm();
  else sendGroupMsg();
}

function openChannelModal(type) {
  document.getElementById('add-channel-modal').classList.remove('hidden');
  document.getElementById('channel-name-input').value = '';
  document.getElementById('tab-text-ch').classList.toggle('active', type === 'text');
  document.getElementById('tab-voice-ch').classList.toggle('active', type === 'voice');
  document.getElementById('channel-name-input').focus();
}

// ===== Emoji =====
function setupEmoji() {
  const cats = document.getElementById('emoji-cats'); cats.innerHTML = '';
  EMOJI_CATEGORIES.forEach(cat => {
    const b = document.createElement('button'); b.className = 'emoji-cat' + (cat.key === emojiCat ? ' active' : ''); b.textContent = cat.icon;
    b.onclick = () => { emojiCat = cat.key; document.querySelectorAll('.emoji-cat').forEach(x => x.classList.remove('active')); b.classList.add('active'); renderEmojiGrid(); };
    cats.appendChild(b);
  });
  renderEmojiGrid();
}

function renderEmojiGrid() {
  const g = document.getElementById('emoji-grid'); g.innerHTML = '';
  (EMOJI_DATA[emojiCat] || []).forEach(e => { const i = document.createElement('div'); i.className = 'emoji-item'; i.textContent = e; i.onclick = () => insertEmoji(e); g.appendChild(i); });
}

function insertEmoji(e) {
  const inp = document.getElementById('msg-input');
  const s = inp.selectionStart || inp.value.length, en = inp.selectionEnd || inp.value.length;
  inp.value = inp.value.slice(0, s) + e + inp.value.slice(en);
  inp.focus(); inp.selectionStart = inp.selectionEnd = s + e.length;
}

function toggleEmoji() {
  const p = document.getElementById('emoji-picker');
  p.classList.toggle('hidden');
  if (!p.classList.contains('hidden')) setupEmoji();
}

// ===== Screen picker =====
function setupScreenPicker() {
  window.electronAPI.onShowScreenPicker(sources => {
    const c = document.getElementById('screen-sources'); c.innerHTML = '';
    sources.forEach(s => {
      const d = document.createElement('div'); d.className = 'screen-src';
      const img = document.createElement('img'); img.src = s.thumbnail; d.appendChild(img);
      const n = document.createElement('div'); n.className = 'screen-src-name'; n.textContent = s.name; d.appendChild(n);
      d.onclick = () => { document.getElementById('screen-picker').classList.add('hidden'); window.electronAPI.selectScreenSource(s.id); };
      c.appendChild(d);
    });
    document.getElementById('screen-picker').classList.remove('hidden');
  });
}

// ===== Минимизация звонка =====
function minimizeCall() {
  document.getElementById('call-overlay').classList.add('hidden');
  document.getElementById('call-mini').classList.remove('hidden');
  document.getElementById('call-mini-title').textContent = document.getElementById('call-title').textContent;
  updateMiniCallIcons();
}

function expandCall() {
  document.getElementById('call-mini').classList.add('hidden');
  document.getElementById('call-overlay').classList.remove('hidden');
}

function updateMiniCallIcons() {
  const m = document.getElementById('call-mini-mute');
  if (m) { m.innerHTML = icon(micOn ? 'mic' : 'micOff', 16); m.classList.toggle('hangup', !micOn); }
  const h = document.getElementById('call-mini-hangup');
  if (h) h.innerHTML = icon('hangup', 16);
}

// ===== Drag & Drop =====
function setupDragDrop() {
  const overlay = document.createElement('div'); overlay.className = 'drag-overlay hidden'; overlay.textContent = 'Перетащите файлы сюда';
  document.body.appendChild(overlay);
  let dragCounter = 0;
  document.addEventListener('dragenter', e => { e.preventDefault(); dragCounter++; overlay.classList.remove('hidden'); });
  document.addEventListener('dragleave', e => { e.preventDefault(); dragCounter--; if (dragCounter <= 0) { overlay.classList.add('hidden'); dragCounter = 0; } });
  document.addEventListener('dragover', e => e.preventDefault());
  document.addEventListener('drop', e => {
    e.preventDefault(); dragCounter = 0; overlay.classList.add('hidden');
    if (e.dataTransfer.files.length && activeView) sendFiles(e.dataTransfer.files);
  });
}

// ===== Поиск =====
function toggleSearch() {
  const bar = document.getElementById('search-bar');
  bar.classList.toggle('hidden');
  if (!bar.classList.contains('hidden')) { document.getElementById('search-input').focus(); } else { clearSearch(); }
}

function doSearch() {
  const q = document.getElementById('search-input').value.trim().toLowerCase();
  const countEl = document.getElementById('search-count');
  const c = document.getElementById('messages');
  if (!q) { clearSearch(); return; }
  const msgs = c.querySelectorAll('.msg');
  let found = 0;
  msgs.forEach(m => {
    const text = m.textContent.toLowerCase();
    if (text.includes(q)) { m.style.opacity = '1'; m.style.outline = '1px solid var(--accent)'; found++; }
    else { m.style.opacity = '0.25'; m.style.outline = 'none'; }
  });
  countEl.textContent = found ? found + ' найдено' : 'нет результатов';
}

function clearSearch() {
  document.getElementById('search-input').value = '';
  document.getElementById('search-count').textContent = '';
  document.querySelectorAll('.msg').forEach(m => { m.style.opacity = ''; m.style.outline = ''; });
}

// ===== События =====
function bind(id, event, fn) {
  const el = document.getElementById(id);
  if (!el) { console.error('Element not found:', id); return; }
  if (event === 'click') el.onclick = fn;
  else el.addEventListener(event, fn);
}

function setupEvents() {
  // Установка SVG иконок на статичные кнопки
  const iconMap = {
    'logout-btn': 'logout', 'settings-btn': 'settings', 'profile-btn': 'user',
    'call-voice-btn': 'phone', 'call-video-btn': 'video',
    'attach-btn': 'attach', 'emoji-btn': 'emoji', 'send-btn': 'send', 'folder-btn': 'folder', 'bg-btn': 'bg',
    'mute-btn': 'mic', 'deafen-btn': 'deafen', 'cam-btn': 'camera', 'screen-btn': 'screen', 'hangup-btn': 'hangup',
    'voice-mute-btn': 'mic', 'voice-cam-btn': 'camera', 'voice-screen-btn': 'screen',
    'search-btn': 'search',
  };
  for (const id in iconMap) { const el = document.getElementById(id); if (el && !el.innerHTML.trim()) el.innerHTML = icon(iconMap[id], 18); }

  bind('login-btn', 'click', doLogin);
  bind('login-password', 'keydown', e => { if (e.key === 'Enter') doLogin(); });
  bind('login-username', 'keydown', e => { if (e.key === 'Enter') document.getElementById('login-password').focus(); });
  bind('logout-btn', 'click', doLogout);
  bind('settings-btn', 'click', openSettings);
  bind('settings-close', 'click', closeSettings);
  bind('profile-btn', 'click', openProfile);
  bind('profile-save', 'click', saveProfileData);
  bind('profile-cancel', 'click', () => document.getElementById('profile-modal').classList.add('hidden'));
  bind('change-av-btn', 'click', () => document.getElementById('av-input').click());
  bind('av-input', 'change', e => {
    const file = e.target.files[0]; if (!file) return; e.target.value = '';
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas'); canvas.width = 128; canvas.height = 128;
        canvas.getContext('2d').drawImage(img, 0, 0, 128, 128);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        saveAvatar(dataUrl);
        applyAvatar(document.getElementById('profile-av'), dataUrl, me);
        applyAvatar(document.getElementById('user-avatar'), dataUrl, me);
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
  bind('file-viewer-close', 'click', () => document.getElementById('file-viewer-modal').classList.add('hidden'));
  bind('file-scan-btn', 'click', () => { const name = document.getElementById('file-viewer-name').textContent; const fid = document.getElementById('file-viewer-modal').dataset.fileId; if (fid) scanFile(fid, name); });

  bind('dm-btn', 'click', () => {
    const fl = getFriendList();
    if (!fl.length) { document.getElementById('add-friend-modal').classList.remove('hidden'); document.getElementById('friend-input').focus(); return; }
    activeView = { type: 'dm', target: fl[0] };
    activeThread = null; closeThreadPanel();
    renderGuilds(); renderChannels(); openChat();
  });

  bind('add-guild-btn', 'click', () => {
    document.getElementById('add-guild-modal').classList.remove('hidden');
    document.getElementById('guild-name-input').value = '';
    document.getElementById('guild-code-input').value = '';
  });

  bind('tab-create', 'click', () => { document.getElementById('tab-create').classList.add('active'); document.getElementById('tab-join').classList.remove('active'); document.getElementById('create-form').classList.remove('hidden'); document.getElementById('join-form').classList.add('hidden'); });
  bind('tab-join', 'click', () => { document.getElementById('tab-join').classList.add('active'); document.getElementById('tab-create').classList.remove('active'); document.getElementById('join-form').classList.remove('hidden'); document.getElementById('create-form').classList.add('hidden'); });
  bind('create-confirm', 'click', createGroup);
  bind('create-cancel', 'click', () => document.getElementById('add-guild-modal').classList.add('hidden'));
  bind('join-confirm', 'click', joinGroup);
  bind('join-cancel', 'click', () => document.getElementById('add-guild-modal').classList.add('hidden'));
  bind('guild-name-input', 'keydown', e => { if (e.key === 'Enter') createGroup(); });
  bind('guild-code-input', 'keydown', e => { if (e.key === 'Enter') joinGroup(); });

  bind('add-friend-confirm', 'click', addFriend);
  bind('add-friend-cancel', 'click', () => document.getElementById('add-friend-modal').classList.add('hidden'));
  bind('friend-input', 'keydown', e => { if (e.key === 'Enter') addFriend(); });
  bind('accept-friend-btn', 'click', acceptFriend);
  bind('reject-friend-btn', 'click', rejectFriend);

  bind('tab-text-ch', 'click', () => { document.getElementById('tab-text-ch').classList.add('active'); document.getElementById('tab-voice-ch').classList.remove('active'); });
  bind('tab-voice-ch', 'click', () => { document.getElementById('tab-voice-ch').classList.add('active'); document.getElementById('tab-text-ch').classList.remove('active'); });
  bind('channel-confirm', 'click', () => addChannel(document.getElementById('tab-text-ch').classList.contains('active') ? 'text' : 'voice'));
  bind('channel-cancel', 'click', () => document.getElementById('add-channel-modal').classList.add('hidden'));
  bind('channel-name-input', 'keydown', e => { if (e.key === 'Enter') addChannel(document.getElementById('tab-text-ch').classList.contains('active') ? 'text' : 'voice'); });

  bind('copy-code-btn', 'click', () => {
    const code = document.getElementById('group-code').textContent;
    navigator.clipboard.writeText(code).then(() => {
      const b = document.getElementById('copy-code-btn'); const o = b.textContent;
      b.textContent = '✅ Скопировано!'; setTimeout(() => { b.textContent = o; }, 1500);
    });
  });
  bind('leave-group-btn', 'click', () => { if (activeView?.type === 'group') leaveGroup(activeView.target); });
  bind('group-info-close', 'click', () => document.getElementById('group-info-modal').classList.add('hidden'));

  bind('send-btn', 'click', sendMsg);
  bind('msg-input', 'keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMsg(); } });
  bind('msg-input', 'input', onInputTyping);
  bind('attach-btn', 'click', () => document.getElementById('file-input').click());
  bind('folder-btn', 'click', () => document.getElementById('folder-input').click());
  bind('file-input', 'change', e => { if (e.target.files.length) { sendFiles(e.target.files); e.target.value = ''; } });
  bind('folder-input', 'change', e => { if (e.target.files.length) { sendFiles(e.target.files); e.target.value = ''; } });
  bind('emoji-btn', 'click', toggleEmoji);
  bind('search-btn', 'click', toggleSearch);
  bind('search-input', 'input', doSearch);
  bind('search-close', 'click', toggleSearch);
  bind('cancel-reply-btn', 'click', clearReply);
  bind('close-thread-btn', 'click', closeThreadPanel);
  bind('thread-send-btn', 'click', sendThreadMsg);
  bind('thread-input', 'keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendThreadMsg(); } });

  bind('bg-btn', 'click', () => {
    const key = viewKey(); if (!key) { showToast('Чат', 'Сначала выберите чат', 'ℹ'); return; }
    const existing = getBg(key);
    const choice = confirm(existing ? 'Фон уже задан.\nОК — выбрать новый фон\nОтмена — сбросить фон' : 'Выбрать изображение фона для этого чата?');
    if (choice) document.getElementById('bg-input').click();
    else if (existing) { setBg(key, null); showToast('Фон сброшен', 'Чат вернулся к стандартному', '✅'); }
  });
  bind('bg-input', 'change', e => {
    const file = e.target.files[0]; if (!file) return; e.target.value = '';
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const max = 1600; let w = img.width, h = img.height;
        if (w > max || h > max) { const r = Math.min(max / w, max / h); w = Math.round(w * r); h = Math.round(h * r); }
        canvas.width = w; canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
        setBg(viewKey(), dataUrl);
        showToast('Фон установлен', 'Кастомный фон применён', '🎨');
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });

  bind('call-voice-btn', 'click', () => { if (activeView?.type === 'group') startGroupCall(false); else startCall(false); });
  bind('call-video-btn', 'click', () => { if (activeView?.type === 'group') startGroupCall(true); else startCall(true); });
  bind('call-minimize-btn', 'click', minimizeCall);
  bind('call-mini-expand', 'click', expandCall);
  bind('call-mini-mute', 'click', toggleMute);
  bind('call-mini-hangup', 'click', () => { if (call?.type === 'voice') leaveVoice(); else endCall(); });
  bind('accept-call-btn', 'click', () => { if (pendingGroupCall) acceptGroupCall(); else acceptCall(); });
  bind('reject-call-btn', 'click', rejectCall);
  bind('mute-btn', 'click', toggleMute);
  bind('deafen-btn', 'click', toggleDeafen);
  bind('cam-btn', 'click', toggleCam);
  bind('screen-btn', 'click', toggleScreen);
  bind('hangup-btn', 'click', () => { if (call?.type === 'voice') leaveVoice(); else endCall(); });

  bind('voice-leave-btn', 'click', leaveVoice);
  bind('voice-mute-btn', 'click', toggleMute);
  bind('voice-cam-btn', 'click', toggleCam);
  bind('voice-screen-btn', 'click', toggleScreen);

  bind('screen-cancel', 'click', () => { document.getElementById('screen-picker').classList.add('hidden'); window.electronAPI.cancelScreenSource(); });

  // Settings
  bind('set-audio-in', 'change', e => { settings.audioInput = e.target.value; saveSettings(); });
  bind('set-video-in', 'change', e => { settings.videoInput = e.target.value; saveSettings(); });
  bind('set-audio-out', 'change', e => { settings.audioOutput = e.target.value; saveSettings(); applyVol(); });
  bind('set-out-vol', 'input', e => { settings.outputVolume = parseInt(e.target.value); document.getElementById('out-vol-val').textContent = settings.outputVolume + '%'; saveSettings(); applyVol(); });
  bind('set-mic-gain', 'input', e => { settings.micGain = parseInt(e.target.value); document.getElementById('mic-gain-val').textContent = settings.micGain + '%'; saveSettings(); if (micGain) micGain.gain.value = settings.micGain / 100; });
  bind('toggle-notif', 'click', () => { settings.notifications = !settings.notifications; document.getElementById('toggle-notif').classList.toggle('on', settings.notifications); saveSettings(); if (settings.notifications && Notification?.permission === 'default') Notification.requestPermission(); });
  bind('toggle-sound', 'click', () => { settings.sounds = !settings.sounds; document.getElementById('toggle-sound').classList.toggle('on', settings.sounds); saveSettings(); });
  bind('toggle-noise', 'click', () => { settings.noiseSuppression = !settings.noiseSuppression; document.getElementById('toggle-noise').classList.toggle('on', settings.noiseSuppression); saveSettings(); noiseGateEnabled = settings.noiseSuppression; if (!noiseGateEnabled && noiseGateNode) noiseGateNode.gain.value = 1; });
  bind('set-noise-thresh', 'input', e => { settings.noiseThresh = parseInt(e.target.value); document.getElementById('noise-thresh-val').textContent = settings.noiseThresh; saveSettings(); noiseGateThresh = settings.noiseThresh; });
  bind('mic-test-btn', 'click', () => { if (micTesting) stopMicTest(); else startMicTest(); });
  bind('set-screen-res', 'change', e => { settings.screenRes = e.target.value; saveSettings(); });
  bind('set-screen-fps', 'change', e => { settings.screenFps = e.target.value; saveSettings(); });
  bind('theme-dark-btn', 'click', () => { setTheme('dark'); document.getElementById('theme-dark-btn').classList.add('active'); document.getElementById('theme-light-btn').classList.remove('active'); });
  bind('theme-light-btn', 'click', () => { setTheme('light'); document.getElementById('theme-light-btn').classList.add('active'); document.getElementById('theme-dark-btn').classList.remove('active'); });
  bind('set-scale', 'change', e => { setScalePref(e.target.value); });

  // Context menu
  bind('ctx-vol-slider', 'input', e => {
    const p = document.getElementById('user-context-menu').dataset.peerId;
    if (!p) return;
    const vol = parseInt(e.target.value);
    userVolumes[p] = vol;
    document.getElementById('ctx-vol-val').textContent = vol + '%';
    applyUserVolume(p);
  });
  bind('ctx-mute-user-btn', 'click', () => {
    const p = document.getElementById('user-context-menu').dataset.peerId;
    if (!p) return;
    userMuted[p] = !userMuted[p];
    const btn = document.getElementById('ctx-mute-user-btn');
    btn.classList.toggle('active', userMuted[p]);
    btn.textContent = userMuted[p] ? '🔊 Включить звук' : '🔇 Заглушить для себя';
    applyUserVolume(p);
  });
  bind('ctx-dm-btn', 'click', () => {
    const menu = document.getElementById('user-context-menu');
    const u = menu.dataset.username; if (!u) return;
    hideContextMenu();
    if (!getFriendList().includes(u)) { const fl = getFriendList(); fl.push(u); saveFriendList(fl); if (!friends[u]) friends[u] = { conn: null, status: 'offline', files: {}, messages: getDmMsgs(u), unread: 0 }; }
    const dmBtn = document.getElementById('dm-btn');
    if (dmBtn) dmBtn.click();
    selectDm(u);
  });
  bind('ctx-addfriend-btn', 'click', () => {
    const menu = document.getElementById('user-context-menu');
    const u = menu.dataset.username; if (!u || u === me) { hideContextMenu(); return; }
    if (getFriendList().includes(u)) { showToast('Уже в друзьях', u + ' уже в списке', 'ℹ'); hideContextMenu(); return; }
    connectTo(u);
    setTimeout(() => {
      if (friends[u]?.conn?.open) { friends[u].conn.send({ type: 'friend-req', from: me }); showToast('Запрос отправлен', 'Ожидание ответа от ' + u, '📨'); }
      else { const fl = getFriendList(); fl.push(u); saveFriendList(fl); if (!friends[u]) friends[u] = { conn: null, status: 'offline', files: {}, messages: getDmMsgs(u), unread: 0 }; showToast('Добавлен', u + ' добавлен (не в сети)', '✅'); renderChannels(); }
    }, 2000);
    hideContextMenu();
  });
  bind('ctx-nudge-quick-btn', 'click', () => {
    const menu = document.getElementById('user-context-menu');
    const u = menu.dataset.username; if (!u) return;
    nudgeUser(u, '');
    hideContextMenu();
  });
  bind('ctx-nudge-btn', 'click', () => {
    const menu = document.getElementById('user-context-menu');
    const u = menu.dataset.username; if (!u) return;
    const inp = document.getElementById('ctx-nudge-input');
    nudgeUser(u, inp.value.trim());
    inp.value = '';
    hideContextMenu();
  });
  bind('ctx-nudge-input', 'keydown', e => { if (e.key === 'Enter') { document.getElementById('ctx-nudge-btn').click(); } });

  // Global
  document.addEventListener('click', e => {
    const p = document.getElementById('emoji-picker'), eb = document.getElementById('emoji-btn');
    if (!p.classList.contains('hidden') && !p.contains(e.target) && e.target !== eb) p.classList.add('hidden');
    const ctx = document.getElementById('user-context-menu');
    if (!ctx.classList.contains('hidden') && !ctx.contains(e.target)) hideContextMenu();
    const rp = document.getElementById('reaction-picker');
    if (rp && !rp.classList.contains('hidden') && !rp.contains(e.target) && !e.target.classList.contains('react-btn')) rp.classList.add('hidden');
    const gm = document.getElementById('guild-menu');
    if (gm && !gm.classList.contains('hidden') && !gm.contains(e.target)) gm.classList.add('hidden');
    const sm = document.getElementById('self-call-menu');
    if (sm && !sm.classList.contains('hidden') && !sm.contains(e.target)) sm.classList.add('hidden');
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (!document.getElementById('call-overlay').classList.contains('hidden')) { if (call?.type === 'voice') leaveVoice(); else endCall(); return; }
    if (!document.getElementById('search-bar').classList.contains('hidden')) { toggleSearch(); return; }
    for (const id of ['add-friend-modal', 'friend-req-modal', 'add-guild-modal', 'add-channel-modal', 'group-info-modal', 'incoming-call-modal', 'settings-modal', 'profile-modal', 'file-viewer-modal']) {
      const m = document.getElementById(id);
      if (!m.classList.contains('hidden')) { m.classList.add('hidden'); return; }
    }
    if (!document.getElementById('user-context-menu').classList.contains('hidden')) { hideContextMenu(); return; }
    if (!document.getElementById('screen-picker').classList.contains('hidden')) { document.getElementById('screen-picker').classList.add('hidden'); window.electronAPI.cancelScreenSource(); return; }
    if (activeThread) { closeThreadPanel(); return; }
  });
}

// ===== Init =====
function init() {
  setupEvents();
  setupScreenPicker();
  setupDragDrop();
  setTheme(getTheme());
  applyAccent(getAccent());
  document.addEventListener('pointerdown', unlockAudio, { once: true });
  document.addEventListener('keydown', unlockAudio, { once: true });
  updateAppScale();
  window.addEventListener('resize', updateAppScale);
  window.addEventListener('focus', () => { winFocused = true; if (window.electronAPI?.flashFrame) window.electronAPI.flashFrame(false); });
  window.addEventListener('blur', () => { winFocused = false; });
  const saved = localStorage.getItem('pz_current_user');
  const remember = load('pz_remember', null);
  if (remember && remember.user && remember.pass) {
    document.getElementById('login-username').value = remember.user;
    document.getElementById('login-password').value = remember.pass;
    document.getElementById('remember-me').checked = true;
    doLogin();
  } else if (saved && saved !== 'null') {
    document.getElementById('login-username').value = saved;
    document.getElementById('login-password').focus();
  } else {
    document.getElementById('login-username').focus();
  }
}

init();
