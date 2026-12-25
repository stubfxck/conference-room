import { deriveRoomKeys, randomToken } from './crypto.js';
import { Channel } from './channel.js';
import { Mesh } from './mesh.js';
import { LocalMedia } from './media.js';
import { Recorder } from './record.js';
import { createTranscriber } from './transcribe.js';
import { SILENCE, VOICE, meter as createMeter, findAudible, wake } from './mic.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const store = {
  get: (k, s = localStorage) => { try { return JSON.parse(s.getItem(k)); } catch { return null; } },
  set: (k, v, s = localStorage) => { try { s.setItem(k, JSON.stringify(v)); } catch { } },
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}
function paint(id, name, label, pressed) {
  const button = $(id);
  button.querySelector('use').setAttribute('href', `#i-${name}`);
  button.title = label;
  button.setAttribute('aria-label', label);
  if (pressed !== undefined) button.setAttribute('aria-pressed', pressed);
}
const MOBILE = matchMedia('(pointer: coarse)').matches;
const clock = (at) => new Date(at).toLocaleTimeString('ru-RU');

const params = new URLSearchParams(location.hash.slice(1));
const roomId = params.get('r');
const secret = params.get('k');
const title = (params.get('t') || 'Совещание').slice(0, 80);

const S = {
  name: '', host: false, settings: null, joined: false, over: false,
  peers: new Map(), lines: [], recordings: [], unsaved: false,
  channel: null, mesh: null, recorder: null, transcriber: null, transcriberKey: '', retry: 0,
};
let audioContext;
const media = new LocalMedia(onLocalChange);
const micState = (on, blocked) => (blocked ? 'blocked' : on ? 'on' : 'muted');
const MIC_NOTE = { on: '', muted: ' (без звука)', blocked: ' (нет доступа к микрофону)' };
function markMic(node, state) {
  node.classList.toggle('muted', state === 'muted');
  node.classList.toggle('blocked', state === 'blocked');
}

function toast(text) {
  const p = el('p', { textContent: text });
  $('toasts').append(p);
  setTimeout(() => p.remove(), 5000);
}

function show(id) {
  for (const view of ['create', 'lobby', 'room', 'after']) $(view).hidden = view !== id;
}

function initCreate() {
  show('create');
  $('createForm').onsubmit = (e) => {
    e.preventDefault();
    const f = e.target.elements;
    const id = randomToken(16);
    store.set(`cr:host:${id}`, {
      token: randomToken(24),
      settings: { record: f.record.checked, transcribe: f.transcribe.checked },
    });
    const hash = new URLSearchParams({ r: id, k: randomToken(32), t: f.title.value.trim() || 'Совещание' });
    location.hash = hash.toString();
    location.reload();
  };
}

async function renderDevices() {
  const current = {
    audioinput: media.sound.mic || '',
    videoinput: media.video?.getSettings().deviceId || media.view.cam,
    audiooutput: media.sound.speaker || 'default',
  };
  for (const select of document.querySelectorAll('.device')) {
    const { kind } = select.dataset;
    const list = await media.devices(kind);
    if (kind === 'audioinput' && list.length) {
      const auto = !media.sound.mic && media.micLabel ? `Автоматически: ${media.micLabel}` : 'Автоматически';
      list.unshift({ deviceId: '', label: auto });
    }
    const signature = list.map((d) => d.deviceId + d.label).join('|');
    if (select.dataset.signature !== signature) {
      select.dataset.signature = signature;
      select.replaceChildren(...list.map((d) => el('option', { value: d.deviceId, textContent: d.label })));
    }
    if (list.some((d) => d.deviceId === current[kind])) select.value = current[kind];
    if (select.closest('#joinForm')) select.hidden = list.length < 3;
    else select.closest('label').hidden = !list.length || (kind === 'audiooutput' && !HTMLMediaElement.prototype.setSinkId);
  }
}
$('joinForm').querySelector('.device').onchange = (e) => device(() => media.setSound({ mic: e.target.value }));
navigator.mediaDevices?.addEventListener('devicechange', () => renderDevices());

