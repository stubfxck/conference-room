const AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const CAST = { height: 1080, fps: 30, mode: 'detail', audio: true };
const CAM = { camHeight: 360, mirror: true };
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

  async devices(kind) {
    const all = await navigator.mediaDevices?.enumerateDevices().catch(() => []) || [];
    return all.filter((d) => d.kind === kind && d.deviceId && d.label);
  }

  constraints(kind) {
    if (kind === 'audio') {
      const { echoCancellation, noiseSuppression, autoGainControl } = this.sound;
      return { echoCancellation, noiseSuppression, autoGainControl, channelCount: 1 };
    }
    const height = this.view.camHeight;
    return { width: { ideal: WIDTH[height] }, height: { ideal: height }, frameRate: { ideal: 24, max: 30 } };
  }

  async acquire(kind) {
    const base = this.constraints(kind);
    const id = kind === 'audio' ? this.sound.mic : this.view.cam;
    const request = (value) => navigator.mediaDevices.getUserMedia({ [kind]: value });
    const media = !id ? await request(base) : await request({ ...base, deviceId: { exact: id } }).catch((err) => {
      if (err.name !== 'OverconstrainedError' && err.name !== 'NotFoundError') throw err;
      return request(base);
    });
    const track = media.getTracks()[0];
    this.stream.addTrack(track);
    if (kind === 'audio') this.micBlocked = false;
    track.onended = () => {
      this.stream.removeTrack(track);
      if (kind === 'audio') this.micBlocked = true;
      this.onChange();
    };
  }

  async restart(kind) {
    const old = kind === 'audio' ? this.audio : this.video;
    if (!old) return this.onChange();
    const { enabled } = old;
    old.stop();
    this.stream.removeTrack(old);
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
    save('cr:sound', this.sound);
    if (Object.keys(options).some((k) => k !== 'speaker')) await this.restart('audio');
    else this.onChange();
  }

  async setView(options) {
    Object.assign(this.view, options);
    save('cr:view', this.view);
    if ('cam' in options || 'camHeight' in options) await this.restart('video');
    else this.onChange();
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
    const track = this.video;
    if (track) { track.stop(); this.stream.removeTrack(track); }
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
    for (const t of this.stream.getTracks()) { t.stop(); this.stream.removeTrack(t); }
  }
}
