import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { createApp } from '../server.js';

const { E2E_WAV, E2E_WHISPER, E2E_SHOTS, E2E_CHANNEL = 'msedge' } = process.env;
const app = createApp({ env: { STUN_URL: '' } });
app.server.listen(0, '127.0.0.1');
await once(app.server, 'listening');
const base = `http://localhost:${app.server.address().port}`;

const browser = await chromium.launch({
  channel: E2E_CHANNEL,
  args: [
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-gpu',
    '--autoplay-policy=no-user-gesture-required',
    ...(E2E_WAV ? [`--use-file-for-fake-audio-capture=${E2E_WAV}`] : []),
  ],
});
const errors = [];
const wire = [];
const step = (text) => console.log('✓', text);

async function person(name) {
  const context = await browser.newContext({ viewport: { width: 1360, height: 800 }, acceptDownloads: true });
  await context.grantPermissions(['camera', 'microphone']);
  const page = await context.newPage();
  await page.addInitScript(() => {
    const Native = window.RTCPeerConnection;
    window.pcs = [];
    window.RTCPeerConnection = class extends Native {
      constructor(config) { super(config); window.pcs.push(this); }
    };
  });
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${name}: ${m.text()}`); });
  page.on('websocket', (ws) => ws.on('framesent', (f) => wire.push(String(f.payload))));
  return page;
}

const shot = (page, name) => E2E_SHOTS && page.screenshot({ path: join(E2E_SHOTS, `${name}.png`) });
const playing = (page, selector, count) => page.waitForFunction(
  ([s, n]) => [...document.querySelectorAll(s)].filter((v) => v.videoWidth > 0 && !v.paused).length === n,
  [selector, count], { timeout: 20_000 });

const audible = (page) => page.waitForFunction(() => {
  const sound = document.querySelector('#tiles figure:nth-child(2) audio');
  return sound && !sound.paused && !sound.muted && sound.currentTime > 1;
}, null, { timeout: 20_000 });

async function enter(page, name, camera = true) {
  await page.fill('#joinForm input[name=name]', name);
  await page.click('#preMic');
  await page.waitForSelector('#preMic[aria-pressed=true]');
  if (camera) {
    await page.click('#preCam');
    await page.waitForSelector('#preview[data-on]');
  }
  await page.click('#joinForm button.primary');
  await page.waitForSelector('#room:not([hidden])');
}

try {
  const host = await person('создатель');
  await host.goto(base);
  await shot(host, '1-create');
  await host.fill('#createForm input[name=title]', 'Техническое задание');
  await host.click('#createForm summary');
  await host.check('#createForm input[name=record]');
  if (E2E_WHISPER) await host.check('#createForm input[name=transcribe]');
  await host.click('#createForm button.primary');
  await host.waitForSelector('#lobby:not([hidden])');
  const link = host.url();
  await enter(host, 'Анна Орлова');
  await host.waitForSelector('#sigRec:not([hidden])');

  const guest = await person('гость');
  await guest.goto(link);
  await guest.waitForSelector('#lobby:not([hidden])');
  await shot(guest, '2-lobby');
  await enter(guest, 'Борис Ветров');

  await playing(host, '#tiles video', 2);
  await playing(guest, '#tiles video', 2);
  step('видео идёт в обе стороны');
  for (const page of [host, guest]) {
    await page.waitForSelector('#tiles figure:nth-child(2).speaking');
    await audible(page);
  }
  step('звук собеседника доходит и проигрывается в обе стороны');
  for (const page of [host, guest]) {
    const sdp = await page.evaluate(() => window.pcs.map((pc) => pc.localDescription.sdp + pc.remoteDescription.sdp).join(''));
    const candidates = sdp.match(/a=candidate:.*/g);
    assert.ok(candidates.length && candidates.every((c) => c.includes('198.18.0.1') && c.includes('typ relay')), candidates.join('\n'));
  }
  step('участники видят только адрес ретранслятора, а не IP друг друга');
  const widths = await host.locator('#tiles figure').evaluateAll((list) => list.map((f) => f.offsetWidth));
  assert.ok(widths.every((w) => w > 180 && w <= 720), `размер камер: ${widths}`);
  await shot(host, '2b-two');
  await guest.waitForSelector('#sigRec:not([hidden])');
  assert.equal(await guest.locator('#rules').isVisible(), false);
  step('гость видит индикатор записи и не видит регламент');
  await host.click('#panel');

  await host.fill('#chatInput', 'секретная повестка');
  await host.click('#chatForm button');
  await guest.waitForSelector('#panel.unread');
  await guest.click('#panel');
  await guest.waitForSelector('#chatLog >> text=секретная повестка');
  await guest.fill('#chatInput', 'принято <img src=x onerror=alert(1)>');
  await guest.click('#chatForm button');
  await host.waitForSelector('#chatLog >> text=принято <img');
  assert.equal(await host.locator('#chatLog img').count(), 0);
  step('чат доставляется, разметка остаётся текстом');

  await guest.click('[data-menu=menu-cast]');
  await guest.selectOption('#menu-cast select[name=height]', '720');
  await guest.selectOption('#menu-cast select[name=fps]', '15');
  await guest.keyboard.press('Escape');
  await guest.click('#screen');
  await playing(host, '#screens video', 1);
  step('демонстрация экрана видна собеседнику');
  const screenParams = () => guest.evaluate(() => window.pcs[0].getSenders()
    .filter((s) => s.track?.kind === 'video').map((s) => ({ fps: s.getParameters().encodings[0].maxFramerate, height: s.track.getSettings().height })).at(-1));
  assert.equal((await screenParams()).fps, 15);
  assert.ok((await screenParams()).height <= 720);
  await guest.click('[data-menu=menu-cast]');
  await guest.selectOption('#menu-cast select[name=fps]', '5');
  await guest.waitForFunction(() => window.pcs[0].getSenders().some((s) => s.track?.kind === 'video' && s.getParameters().encodings[0].maxFramerate === 5));
  await shot(guest, '3b-cast');
  await guest.keyboard.press('Escape');
  step('качество и частота кадров трансляции настраиваются на ходу');
  await guest.waitForTimeout(1800);
  await shot(host, '3-screen');
  await guest.click('#screen');
  await host.waitForSelector('#screens video', { state: 'detached' });
  step('показ экрана останавливается');

  await guest.click('#cam');
  await host.waitForSelector('#tiles figure:nth-child(2) video.off', { state: 'attached' });
  await guest.click('#cam');
  await playing(host, '#tiles video:not(.off)', 2);
  step('камера выключается и включается снова');

  await host.click('[data-menu=menu-mic]');
  await host.locator('#volumes input').fill('40');
  await host.waitForFunction(() => document.querySelectorAll('#tiles audio')[0].volume === 0.4);
  await host.selectOption('#menu-mic select[name=mic]', { index: 2 });
  await guest.waitForSelector('#tiles figure:nth-child(2).speaking');
  await shot(host, '3c-sound');
  step('громкость участника и выбор микрофона работают из меню у кнопки');
  await host.click('[data-menu=menu-cam]');
  await host.selectOption('#menu-cam select[name=camHeight]', '720');
  await playing(guest, '#tiles video:not(.off)', 2);
  await guest.waitForFunction(() => document.querySelectorAll('#tiles video')[1].videoHeight > 360);
  await host.uncheck('#menu-cam input[name=mirror]');
  await host.waitForFunction(() => !document.querySelector('#tiles figure').classList.contains('mine'));
  await shot(host, '3d-cam');
  await host.keyboard.press('Escape');
  step('качество камеры и зеркало настраиваются');

  const wireText = wire.join('\n');
  for (const secret of ['секретная повестка', 'Анна Орлова', 'Борис', 'candidate', 'a=fingerprint']) {
    assert.ok(!wireText.includes(secret), `на сервер ушло открытым текстом: ${secret}`);
  }
  step('сервер получает только шифртекст (чат, имена, SDP)');

  if (E2E_WHISPER) {
    await host.click('[data-tab=minutes]');
    await host.waitForSelector('#minutesLog li', { timeout: 420_000 });
    await host.waitForTimeout(8000);
    console.log((await host.locator('#minutesLog li p').allTextContents()).join('\n'));
    await shot(host, '4-minutes');
    step('локальная расшифровка выдаёт реплики');
  }

  await host.click('[data-tab=rules]');
  await shot(host, '5-rules');
  await host.click('#rules summary');
  await host.uncheck('#rules input[name=chat]');
  await guest.waitForSelector('#chatInput:disabled');
  step('регламент применяется у гостя');

  await host.waitForTimeout(5500);
  await host.uncheck('#rules input[name=record]');
  const [download] = await Promise.all([host.waitForEvent('download'), host.click('#recordings a')]);
  const size = statSync(await download.path()).size;
  assert.ok(size > 2000, `запись слишком мала: ${size}`);
  assert.equal(readFileSync(await download.path()).readUInt32BE(0), 0x1a45dfa3);
  step(`запись скачивается (${Math.round(size / 1024)} КБ)`);

  await guest.setViewportSize({ width: 390, height: 780 });
  await shot(guest, '6-mobile');
  assert.ok(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  const second = '#tiles figure:nth-child(2)';
  await host.waitForSelector(`${second}.speaking`);
  await guest.click('#mic');
  await host.waitForSelector(`${second}.muted:not(.speaking)`);
  await guest.click('#mic');
  await host.waitForSelector(`${second}:not(.muted)`);
  step('рамка зелёная, когда участник говорит, и красная, когда выключил микрофон');

  const silent = await person('без микрофона');
  await silent.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('denied', 'NotAllowedError'));
  });
  await silent.goto(link);
  await silent.fill('#joinForm input[name=name]', 'Вера');
  await silent.click('#preMic');
  await silent.waitForSelector('.self-preview.blocked');
  await silent.click('#joinForm button.primary');
  await host.waitForSelector('#tiles figure.blocked');
  await shot(host, '8-frames');
  step('рамка фиолетовая, когда нет доступа к микрофону');
  await silent.close();
  await host.waitForFunction(() => document.querySelectorAll('#tiles figure').length === 2);

  await host.locator('#people button').click();
  await guest.waitForSelector('#after:not([hidden])');
  await shot(guest, '7-after');
  await host.waitForFunction(() => document.querySelectorAll('#tiles figure').length === 1);
  step('создатель удаляет участника');

  const first = await person('без камеры 1');
  await first.goto(base);
  await first.click('#createForm button.primary');
  await first.waitForSelector('#lobby:not([hidden])');
  await enter(first, 'Вера', false);
  const peer = await person('без камеры 2');
  await peer.goto(first.url());
  await enter(peer, 'Глеб', false);
  await audible(first);
  await audible(peer);
  step('звук слышен, когда камеры у обоих выключены');

  assert.deepEqual(errors, []);
  step('ошибок в консоли нет');
} finally {
  if (errors.length) console.log('Ошибки браузера:\n' + errors.join('\n'));
  await browser.close();
  await app.close();
}