const mirrored = () => media.view.mirror && media.view.facing === 'user';

function renderPreview() {
  renderDevices();
  $('preview').parentElement.classList.toggle('mine', mirrored());
  const video = media.video;
  $('preview').srcObject = video ? media.stream : null;
  $('preview').toggleAttribute('data-on', !!video);
  paint('preMic', media.micOn ? 'mic' : 'mic-off', media.micOn ? 'Выключить микрофон' : 'Включить микрофон', media.micOn);
  paint('preCam', media.camOn ? 'cam' : 'cam-off', media.camOn ? 'Выключить камеру' : 'Включить камеру', media.camOn);
  markMic($('preview').parentElement, micState(media.micOn, media.micBlocked));
  $('previewMonogram').textContent = initials($('joinForm').elements.name.value);
}

async function device(action) {
  try {
    await action();
  } catch (err) {
    if (err.name === 'NotAllowedError') toast('Браузер не дал доступ. Разрешите его в адресной строке и попробуйте снова.');
    else if (err.name === 'NotFoundError') toast('Устройство не найдено.');
    else toast(`Не удалось включить устройство: ${err.message}`);
  }
}

async function initLobby() {
  show('lobby');
  $('lobbyTitle').textContent = title;
  document.title = `${title} · Conference Room`;
  const input = $('joinForm').elements.name;
  input.value = store.get('cr:name') || '';
  input.oninput = renderPreview;
  renderPreview();

  if (!window.isSecureContext || !window.crypto?.subtle) {
    $('lobbyError').textContent = 'Нужен защищённый адрес (https или localhost), иначе браузер не даст ни камеру, ни шифрование.';
    $('joinForm').querySelector('button').disabled = true;
    return;
  }
  let keys;
  try {
    keys = await deriveRoomKeys(roomId, secret);
  } catch {
    $('lobbyError').textContent = 'Ссылка повреждена. Попросите прислать приглашение ещё раз.';
    $('joinForm').querySelector('button').disabled = true;
    return;
  }
  $('preMic').onclick = () => device(() => media.toggleMic());
  $('preCam').onclick = () => device(() => media.toggleCam());
  $('joinForm').onsubmit = (e) => {
    e.preventDefault();
    S.name = input.value.trim();
    if (!S.name) return;
    store.set('cr:name', S.name);
    audioContext = new AudioContext();
    $('lobbyError').textContent = '';
    connect(keys);
  };
}

function connect(keys) {
  const mine = store.get(`cr:host:${roomId}`);
  const hello = mine ? { hostToken: mine.token, create: mine.settings } : {};
  S.channel = new Channel({
    roomId, keys, hello,
    onEvent: (msg) => onServer(msg, keys),
    onMessage: onPeer,
    onClose: () => lost(keys),
  });
}

function lost(keys) {
  if (S.over) return;
  if (!S.joined) { $('lobbyError').textContent ||= 'Нет связи с сервером. Попробуйте ещё раз.'; return; }
  S.mesh?.close();
  S.peers.clear();
  $('sigNet').textContent = 'Связь прервана, восстанавливаем…';
  render();
  S.timer = setTimeout(() => connect(keys), Math.min(10_000, 500 * 2 ** S.retry++));
}

const ERRORS = {
  'no-room': 'Кабинет ещё не открыт или уже закрыт. Войти в него первым может только создатель.',
  'bad-key': 'Ключ в ссылке не подходит к этому кабинету.',
  locked: 'Двери закрыты: создатель не принимает новых участников.',
  full: 'Свободных мест нет.',
  'too-many': 'Слишком много подключений с вашего адреса.',
  'server-full': 'Сервер переполнен, попробуйте позже.',
  'bad-request': 'Сервер не понял запрос. Обновите страницу.',
};

