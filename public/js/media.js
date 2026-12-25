const AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
const VIDEO = { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24, max: 30 } };

const CAST = { height: 1080, fps: 30, mode: 'detail', audio: true };
const WIDTH = { 720: 1280, 1080: 1920, 1440: 2560 };

const videoLimits = ({ height, fps }) => ({
  frameRate: { ideal: fps, max: fps },
  ...(height ? { width: { max: WIDTH[height] }, height: { max: height } } : {}),
});

export class LocalMedia {
  constructor(onChange) {
    this.stream = new MediaStream();
    this.screen = null;
    this.micBlocked = false;
    this.micId = null;
    try { this.micId = localStorage.getItem('cr:mic'); } catch {}
    this.onChange = onChange;
    this.cast = { ...CAST };
    try { Object.assign(this.cast, JSON.parse(localStorage.getItem('cr:cast'))); } catch {}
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

  async mics() {
    const devices = await navigator.mediaDevices?.enumerateDevices().catch(() => []) || [];
    return devices.filter((d) => d.kind === 'audioinput' && d.deviceId && d.label);
  }

  async setMic(id) {
    this.micId = id;
    try { localStorage.setItem('cr:mic', id); } catch {}
    const old = this.audio;
    if (!old) return this.onChange();
    const enabled = old.enabled;
    old.stop();
    this.stream.removeTrack(old);
    try { await this.acquire('audio'); }
    catch (err) {
      this.micBlocked = true;
      this.onChange();
      throw err;
    }
    this.audio.enabled = enabled;
    this.onChange();
  }

  async acquire(kind) {
    const request = (constraints) => navigator.mediaDevices.getUserMedia(constraints);
    let media;
    if (kind === 'video') media = await request({ video: VIDEO });
    else if (!this.micId) media = await request({ audio: AUDIO });
    else {
      media = await request({ audio: { ...AUDIO, deviceId: { exact: this.micId } } }).catch((err) => {
        if (err.name !== 'OverconstrainedError' && err.name !== 'NotFoundError') throw err;
        return request({ audio: AUDIO });
      });
    }
    const track = media.getTracks()[0];
    this.stream.addTrack(track);
    if (kind === 'audio') this.micBlocked = false;
    track.onended = () => {
      this.stream.removeTrack(track);
      if (kind === 'audio') this.micBlocked = true;
      this.onChange();
    };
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
    try { localStorage.setItem('cr:cast', JSON.stringify(this.cast)); } catch {}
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
