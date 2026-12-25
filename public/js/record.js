export class Recorder {
  constructor(context) {
    this.context = context;
    this.mix = context.createMediaStreamDestination();
    this.sources = new Map();
    this.chunks = [];
    const mimeType = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4']
      .find((t) => MediaRecorder.isTypeSupported(t));
    this.media = new MediaRecorder(this.mix.stream, { mimeType, audioBitsPerSecond: 48_000 });
    this.media.ondataavailable = (e) => { if (e.data.size) this.chunks.push(e.data); };
    this.startedAt = new Date();
    this.media.start(5000);
  }

  sync(tracks) {
    const live = new Set(tracks.map((t) => t.id));
    for (const [id, node] of this.sources) {
      if (!live.has(id)) { node.disconnect(); this.sources.delete(id); }
    }
    for (const track of tracks) {
      if (this.sources.has(track.id)) continue;
      const node = this.context.createMediaStreamSource(new MediaStream([track]));
      node.connect(this.mix);
      this.sources.set(track.id, node);
    }
  }

  stop() {
    return new Promise((resolve) => {
      this.media.onstop = () => {
        for (const node of this.sources.values()) node.disconnect();
        const type = this.media.mimeType;
        resolve({
          blob: new Blob(this.chunks, { type }),
          ext: type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm',
          startedAt: this.startedAt,
        });
      };
      this.media.stop();
    });
  }
}