function onServer(msg, keys) {
  if (msg.t === 'joined') return onJoined(msg);
  if (msg.t === 'peer-join') {
    addPeer(msg, true);
    sendState(msg.id);
    return render();
  }
  if (msg.t === 'peer-left') {
    const peer = S.peers.get(msg.id);
    if (peer?.name) toast(`${peer.name} покидает кабинет`);
    S.peers.delete(msg.id);
    S.mesh.remove(msg.id);
    return render();
  }
  if (msg.t === 'settings') return applySettings(msg.settings);
  if (msg.t === 'kicked') return finish('Создатель завершил ваше участие.');
  if (msg.t === 'error') {
    if (S.joined && ['no-room', 'locked', 'full'].includes(msg.code) && S.retry < 12) return;
    if (S.joined) return finish(ERRORS[msg.code] || 'Связь с кабинетом потеряна.');
    $('lobbyError').textContent = ERRORS[msg.code] || 'Не удалось войти.';
    S.channel.close();
  }
}

function addPeer({ id, host }, initiator) {
  S.peers.set(id, { id, host, name: '', mic: false, blocked: false, cam: false, screen: null });
  S.mesh.add(id, initiator);
  watchLink(S.peers.get(id));
}

function withRelay({ ice, relay }) {
  if (!relay) return ice;
  const host = relay.host || `${location.hostname}:${location.port || (location.protocol === 'https:' ? 443 : 80)}`;
  const urls = [`turn:${host}?transport=udp`, `turn:${host}?transport=tcp`];
  return [...ice, { urls, username: relay.username, credential: relay.credential }];
}

function onJoined(msg) {
  const first = !S.joined;
  S.joined = true;
  S.retry = 0;
  S.host = msg.host;
  S.settings = null;
  S.peers.clear();
  S.mesh = new Mesh({
    selfId: msg.id, ice: withRelay(msg), hide: msg.hide, local: media, onChange: render,
    send: (payload, to) => S.channel.send(payload, to),
  });
  if (first) enterRoom();
  $('sigNet').textContent = 'Зашифровано';
  msg.peers.forEach((p) => addPeer(p, false));
  applySettings(msg.settings);
  sendState();
}

function enterRoom() {
  const saved = store.get(`cr:lines:${roomId}`, sessionStorage);
  if (saved) saved.forEach((line) => addLine(line, false));
  $('doors').classList.add('go');
  $('doors').onanimationend = (e) => { if (e.target === $('doors').lastElementChild) $('doors').classList.remove('go'); };
  show('room');
  $('roomTitle').textContent = title;
  S.meter = setInterval(meter, 160);
  keepAwake();
}

async function keepAwake() {
  if (!S.joined || S.over || document.visibilityState !== 'visible') return;
  S.wakeLock = await navigator.wakeLock?.request('screen').catch(() => null);
}

function resumeSound() {
  wake();
  if (audioContext?.state !== 'running') audioContext?.resume();
  for (const t of tiles.values()) if (t.sound?.srcObject && t.sound.paused) t.sound.play().catch(() => {});
}
addEventListener('pointerdown', resumeSound);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  resumeSound();
  keepAwake();
});

const sendState = (to = null) => S.channel?.id && S.channel.send({
  type: 'state', name: S.name, mic: media.micOn, blocked: media.micBlocked, cam: media.camOn, screen: media.screen?.id ?? null,
}, to);

function onPeer(from, msg) {
  const peer = S.peers.get(from);
  if (!peer || !msg) return;
  if (msg.type === 'sdp' || msg.type === 'ice') return S.mesh.signal(from, msg);
  if (msg.type === 'state') {
    if (!peer.name) toast(`${String(msg.name).slice(0, 40)} в кабинете`);
    Object.assign(peer, {
      name: String(msg.name).slice(0, 40), mic: !!msg.mic, blocked: !!msg.blocked, cam: !!msg.cam,
      screen: typeof msg.screen === 'string' ? msg.screen : null,
    });
    return render();
  }
  if (typeof msg.text !== 'string') return;
  if (msg.type === 'chat' && (S.settings.chat || peer.host)) {
    addChat(peer.name || 'Участник', msg.text.slice(0, 2000));
    if ($('room').classList.contains('no-side')) {
      $('panel').classList.add('unread');
      toast(`Сообщение от ${peer.name || 'участника'}`);
    }
  }
  if (msg.type === 'line' && S.settings.transcribe) {
    addLine({ name: peer.name || 'Участник', text: msg.text.slice(0, 2000), at: Number(msg.at) || Date.now() });
  }
}

