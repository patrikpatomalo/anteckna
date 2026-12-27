// Kör KB-Whisper lokalt. Tar emot ljudbitar (16 kHz mono), skickar tillbaka text.
// Inget loggas och inget sparas. Ljudbuffertarna nollställs efter användning.
import { pipeline, env } from './vendor/transformers.min.js';

env.allowLocalModels = false;
env.allowRemoteModels = true;
env.useBrowserCache = true; // gäller bara modellfilerna

const MODELS = {
  base: 'onnx-community/kb-whisper-base-ONNX',
  small: 'onnx-community/kb-whisper-small-ONNX',
};

// Kända fraser som Whisper "hittar på" vid tystnad, eftersom modellen tränats på undertexter.
const HALLUCINATIONS = [
  /tack f[öo]r att (ni|du) (tittade|lyssnade|har tittat|har lyssnat)/i,
  /undertext(er|ning)? (fr[åa]n|av)/i,
  /svensktextning/i,
  /textning(:| av)/i,
  /amara\.org/i,
  /prenumerera/i,
];

let transcriber = null;
let busy = false;
const queue = [];

function setWasmPaths(hasWebGPU) {
  const base = new URL('./vendor/', import.meta.url).href;
  const suffix = hasWebGPU ? '.asyncify' : '';
  env.backends.onnx.wasm.wasmPaths = {
    mjs: `${base}ort-wasm-simd-threaded${suffix}.mjs`,
    wasm: `${base}ort-wasm-simd-threaded${suffix}.wasm`,
  };
}

async function detectWebGPU() {
  try {
    if (!('gpu' in navigator)) return { ok: false, f16: false };
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) return { ok: false, f16: false };
    return { ok: true, f16: adapter.features.has('shader-f16') };
  } catch {
    return { ok: false, f16: false };
  }
}

// Testat 2026-12-26 i Chromium med WebGPU:
// small: fp16-kodaren går inte att starta (typfel i filen), q8-kodaren är långsam på GPU.
//        q4 + q4 startar, är snabb och ger bäst text. Cirka 300 MB.
// base:  fp32-kodare + q4-avkodare fungerar. Cirka 210 MB.
// wasm (ingen GPU): q8 + q8 fungerar för båda.
function dtypeFor(size, device) {
  if (device === 'wasm') return { encoder_model: 'q8', decoder_model_merged: 'q8' };
  if (size === 'small') return { encoder_model: 'q4', decoder_model_merged: 'q4' };
  return { encoder_model: 'fp32', decoder_model_merged: 'q4' };
}

function makeProgress() {
  const files = new Map();
  return (p) => {
    if (p.status === 'progress' && p.total) {
      files.set(p.file, { loaded: p.loaded, total: p.total });
    } else if (p.status === 'done' && files.has(p.file)) {
      const f = files.get(p.file);
      f.loaded = f.total;
    }
    let loaded = 0, total = 0;
    for (const f of files.values()) { loaded += f.loaded; total += f.total; }
    if (total > 0) self.postMessage({ type: 'progress', loaded, total });
  };
}

async function load(size) {
  const gpu = await detectWebGPU();
  const attempts = gpu.ok ? ['webgpu', 'wasm'] : ['wasm'];
  let lastErr = null;
  for (const device of attempts) {
    try {
      setWasmPaths(gpu.ok);
      self.postMessage({ type: 'status', text: device === 'webgpu' ? 'Laddar modell (grafikprocessorn)...' : 'Laddar modell (processorn, långsammare)...' });
      transcriber = await pipeline('automatic-speech-recognition', MODELS[size], {
        device,
        dtype: dtypeFor(size, device),
        progress_callback: makeProgress(),
      });
      // Uppvärmning med en sekund tystnad så att första riktiga biten går snabbare.
      self.postMessage({ type: 'status', text: 'Förbereder...' });
      await transcriber(new Float32Array(16000), { language: 'swedish', task: 'transcribe' });
      self.postMessage({ type: 'ready', device });
      return;
    } catch (err) {
      lastErr = err;
      transcriber = null;
    }
  }
  self.postMessage({ type: 'error', text: 'Kunde inte ladda modellen: ' + (lastErr && lastErr.message ? lastErr.message : String(lastErr)) });
}

function clean(text) {
  let t = (text || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  // Rent brus ger ofta "Tack!" (testat). Bara det ordet filtreras. "Ja" och "Nej" måste
  // alltid behållas, eftersom de kan vara patientens hela svar.
  if (/^(tack|tack så mycket)[\s.!?…]*$/i.test(t)) return '';
  // Om modellen fastnar i en slinga syns det i texten i stället för att döljas.
  t = t.replace(/(.{3,80}?)(?:[\s,.]*\1){5,}/g, '$1 [upprepning borttagen, kontrollera]');
  if (HALLUCINATIONS.some((re) => re.test(t)) && t.split(' ').length < 14) return '';
  return t;
}

// Mycket korta klipp tolkas fel (testat: "Nej" på 0,8 s blev "Tack!"). Med tystnad runt blir det rätt.
function padShort(a) {
  const MIN = 16000 * 6;
  if (a.length >= MIN) return a;
  const o = new Float32Array(MIN);
  o.set(a, Math.min(16000, MIN - a.length));
  return o;
}

async function pump() {
  if (busy || !transcriber) return;
  busy = true;
  while (queue.length) {
    const job = queue.shift();
    self.postMessage({ type: 'queue', pending: queue.length, working: true });
    let text = '', failed = false;
    const audio = padShort(job.audio);
    try {
      const out = await transcriber(audio, { language: 'swedish', task: 'transcribe' });
      text = clean(out && out.text);
    } catch {
      failed = true;
    }
    audio.fill(0);
    job.audio.fill(0);
    job.audio = null;
    self.postMessage({ type: 'result', id: job.id, start: job.start, text, failed });
    text = '';
  }
  busy = false;
  self.postMessage({ type: 'queue', pending: 0, working: false });
}

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'load') {
    load(msg.size);
  } else if (msg.type === 'chunk') {
    queue.push({ id: msg.id, start: msg.start, audio: msg.audio });
    pump();
  } else if (msg.type === 'wipe') {
    for (const job of queue) if (job.audio) job.audio.fill(0);
    queue.length = 0;
    self.postMessage({ type: 'queue', pending: 0, working: busy });
  }
};
