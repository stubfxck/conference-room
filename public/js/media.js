const AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
const VIDEO = { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24, max: 30 } };

export class LocalMedia {
  constructor(onChange) {
    this.stream = new MediaStream();
    this.screen = null;
    this.micBlocked = false;
    this.onChange = onChange;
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

  async acquire(kind) {
    const media = await navigator.mediaDevices.getUserMedia(kind === 'audio' ? { audio: AUDIO } : { video: VIDEO });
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

  async toggleScreen() {
    if (this.screen) return this.stopScreen();
    const screen = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 15, max: 30 } }, audio: true,
    });
    const video = screen.getVideoTracks()[0];
    video.contentHint = 'detail';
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