function applySettings(settings) {
  const before = S.settings;
  S.settings = settings;
  if (S.host) {
    const mine = store.get(`cr:host:${roomId}`);
    if (mine) store.set(`cr:host:${roomId}`, { ...mine, settings });
  }
  if (settings.record && !before?.record) toast('Разговор записывается');
  if (settings.transcribe && !before?.transcribe) {
    toast(settings.engine === 'browser'
      ? 'Ведётся протокол. Ваш голос обрабатывает служба распознавания браузера.'
      : 'Ведётся протокол. Расшифровка идёт на устройствах участников.');
  }
  if (!settings.screen && !S.host) media.stopScreen();

  const form = $('rules');
  form.hidden = !S.host;
  for (const field of form.elements) {
    if (!field.name) continue;
    if (field.type === 'checkbox') field.checked = settings[field.name];
    else field.value = settings[field.name];
  }
  render();
}

$('rules').onchange = () => {
  const next = {};
  for (const f of $('rules').elements) {
    if (f.name) next[f.name] = f.type === 'checkbox' ? f.checked : f.type === 'number' ? Number(f.value) : f.value;
  }
  S.channel.raw({ t: 'settings', settings: next });
};
$('rules').onsubmit = (e) => e.preventDefault();

function initials(name) {
  return name.trim().split(/\s+/).slice(0, 2).map((w) => w[0] || '').join('').toUpperCase() || '?';
}

const tiles = new Map();

function tile(key, parent, { stream, name, note = '', video, mine, screen, mic, volume = 1 }) {
  let t = tiles.get(key);
  if (!t) {
    const node = el('figure', { className: 'portrait' });
    const player = el('video', { autoplay: true, playsInline: true, muted: true });
    const mono = el('span', { className: 'monogram' });
    const caption = el('figcaption');
    node.append(player, mono, caption);
    const sound = mine ? null : el('audio', { autoplay: true });
    if (sound) node.append(sound);
    t = { node, player, sound, mono, caption, heard: '' };
    tiles.set(key, t);
    parent.append(node);
  }
  t.node.classList.toggle('mine', !!mine && mirrored());
  if (t.sound) playSound(t, stream, volume);
  markMic(t.node, mic);
  t.player.classList.toggle('screen', !!screen);
  t.player.classList.toggle('off', !video);
  if (t.player.srcObject !== stream) t.player.srcObject = stream;
  if (stream && t.player.paused) t.player.play().catch(unblockSound);
  if (t.caption.textContent !== name + note) t.caption.textContent = name + note;
  t.mono.textContent = initials(name);
  return key;
}

function release(t) {
  t.player.srcObject = null;
  if (t.sound) t.sound.srcObject = null;
}

function playSound(t, stream, volume) {
  const tracks = stream?.getAudioTracks() || [];
  const ids = tracks.map((track) => track.id).join();
  if (t.heard !== ids) {
    t.heard = ids;
    t.sound.srcObject = tracks.length ? new MediaStream(tracks) : null;
  }
  t.sound.volume = volume;
  const sink = media.sound.speaker === 'default' ? '' : media.sound.speaker;
  if (t.sound.setSinkId && t.sound.sinkId !== sink) t.sound.setSinkId(sink).catch(() => {});
  if (ids && t.sound.paused) t.sound.play().catch(unblockSound);
}

let soundBlocked = false;

function unblockSound(err) {
  if (err.name !== 'NotAllowedError' || soundBlocked) return;
  soundBlocked = true;
  toast('Браузер заблокировал звук. Нажмите в любом месте страницы.');
  addEventListener('pointerdown', () => {
    soundBlocked = false;
    audioContext.resume();
    for (const t of tiles.values()) {
      t.player.play().catch(() => {});
      t.sound?.play().catch(() => {});
    }
  }, { once: true });
}

