import { clean } from './mic.js';

const AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const CAST = { height: 1080, fps: 30, mode: 'detail', audio: true };
const CAM = { camHeight: 360, mirror: true, facing: 'user' };
const WIDTH = { 360: 640, 720: 1280, 1080: 1920, 1440: 2560 };

const load = (key, defaults) => {
  const out = { ...defaults };
  try { Object.assign(out, JSON.parse(localStorage.getItem(key))); } catch {}
  return out;
};
const save = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
};

const videoLimits = ({ height, fps }) => ({
  frameRate: { ideal: fps, max: fps },
  ...(height ? { width: { max: WIDTH[height] }, height: { max: height } } : {}),
});

export class LocalMedia {
  constructor(onChange) {
    this.stream = new MediaStream();
    this.screen = null;
    this.micBlocked = false;
    this.raw = null;
    this.chain = null;
    this.autoId = null;
    this.onChange = onChange;
    this.cast = load('cr:cast', CAST);
    this.sound = load('cr:sound', { ...AUDIO, mic: null, speaker: '' });
    this.view = load('cr:view', { ...CAM, cam: null });
    this.watchPermission();
  }

  async watchPermission() {
    const status = await navigator.permissions?.query({ name: 'microphone' }).catch(() => null);
    if (!status) return;
    const update = () => {
      this.micBlocked = status.state === 'denied';
      this.onChange();
    };
    status.onchange = update;
    if (status.state === 'denied') update();
  }

  get audio() { return this.stream.getAudioTracks()[0] || null; }
  get video() { return this.stream.getVideoTracks()[0] || null; }
  get micOn() { return !!this.audio?.enabled; }
  get camOn() { return !!this.video; }
  get micId() { return this.raw?.getSettings().deviceId || this.sound.mic; }
  get micLabel() { return this.raw?.label || ''; }

  async devices(kind) {
    const all = await navigator.mediaDevices?.enumerateDevices().catch(() => []) || [];
    return all.filter((d) => d.kind === kind && d.deviceId && d.label);
  }

  constraints(kind) {
    if (kind === 'audio') {
      const { echoCancellation, noiseSuppression, autoGainControl } = this.sound;
      return { echoCancellation, noiseSuppression, autoGainControl, channelCount: 1 };
    }
    const { camHeight, facing, cam } = this.view;
    return {
      width: { ideal: WIDTH[camHeight] }, height: { ideal: camHeight }, frameRate: { ideal: 24, max: 30 },
      ...(cam ? {} : { facingMode: { ideal: facing } }),
    };
  }

  async acquire(kind) {
    const base = this.constraints(kind);
    const id = kind === 'audio' ? this.sound.mic || this.autoId : this.view.cam;
    if (kind === 'audio' && this.sound.noiseSuppression) base.noiseSuppression = false;
    const request = (value) => navigator.mediaDevices.getUserMedia({ [kind]: value });
    const media = !id ? await request(base) : await request({ ...base, deviceId: { exact: id } }).catch((err) => {
      if (err.name !== 'OverconstrainedError' && err.name !== 'NotFoundError') throw err;
      return request(base);
    });
    const source = media.getTracks()[0];
    const track = kind === 'audio' ? await this.process(source) : source;
    this.stream.addTrack(track);
    if (kind === 'audio') this.micBlocked = false;
    source.onended = () => {
      this.drop(kind);
      if (kind === 'audio') this.micBlocked = true;
      this.onChange();
    };
  }

  async process(raw) {
    this.raw = raw;
    if (!this.sound.noiseSuppression) return raw;
    try {
      this.chain = await clean(raw);
      return this.chain.track;
    } catch (err) {
      console.warn('noise suppression unavailable', err);
      await raw.applyConstraints({ ...this.constraints('audio') }).catch(() => {});
      return raw;
    }
  }

  drop(kind) {
    const track = kind === 'audio' ? this.audio : this.video;
    if (track) { track.stop(); this.stream.removeTrack(track); }
    if (kind !== 'audio') return;
    this.raw?.stop();
    this.raw = null;
    this.chain?.close();
    this.chain = null;
  }

  async restart(kind) {
    const old = kind === 'audio' ? this.audio : this.video;
    if (!old) return this.onChange();
    const { enabled } = old;
    this.drop(kind);
    try { await this.acquire(kind); }
    catch (err) {
      if (kind === 'audio') this.micBlocked = true;
      this.onChange();
      throw err;
    }
    if (kind === 'audio') this.audio.enabled = enabled;
    this.onChange();
  }

  async setSound(options) {
    Object.assign(this.sound, options);
    if ('mic' in options) {
      this.sound.mic = options.mic || null;
      this.autoId = null;
    }
    save('cr:sound', this.sound);
    if (Object.keys(options).some((k) => k !== 'speaker')) await this.restart('audio');
    else this.onChange();
  }

  async setView(options) {
    Object.assign(this.view, options);
    save('cr:view', this.view);
    if ('cam' in options || 'camHeight' in options || 'facing' in options) await this.restart('video');
    else this.onChange();
  }

  async useMic(id) {
    this.autoId = id;
    await this.restart('audio');
  }

  flipCamera() {
    return this.setView({ cam: null, facing: this.view.facing === 'user' ? 'environment' : 'user' });
  }

  async toggleMic() {
    if (this.audio) this.audio.enabled = !this.audio.enabled;
    else {
      try { await this.acquire('audio'); }
      catch (err) {
        this.micBlocked = true;
        this.onChange();
        throw err;
      }
    }
    this.onChange();
  }

  async toggleCam() {
    if (this.video) this.drop('video');
    else await this.acquire('video');
    this.onChange();
  }

  async setCast(options) {
    Object.assign(this.cast, options);
    save('cr:cast', this.cast);
    const video = this.screen?.getVideoTracks()[0];
    if (video) {
      video.contentHint = this.cast.mode;
      await video.applyConstraints(videoLimits(this.cast)).catch(() => {});
    }
    this.onChange();
  }

  async toggleScreen() {
    if (this.screen) return this.stopScreen();
    const screen = await navigator.mediaDevices.getDisplayMedia({ video: videoLimits(this.cast), audio: this.cast.audio });
    const video = screen.getVideoTracks()[0];
    video.contentHint = this.cast.mode;
    video.onended = () => this.stopScreen();
    this.screen = screen;
    this.onChange();
  }

  stopScreen() {
    if (!this.screen) return;
    for (const t of this.screen.getTracks()) t.stop();
    this.screen = null;
    this.onChange();
  }

  stop() {
    this.stopScreen();
    this.drop('audio');
    this.drop('video');
  }
}
