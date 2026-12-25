const BASE = '/vendor/noise/';
const LOOPBACK = /stereo mix|стерео ?микшер|loopback|what u hear|what you hear/i;
export const SILENCE = 0.003;
export const VOICE = 0.012;

let engine = null;

async function loadEngine() {
  const lib = await import(`${BASE}index.js`);
  const context = new AudioContext({ sampleRate: 48_000 });
  const [wasmBinary] = await Promise.all([
    lib.loadRnnoise({ url: `${BASE}rnnoise.wasm`, simdUrl: `${BASE}rnnoise_simd.wasm` }),
    context.audioWorklet.addModule(`${BASE}rnnoiseWorklet.js`),
  ]);
  return { context, wasmBinary, Node: lib.RnnoiseWorkletNode };
}

export function wake() {
  engine?.then(({ context }) => context.state !== 'running' && context.resume(), () => {});
}

export async function clean(raw) {
  engine ||= loadEngine();
  const { context, wasmBinary, Node } = await engine.catch((err) => {
    engine = null;
    throw err;
  });
  await Promise.race([context.resume(), new Promise((r) => setTimeout(r, 1500))]);
  if (context.state !== 'running') throw new Error('audio context is suspended');

  const source = context.createMediaStreamSource(new MediaStream([raw]));
  const rumble = new BiquadFilterNode(context, { type: 'highpass', frequency: 80 });
  const denoise = new Node(context, { maxChannels: 1, wasmBinary });
  const level = new DynamicsCompressorNode(context, { threshold: -8, knee: 4, ratio: 4, attack: 0.005, release: 0.25 });
  const out = new MediaStreamAudioDestinationNode(context, { channelCount: 1 });
  source.connect(rumble).connect(denoise).connect(level).connect(out);
  return {
    track: out.stream.getAudioTracks()[0],
    close() {
      for (const node of [source, rumble, denoise, level]) node.disconnect();
      denoise.destroy();
    },
  };
}

export function meter(context, track) {
  const source = context.createMediaStreamSource(new MediaStream([track]));
  const analyser = context.createAnalyser();
  analyser.fftSize = 2048;
  source.connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  return {
    read() {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const v of samples) sum += v * v;
      return Math.sqrt(sum / samples.length);
    },
    close: () => source.disconnect(),
  };
}

export async function findAudible(context, currentId, constraints, listen = 2500) {
  const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => (
    d.kind === 'audioinput' && d.deviceId && !['default', 'communications', currentId].includes(d.deviceId) && !LOOPBACK.test(d.label)
  ));
  const probes = (await Promise.all(devices.map(async ({ deviceId }) => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { ...constraints, deviceId: { exact: deviceId } } });
      return { deviceId, stream, meter: meter(context, stream.getAudioTracks()[0]), peak: 0 };
    } catch { return null; }
  }))).filter(Boolean);
  const until = performance.now() + listen;
  while (probes.length && performance.now() < until) {
    await new Promise((r) => setTimeout(r, 100));
    for (const p of probes) p.peak = Math.max(p.peak, p.meter.read());
  }
  for (const p of probes) {
    p.meter.close();
    for (const t of p.stream.getTracks()) t.stop();
  }
  const best = probes.sort((a, b) => b.peak - a.peak)[0];
  return best && best.peak > VOICE ? best.deviceId : null;
}
