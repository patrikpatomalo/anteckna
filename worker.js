// Kör KB-Whisper lokalt. Tar emot ljudbitar (16 kHz mono), skickar tillbaka text.
// Inget loggas och inget sparas. Ljudbuffertarna nollställs efter användning.
import { AutoProcessor, WhisperForConditionalGeneration, LogitsProcessor, LogitsProcessorList, env } from './vendor/transformers.min.js';

env.allowLocalModels = false;
env.allowRemoteModels = true;
env.useBrowserCache = false;
env.useCustomCache = true;   // gäller bara modellfilerna, se store nedan
env.useWasmCache = false;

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

const SUFFIX = { fp32: '', q8: '_quantized', q4: '_q4', q4f16: '_q4f16' };
const url = (size, file) => `https://huggingface.co/${MODELS[size]}/resolve/main/${file}`;
const PART = 8 * 1024 * 1024;

// Modellfilerna hämtas och sparas i delar om 8 MB. Då ligger aldrig hela filen i minnet under
// nedladdningen, och ett avbrott fortsätter där det slutade. Posten "?klar" läggs till sist.
const store = {
  async match(key) {
    const cache = await caches.open('transformers-cache');
    const whole = await cache.match(key);
    if (whole) return whole;
    const done = await cache.match(`${key}?klar`);
    if (!done) return undefined;
    const total = Number(await done.text());
    let i = 0;
    const body = new ReadableStream({
      async pull(c) {
        if (i * PART >= total) { c.close(); return; }
        const part = await cache.match(`${key}?del=${i++}`);
        if (!part) { c.error(new Error('part missing')); return; }
        c.enqueue(new Uint8Array(await part.arrayBuffer()));
      },
    }, { highWaterMark: 0 });
    return new Response(body, { headers: { 'content-length': String(total) } });
  },
  async put(key, response) {
    if (String(key).includes('.onnx')) return;
    await (await caches.open('transformers-cache')).put(key, response);
  },
};
env.customCache = store;

async function getPart(key, i) {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(key, { headers: { Range: `bytes=${i * PART}-${(i + 1) * PART - 1}` }, cache: 'no-store' });
      if (r.status !== 206) throw new Error(`fetch ${r.status}`);
      const total = Number((r.headers.get('content-range') || '').split('/')[1]);
      const data = await r.arrayBuffer();
      if (!total || data.byteLength !== Math.min(PART, total - i * PART)) throw new Error('fetch incomplete');
      return { data, total };
    } catch (err) {
      if (attempt >= 4) throw new Error('fetch: ' + (err && err.message));
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
}

async function download(keys) {
  const cache = await caches.open('transformers-cache');
  const jobs = [];
  for (const key of keys) {
    if (await cache.match(key) || await cache.match(`${key}?klar`)) continue;
    const have = new Set((await cache.keys()).map((r) => r.url).filter((u) => u.startsWith(`${key}?del=`)).map((u) => Number(u.split('=')[1])));
    let total = have.has(0) ? Number((await cache.match(`${key}?del=0`)).headers.get('x-total')) : 0;
    if (!total) {
      const first = await getPart(key, 0);
      total = first.total;
      await save(cache, key, 0, first.data, total);
      have.clear(); have.add(0);
    }
    jobs.push({ key, total, have });
  }
  if (!jobs.length) return;
  const all = jobs.reduce((n, j) => n + j.total, 0);
  const size = (j, i) => Math.min(PART, j.total - i * PART);
  let loaded = jobs.reduce((n, j) => n + [...j.have].reduce((m, i) => m + size(j, i), 0), 0);
  const report = () => self.postMessage({ type: 'progress', loaded, total: all });
  report();
  for (const j of jobs) {
    const count = Math.ceil(j.total / PART);
    for (let i = 0; i < count; i++) {
      if (j.have.has(i)) continue;
      const { data, total } = await getPart(j.key, i);
      if (total !== j.total) { await forget(cache, j.key); throw new Error('fetch: file changed'); }
      await save(cache, j.key, i, data, total);
      loaded += data.byteLength;
      report();
    }
    await cache.put(`${j.key}?klar`, new Response(String(j.total)));
  }
}
const save = (cache, key, i, data, total) => cache.put(`${key}?del=${i}`, new Response(data, { headers: { 'x-total': String(total) } }));
async function forget(cache, key) {
  for (const r of await cache.keys()) if (r.url.startsWith(key)) await cache.delete(r);
}

// Ett misslyckat försök låser biblioteket, så varje försök görs i en ny worker (sköts av app.js).
// Skriver ner vilket steg som pågår innan det börjar. Om telefonen stänger sidan för att minnet tar
// slut kan appen berätta var det hände. Innehåller bara modellens namn och stegets namn.
const MARK = new URL('./_startar', import.meta.url).href;
async function step(size, name) {
  try { await (await caches.open('transformers-cache')).put(MARK, new Response(JSON.stringify({ size, step: name }))); } catch {}
}

async function load({ size, device, encoder, decoder, downloaded }) {
  try {
    const dtype = { encoder_model: encoder, decoder_model_merged: decoder };
    await download(Object.entries(dtype).map(([name, d]) => url(size, `onnx/${name}${SUFFIX[d]}.onnx`)));
    // Starta modellen i en ny worker, så att allt minne från nedladdningen är frigjort först.
    if (!downloaded) { self.postMessage({ type: 'downloaded' }); return; }
    await step(size, 'förberedelse');
    const parts = { encoder_model: 'del 1 av 2', decoder_model_merged: 'del 2 av 2' };
    globalThis.onModelStep = (name) => step(size, parts[name] || name);
    const base = new URL('./vendor/', import.meta.url).href;
    const suffix = device === 'webgpu' ? '.asyncify' : '';
    env.backends.onnx.wasm.wasmPaths = {
      mjs: `${base}ort-wasm-simd-threaded${suffix}.mjs`,
      wasm: `${base}ort-wasm-simd-threaded${suffix}.wasm`,
    };
    self.postMessage({ type: 'status', text: 'Startar modellen...' });
    processor = await AutoProcessor.from_pretrained(MODELS[size]);
    // Utan ConstantFolding slipper motorn packa upp vikterna i minnet. Uppmätt för Noggrann:
    // 69 MB i stället för 648 MB, med identisk text.
    const session_options = device === 'webgpu'
      ? { extra: { optimization: { disable_specified_optimizers: 'ConstantFolding' } } } : {};
    model = await WhisperForConditionalGeneration.from_pretrained(MODELS[size], { device, dtype, session_options });
    const enc = (t) => processor.tokenizer.encode(t, { add_special_tokens: false });
    initTokens = ['<|startofprev|>', PROMPT, '<|startoftranscript|>', '<|sv|>', '<|transcribe|>', '<|notimestamps|>'].flatMap(enc);
    // Uppvärmning med en full bit, så att minnesbrist visar sig nu och inte under ett besök.
    await step(size, 'provkörning');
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
