// Kör KB-Whisper lokalt. Tar emot ljudbitar (16 kHz mono), skickar tillbaka text.
// Inget loggas och inget sparas. Ljudbuffertarna nollställs efter användning.
import { AutoProcessor, WhisperForConditionalGeneration, LogitsProcessor, LogitsProcessorList, env } from './vendor/transformers.min.js';

env.allowLocalModels = false;
env.allowRemoteModels = true;
env.useBrowserCache = true; // gäller bara modellfilerna

const MODELS = {
  base: 'onnx-community/kb-whisper-base-ONNX',
  small: 'onnx-community/kb-whisper-small-ONNX',
  medium: 'onnx-community/kb-whisper-medium-ONNX',
};

// Ledtråd till modellen om vad samtalet handlar om. Uppmätt 2026-12-28: färre fel i ekande rum,
// oförändrat nära mikrofonen, och inga medicinska ord dök upp i brus eller tystnad.
const PROMPT = ' Läkarbesök. Patienten söker för migrän och huvudvärk. Hon har inga allergier och nekar till bröstsmärta. Blodtryck 130 över 80. Hon tar läkemedel som Alvedon, Waran och metoprolol. Buken är mjuk, hjärta och lungor låter normalt.';
const UNSURE = 0.4; // ord som modellen är mindre säker på än så märks med (?)

// Kända fraser som Whisper "hittar på" vid tystnad, eftersom modellen tränats på undertexter.
const HALLUCINATIONS = [
  /tack f[öo]r att (ni|du) (tittade|lyssnade|har tittat|har lyssnat)/i,
  /undertext(er|ning)? (fr[åa]n|av)/i,
  /svensktextning/i,
  /textning(:| av)/i,
  /amara\.org/i,
  /prenumerera/i,
];

let processor = null, model = null, initTokens = null;
let busy = false;
const queue = [];