function linkNote(peer) {
  const state = S.mesh.peers.get(peer.id)?.pc.connectionState;
  if (state === 'connected') {
    peer.warned = false;
    return '';
  }
  if (state !== 'failed' && state !== 'disconnected') return ' · соединяется…';
  return ' · нет связи';
}

function watchLink(peer) {
  clearTimeout(peer.timer);
  peer.timer = setTimeout(() => {
    if (S.over || S.peers.get(peer.id) !== peer || S.mesh.peers.get(peer.id)?.pc.connectionState === 'connected') return;
    toast(`Нет прямой связи с участником ${peer.name || ''}: звук и видео не проходят. Проверьте, что порт сервера доступен по TCP и UDP.`);
  }, 15_000);
}

function render() {
  if (!S.joined || S.over || !S.settings) return;
  const used = new Set();
  const stage = $('tiles');
  const screens = $('screens');

  const mine = micState(media.micOn, media.micBlocked);
  used.add(tile('me', stage, {
    stream: media.stream, mine: true, video: media.camOn, mic: mine,
    name: S.name, note: MIC_NOTE[mine],
  }));
  if (media.screen) {
    used.add(tile('me:screen', screens, { stream: media.screen, mine: true, screen: true, video: true, name: 'Ваш экран' }));
  }

  for (const peer of S.peers.values()) {
    const streams = S.mesh.peers.get(peer.id)?.streams || new Map();
    const main = [...streams.values()].find((s) => s.id !== peer.screen) || null;
    const name = peer.name || 'Входит…';
    const state = peer.name ? micState(peer.mic, peer.blocked) : 'on';
    used.add(tile(peer.id, stage, {
      stream: main, video: peer.cam && !!main?.getVideoTracks().length, mic: state, volume: peer.volume,
      name, note: MIC_NOTE[state] + linkNote(peer),
    }));
    const shared = peer.screen && streams.get(peer.screen);
    if (shared && (S.settings.screen || peer.host)) {
      used.add(tile(`${peer.id}:screen`, screens, { volume: peer.volume, stream: shared, screen: true, video: true, name: `Экран: ${name}` }));
    }
  }

  for (const [key, t] of tiles) {
    if (!used.has(key)) { release(t); t.node.remove(); tiles.delete(key); }
  }
  const cols = Math.ceil(Math.sqrt(S.peers.size + 1));
  stage.style.setProperty('--cols', cols);
  stage.style.setProperty('--rows', Math.ceil((S.peers.size + 1) / cols));
  const narrow = S.peers.size > 1 ? 2 : 1;
  stage.style.setProperty('--narrow', narrow);
  stage.style.setProperty('--narrow-rows', Math.ceil((S.peers.size + 1) / narrow));

  renderControls();
  renderPeople();
  renderVolumes();
  renderDevices();
  reconcile();
}

function renderControls() {
  const { settings } = S;
  const toggle = (id, on, name, what) => {
    paint(id, on ? name : `${name}-off`, `${on ? 'Выключить' : 'Включить'} ${what}`, on);
    $(id).toggleAttribute('data-off', !on);
  };
  toggle('mic', media.micOn, 'mic', 'микрофон');
  $('mic').toggleAttribute('data-blocked', media.micBlocked);
  toggle('cam', media.camOn, 'cam', 'камеру');
  paint('screen', 'screen', media.screen ? 'Остановить показ' : 'Показать экран', !!media.screen);
  $('screen').parentElement.hidden = !navigator.mediaDevices.getDisplayMedia;
  $('screen').disabled = !settings.screen && !S.host;
  $('flip').hidden = !MOBILE || !media.camOn;
  $('sigRec').hidden = !settings.record;
  $('sigText').hidden = !settings.transcribe;
  if (!settings.transcribe) $('textStatus').textContent = '';
  const mayChat = settings.chat || S.host;
  $('chatInput').disabled = !mayChat;
  $('chatInput').placeholder = mayChat ? 'Сообщение' : 'Чат отключён создателем';
  $('saveMinutes').disabled = !S.lines.length || !(S.host || settings.share);
}

