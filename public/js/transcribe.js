
const SAMPLE_RATE = 16000;

class BrowserSpeech {
  constructor({ lang, onLine, onStatus }) {
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
      onStatus('Этот браузер не умеет распознавать речь. Попросите создателя выбрать расшифровку на устройстве.');
      return;
    }
    this.active = true;
    this.rec = new Recognition();
    Object.assign(this.rec, { lang: lang === 'ru' ? 'ru-RU' : 'en-US', continuous: true, interimResults: false });
    this.rec.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (e.results[i].isFinal) onLine(e.results[i][0].transcript.trim(), Date.now());
      }
    };
    this.rec.onerror = (e) => {
      if (['not-allowed', 'service-not-allowed', 'network', 'language-not-supported'].includes(e.error)) {
        this.active = false;
        onStatus(`Распознавание браузера недоступно (${e.error}).`);
      }
    };
    this.rec.onend = () => { if (this.active) setTimeout(() => this.active && this.rec.start(), 250); };
    this.rec.start();
    onStatus('Расшифровка идёт через службу распознавания браузера');
  }

  stop() {
    this.active = false;
    this.rec?.stop();
  }
}

class LocalWhisper {
  constructor({ track, lang, model, onLine, onStatus }) {
    this.stopped = false;
    this.times = [];
    this.worker = new Worker('/js/whisper-worker.js', { type: 'module' });
    this.worker.onmessage = ({ data }) => {
      if (data.type === 'status') onStatus(data.text);
      if (data.type === 'result') {
        const at = this.times.shift();
        if (data.text) onLine(data.text, at);
        if (this.stopped && !this.times.length) this.worker.terminate();
      }
    };
    this.worker.onerror = () => onStatus('Не удалось запустить расшифровку на устройстве.');
    this.worker.postMessage({ type: 'load', model, lang });
    this.capture(track).catch(() => onStatus('Не удалось получить звук для расшифровки.'));
  }

  async capture(track) {
    this.context = new AudioContext({ sampleRate: SAMPLE_RATE });
    await this.context.audioWorklet.addModule('/js/pcm-worklet.js');
    if (this.stopped) return;
    const source = this.context.createMediaStreamSource(new MediaStream([track]));
    const node = new AudioWorkletNode(this.context, 'pcm');
    node.port.onmessage = ({ data }) => this.frame(data);
    source.connect(node).connect(this.context.destination);
    await this.context.resume();
  }

  frame(samples) {
    let sum = 0;
    for (const v of samples) sum += v * v;
    const voiced = Math.sqrt(sum / samples.length) > 0.012;
    const length = samples.length / SAMPLE_RATE;
    if (!this.segment) {
      this.pre = [...(this.pre || []), samples].slice(-3);
      if (voiced) this.segment = { parts: [...this.pre], voice: length, silence: 0, total: 0, at: Date.now() };
      return;
    }
    const s = this.segment;
    s.parts.push(samples);
    s.total += length;
    if (voiced) { s.voice += length; s.silence = 0; } else s.silence += length;
    if (s.silence > 0.7 || s.total > 20) this.flush();
  }

  flush() {
    const s = this.segment;
    this.segment = null;
    this.pre = [];
    if (!s || s.voice < 0.4) return;
    const audio = new Float32Array(s.parts.reduce((n, p) => n + p.length, 0));
    let offset = 0;
    for (const p of s.parts) { audio.set(p, offset); offset += p.length; }
    this.times.push(s.at);
    this.worker.postMessage({ type: 'audio', audio }, [audio.buffer]);
  }

  stop() {
    this.flush();
    this.stopped = true;
    this.context?.close();
    if (!this.times.length) this.worker.terminate();
  }
}

export function createTranscriber(options) {
  return options.engine === 'browser' ? new BrowserSpeech(options) : new LocalWhisper(options);
}