// small/medium: bara avkodaren finns i en halvprecisionsversion som startar (kodarens fil är trasig).
function dtypeFor(size, device, decoder) {
  if (device === 'wasm') return { encoder_model: 'q8', decoder_model_merged: 'q8' };
  if (size === 'base') return { encoder_model: 'fp32', decoder_model_merged: 'q4' };
  return { encoder_model: 'q4', decoder_model_merged: decoder };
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

// Ett misslyckat försök låser biblioteket, så varje försök görs i en ny worker (sköts av app.js).
async function load({ size, device, decoder }) {
  try {
    const base = new URL('./vendor/', import.meta.url).href;
    const suffix = device === 'webgpu' ? '.asyncify' : '';
    env.backends.onnx.wasm.wasmPaths = {
      mjs: `${base}ort-wasm-simd-threaded${suffix}.mjs`,
      wasm: `${base}ort-wasm-simd-threaded${suffix}.wasm`,
    };
    self.postMessage({ type: 'status', text: 'Startar modellen...' });
    const progress_callback = makeProgress();
    [processor, model] = await Promise.all([
      AutoProcessor.from_pretrained(MODELS[size], { progress_callback }),
      WhisperForConditionalGeneration.from_pretrained(MODELS[size], { device, dtype: dtypeFor(size, device, decoder), progress_callback }),
    ]);
    const enc = (t) => processor.tokenizer.encode(t, { add_special_tokens: false });
    initTokens = ['<|startofprev|>', PROMPT, '<|startoftranscript|>', '<|sv|>', '<|transcribe|>', '<|notimestamps|>'].flatMap(enc);
    // Uppvärmning med en full bit, så att minnesbrist visar sig nu och inte under ett besök.
    self.postMessage({ type: 'status', text: 'Förbereder...' });
    const warm = new Float32Array(16000 * 24);
    for (let i = 0; i < warm.length; i++) warm[i] = (Math.random() - 0.5) * 0.02;
    await recognize(warm);
    self.postMessage({ type: 'ready', device });
  } catch (err) {
    processor = model = null;
    self.postMessage({ type: 'error', device, text: err && err.message ? err.message : String(err) });
  }
}

class Confidence extends LogitsProcessor {
  constructor() { super(); this.p = []; }
  _call(_ids, logits) {
    const d = logits.data;
    let max = -Infinity, sum = 0;
    for (let i = 0; i < d.length; i++) if (d[i] > max) max = d[i];
    for (let i = 0; i < d.length; i++) sum += Math.exp(d[i] - max);
    this.p.push(1 / sum);
    return logits;
  }
}

async function recognize(audio) {
  const { input_features } = await processor(audio);
  const conf = new Confidence();
  const list = new LogitsProcessorList();
  list.push(conf);
  const out = await model.generate({
    inputs: input_features, decoder_input_ids: initTokens, max_new_tokens: 220, logits_processor: list,
  });
  const ids = out.tolist()[0].slice(initTokens.length).map(Number);
  const tok = processor.tokenizer;
  // Slå ihop ordbitar till ord. Hela talföljder avkodas tillsammans, eftersom å, ä och ö kan vara delade.
  const words = [];
  ids.forEach((t, i) => {
    const s = tok.decode([t], { skip_special_tokens: true });
    if (!s) return;
    if (/^\s/.test(s) || !words.length) words.push({ ids: [t], p: conf.p[i] });
    else { const w = words[words.length - 1]; w.ids.push(t); w.p = Math.min(w.p, conf.p[i]); }
  });
  return {
    text: tok.decode(ids, { skip_special_tokens: true }),
    words: words.map((w) => ({ w: tok.decode(w.ids, { skip_special_tokens: true }).trim(), p: w.p })).filter((w) => w.w),
  };
}

function clean(text) {
  let t = (text || '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  // Rent brus ger ofta "Tack!" (testat). Bara det ordet filtreras. "Ja" och "Nej" måste
  // alltid behållas, eftersom de kan vara patientens hela svar.
  if (/^(tack|tack så mycket)[\s.!?…]*$/i.test(t)) return '';
  if (HALLUCINATIONS.some((re) => re.test(t)) && t.split(' ').length < 14) return '';
  return unloop(t);
}

// Om modellen fastnar i en slinga syns det i texten i stället för att döljas.
function unloop(t) {
  return t.replace(/(.{3,80}?)(?:[\s,.]*\1){5,}/g, '$1 [upprepning borttagen, kontrollera]');
}

function mark(words) {
  return unloop(words.map(({ w, p }) => (p < UNSURE && /[\p{L}\d]/u.test(w) ? w.replace(/([.,!?…:;]*)$/, '(?)$1') : w)).join(' '));
}

// Jämna ut ljudnivån. Mycket korta klipp får tystnad runt sig (testat: "Nej" på 0,8 s blev "Tack!").
function prepare(a) {
  let peak = 0;
  for (let i = 0; i < a.length; i++) { const v = Math.abs(a[i]); if (v > peak) peak = v; }
  const gain = peak > 0 ? Math.min(40, 0.6 / peak) : 1;
  const MIN = 16000 * 6;
  const o = new Float32Array(Math.max(a.length, MIN));
  const at = a.length < MIN ? Math.min(16000, MIN - a.length) : 0;
  for (let i = 0; i < a.length; i++) o[at + i] = a[i] * gain;
  return o;
}

async function pump() {
  if (busy || !model) return;
  busy = true;
  while (queue.length) {
    const job = queue.shift();
    let text = '', failed = false, words = 0, unsure = 0;
    const t0 = performance.now();
    const audio = prepare(job.audio);
    try {
      const r = await recognize(audio);
      text = clean(r.text);
      if (text && !job.preview) {
        text = mark(r.words);
        words = r.words.length;
        unsure = r.words.filter((w) => w.p < UNSURE).length;
      }
    } catch {
      failed = true;
    }
    audio.fill(0);
    job.audio.fill(0);
    job.audio = null;
    self.postMessage({ type: job.preview ? 'preview' : 'result', id: job.id, start: job.start, text, failed, words, unsure, ms: performance.now() - t0 });
    text = '';
  }
  busy = false;
}

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'load') {
    load(msg);
  } else if (msg.type === 'chunk') {
    queue.push(msg);
    pump();
  } else if (msg.type === 'wipe') {
    for (const job of queue) if (job.audio) job.audio.fill(0);
    queue.length = 0;
  }
};