function renderVolumes() {
  const peers = [...S.peers.values()];
  const signature = peers.map((p) => p.id + p.name).join('|');
  if ($('volumes').dataset.signature === signature) return;
  $('volumes').dataset.signature = signature;
  $('volumes').replaceChildren(...peers.map((peer) => {
    const name = peer.name || 'Участник';
    const slider = el('input', { type: 'range', min: 0, max: 100, value: Math.round((peer.volume ?? 1) * 100), ariaLabel: `Громкость: ${name}` });
    slider.oninput = () => {
      peer.volume = Number(slider.value) / 100;
      render();
    };
    return el('label', {}, `Громкость: ${name}`, slider);
  }));
}

function renderPeople() {
  const row = (name, host, id) => {
    const li = el('li', {}, el('span', { textContent: host ? `${name}, создатель` : name }));
    if (S.host && id && !host) {
      const label = `Удалить: ${name}`;
      const button = el('button', { type: 'button', className: 'round ghost', title: label, ariaLabel: label, onclick: () => S.channel.raw({ t: 'kick', id }) }, icon('close'));
      li.append(button);
    }
    return li;
  };
  $('people').replaceChildren(
    row(`${S.name} (вы)`, S.host),
    ...[...S.peers.values()].map((p) => row(p.name || 'Входит…', p.host, p.id)),
  );
}

function audioTracks() {
  const tracks = [media.audio, ...(media.screen?.getAudioTracks() || [])];
  for (const peer of S.mesh?.peers.values() || []) {
    for (const stream of peer.streams.values()) tracks.push(...stream.getAudioTracks());
  }
  return tracks.filter(Boolean);
}

function reconcile() {
  const { settings } = S;
  if (S.host && settings.record && !S.recorder) {
    try { S.recorder = new Recorder(audioContext); S.unsaved = true; }
    catch { toast('Этот браузер не умеет записывать звук.'); }
  }
  if (S.recorder && !(S.host && settings.record)) stopRecording();
  S.recorder?.sync(audioTracks());

  const track = media.audio;
  const wanted = settings.transcribe && track && (settings.engine === 'local' || track.enabled);
  const key = wanted ? [settings.engine, settings.model, settings.lang, track.id].join('|') : '';
  if (key === S.transcriberKey) return;
  S.transcriber?.stop();
  S.transcriber = null;
  S.transcriberKey = key;
  if (!wanted) {
    $('textStatus').textContent = settings.transcribe ? 'Включите микрофон, чтобы ваши слова попали в протокол.' : '';
    return;
  }
  S.transcriber = createTranscriber({
    engine: settings.engine, model: settings.model, lang: settings.lang, track,
    onStatus: (text) => { $('textStatus').textContent = text; },
    onLine: (text, at) => {
      if (!text || S.over || !S.settings.transcribe) return;
      S.channel.send({ type: 'line', text, at });
      addLine({ name: S.name, text, at });
    },
  });
}

async function stopRecording() {
  const recorder = S.recorder;
  S.recorder = null;
  const result = await recorder.stop();
  if (!result.blob.size) return;
  const stamp = result.startedAt.toISOString().slice(0, 16).replace(/[:T]/g, '-');
  S.recordings.push({ url: URL.createObjectURL(result.blob), file: `zapis-${stamp}.${result.ext}`, at: result.startedAt });
  $('recordings').append(recordingItem(S.recordings.at(-1)));
  toast('Запись сохранена во вкладке участников');
}

const recordingItem = (r) => el('li', {}, el('a', {
  href: r.url, download: r.file,
}, icon('down'), `Запись от ${clock(r.at)}`));

function addChat(name, text) {
  append($('chatLog'), name, text, Date.now());
}

