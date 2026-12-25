import { pipeline, env } from '/vendor/transformers.min.js';

env.allowLocalModels = false;
env.backends.onnx.wasm.wasmPaths = '/vendor/';

const JUNK = /^(продолжение следует|субтитры|редактор субтитров|спасибо за просмотр|thanks for watching|\[.*\]|\(.*\)|[\s.…!?-]*$)/i;

let asr;
let language = 'russian';
let queue = Promise.resolve();
const status = (text) => postMessage({ type: 'status', text });

async function load(model) {
  const id = `onnx-community/whisper-${model}`;
  let shown = -1;
  const progress_callback = (p) => {
    if (p.status !== 'progress' || !p.file.endsWith('.onnx')) return;
    const pct = Math.floor(p.progress / 10) * 10;
    if (pct !== shown) { shown = pct; status(`Загружается модель расшифровки: ${pct}%`); }
  };
  status('Загружается модель расшифровки…');
  const gpu = await navigator.gpu?.requestAdapter().catch(() => null);
  if (gpu) {
    try {
      return await pipeline('automatic-speech-recognition', id, {
        device: 'webgpu', dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' }, progress_callback,
      });
    } catch (err) { console.warn('WebGPU не подошёл, считаем на процессоре', err); }
  }
  return pipeline('automatic-speech-recognition', id, { device: 'wasm', dtype: 'q8', progress_callback });
}

onmessage = ({ data }) => {
  queue = queue.then(async () => {
    if (data.type === 'load') {
      language = data.lang === 'en' ? 'english' : 'russian';
      asr = await load(data.model);
      return status('Расшифровка идёт на вашем устройстве');
    }
    let text = '';
    try {
      if (asr) text = (await asr(data.audio, { language, task: 'transcribe' })).text.trim();
    } finally {
      postMessage({ type: 'result', text: JUNK.test(text) ? '' : text });
    }
  }).catch((err) => {
    console.error(err);
    status('Расшифровка на устройстве не запустилась. Проверьте интернет: модель скачивается один раз.');
  });
};