function addLine(line, persist = true) {
  S.lines.push(line);
  append($('minutesLog'), line.name, line.text, line.at);
  if (persist) {
    S.unsaved = true;
    store.set(`cr:lines:${roomId}`, S.lines, sessionStorage);
  }
  if (S.settings) $('saveMinutes').disabled = !(S.host || S.settings.share);
}

function append(log, name, text, at) {
  const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  log.append(el('li', {}, el('b', { textContent: name }), el('time', { textContent: clock(at) }), el('p', { textContent: text })));
  if (stick) log.scrollTop = log.scrollHeight;
}

function minutesText() {
  const lines = [...S.lines].sort((a, b) => a.at - b.at);
  const people = [...new Set([S.name, ...[...S.peers.values()].map((p) => p.name), ...lines.map((l) => l.name)])].filter(Boolean);
  return [
    `# Протокол: ${title}`, '',
    `Дата: ${new Date(lines[0]?.at || Date.now()).toLocaleDateString('ru-RU')}`,
    `Участники: ${people.join(', ')}`, '',
    ...lines.map((l) => `[${clock(l.at)}] ${l.name}: ${l.text}`), '',
  ].join('\n');
}

function saveMinutes() {
  const url = URL.createObjectURL(new Blob(['\ufeff', minutesText()], { type: 'text/markdown;charset=utf-8' }));
  el('a', { href: url, download: `protokol-${new Date().toISOString().slice(0, 10)}.md` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const meters = new Map();

function level(track) {
  if (!track || !track.enabled || track.readyState === 'ended') return 0;
  let m = meters.get(track.id);
  if (!m) meters.set(track.id, (m = createMeter(audioContext, track)));
  return m.read();
}

const loud = (track) => level(track) > VOICE;
let heard = { id: null, since: 0, done: false, warned: false, probing: false };

function checkOwnMic() {
  const track = media.raw;
  const now = performance.now();
  if (!track || !media.micOn || audioContext.state !== 'running') return void (heard.since = now);
  if (heard.id !== track.id) heard = { ...heard, id: track.id, since: now, done: false };
  if (heard.done || heard.probing) return;
  if (level(track) > SILENCE) return void (heard.done = true);
  const silent = now - heard.since;
  if (!media.sound.mic && !MOBILE && silent > 3000) return void switchToAudible(track);
  if (silent > 8000) warnSilent();
}

function warnSilent() {
  if (heard.warned) return;
  heard.warned = true;
  toast(`Не слышу микрофон «${media.micLabel}». Если вы говорите, выберите другой стрелкой рядом с кнопкой микрофона.`);
}

async function switchToAudible(track) {
  heard.probing = true;
  try {
    const id = await findAudible(audioContext, media.micId, media.constraints('audio'));
    if (S.over || media.raw !== track || media.sound.mic) return;
    if (id) {
      await media.useMic(id);
      toast(`Выбран микрофон «${media.micLabel}»: на нём слышен звук`);
    } else {
      warnSilent();
    }
  } catch (err) {
    console.warn(err);
  } finally {
    heard.probing = false;
    heard.since = performance.now();
  }
}

const spoke = new Map();

function speaking(key, now) {
  if (now) spoke.set(key, performance.now());
  tiles.get(key)?.node.classList.toggle('speaking', performance.now() - (spoke.get(key) ?? -1000) < 400);
}

function meter() {
  if (audioContext.state === 'suspended') audioContext.resume();
  if (!media.micOn) spoke.delete('me');
  checkOwnMic();
  speaking('me', loud(media.audio));
  for (const peer of S.peers.values()) {
    const tracks = [...(S.mesh.peers.get(peer.id)?.streams.values() || [])]
      .filter((s) => s.id !== peer.screen).flatMap((s) => s.getAudioTracks());
    if (peer.mic) speaking(peer.id, loud(tracks[0]));
    else { spoke.delete(peer.id); speaking(peer.id, false); }
  }
}

function onLocalChange() {
  if (!S.joined) return renderPreview();
  if (S.over) return;
  S.mesh.sync();
  sendState();
  render();
}

$('mic').onclick = () => device(() => media.toggleMic());
$('cam').onclick = () => device(() => media.toggleCam());
$('flip').onclick = () => device(() => media.flipCamera());
function openMenu(id) {
  for (const menu of document.querySelectorAll('.menu')) menu.hidden = menu.id !== id;
  for (const button of document.querySelectorAll('.more')) button.setAttribute('aria-expanded', button.dataset.menu === id);
  if (!id) return;
  for (const field of $(id).querySelectorAll('[data-field]')) {
    const value = media[field.dataset.field][field.name];
    if (field.type === 'checkbox') field.checked = value;
    else if (!field.classList.contains('device')) field.value = value;
  }
  renderDevices();
}
for (const button of document.querySelectorAll('.more')) {
  button.onclick = () => openMenu($(button.dataset.menu).hidden ? button.dataset.menu : null);
}
for (const menu of document.querySelectorAll('.menu')) {
  menu.onchange = ({ target: f }) => {
    const { field } = f.dataset;
    if (!field) return;
    const numeric = ['height', 'fps', 'camHeight'].includes(f.name);
    const value = f.type === 'checkbox' ? f.checked : numeric ? Number(f.value) : f.value;
    const apply = { sound: 'setSound', view: 'setView', cast: 'setCast' }[field];
    device(() => media[apply]({ [f.name]: value }));
  };
}
$('screen').onclick = () => {
  openMenu(null);
  device(async () => {
    try { await media.toggleScreen(); }
    catch (err) { if (err.name !== 'NotAllowedError') throw err; }
  });
};
addEventListener('pointerdown', (e) => { if (!e.target.closest('.menu, .more')) openMenu(null); });
addEventListener('keydown', (e) => { if (e.key === 'Escape') openMenu(null); });
$('panel').onclick = () => {
  const closed = $('room').classList.toggle('no-side');
  $('panel').classList.remove('unread');
  $('panel').setAttribute('aria-pressed', !closed);
};
$('leave').onclick = () => finish('Вы покинули кабинет.');
$('saveMinutes').onclick = saveMinutes;
$('again').onclick = () => location.reload();

for (const tab of document.querySelectorAll('[role=tab]')) {
  tab.onclick = () => {
    for (const t of document.querySelectorAll('[role=tab]')) t.setAttribute('aria-selected', t === tab);
    for (const p of document.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== tab.dataset.tab;
  };
}

$('chatForm').onsubmit = (e) => {
  e.preventDefault();
  const text = $('chatInput').value.trim();
  if (!text) return;
  S.channel.send({ type: 'chat', text });
  addChat(S.name, text);
  $('chatInput').value = '';
};

$('invite').onclick = async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    toast('Приглашение скопировано. Отправляйте его только тем, кого ждёте.');
  } catch {
    prompt('Скопируйте ссылку-приглашение:', location.href);
  }
};

async function finish(reason) {
  if (S.over) return;
  S.over = true;
  clearTimeout(S.timer);
  clearInterval(S.meter);
  if (S.recorder) await stopRecording();
  S.transcriber?.stop();
  S.channel.close();
  S.mesh.close();
  S.wakeLock?.release().catch(() => {});
  const mayKeep = S.host || S.settings?.share;
  media.stop();
  for (const t of tiles.values()) release(t);

  $('afterNote').textContent = reason;
  const items = S.recordings.map(recordingItem);
  if (S.lines.length && mayKeep) {
    items.push(el('li', {}, el('button', { type: 'button', onclick: saveMinutes }, 'Скачать протокол')));
  }
  if (!items.length) items.push(el('li', { textContent: 'Записей и протокола нет.' }));
  $('materials').replaceChildren(...items);
  if (!mayKeep) S.unsaved = false;
  show('after');
}

addEventListener('beforeunload', (e) => { if (S.host && S.unsaved) e.preventDefault(); });
addEventListener('hashchange', () => location.reload());

if (roomId && secret) initLobby();
else initCreate();
