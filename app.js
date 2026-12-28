import { suggest } from './lakemedel.js';

// Anteckna lokalt: inspelning och gränssnitt.
// Princip: inget skrivs till lagring (localStorage, IndexedDB, cookies), inget skickas iväg,
// ingen text eller ljud loggas. Allt finns i variabler som nollställs vid radering.

const SR = 16000;
const MAX_CHUNK_S = 24;      // skicka en bit senast efter 24 s
const MIN_CUT_S = 18;        // leta efter en paus mellan 18 och 24 s
const FRAME = 4800;          // 300 ms analysfönster
const HOP = 1600;            // 100 ms steg

const $ = (id) => document.getElementById(id);
const ui = {
  modelSelect: $('modelSelect'), loadBtn: $('loadBtn'), progressWrap: $('progressWrap'),
  progressBar: $('progressBar'), loadStatus: $('loadStatus'), recBtn: $('recBtn'),
  recLabel: $('recLabel'), timer: $('timer'), meterBar: $('meterBar'), queueStatus: $('queueStatus'),
  transcript: $('transcript'), copyBtn: $('copyBtn'), wipeBtn: $('wipeBtn'), autoWipe: $('autoWipe'),
  wipeInfo: $('wipeInfo'), wordCount: $('wordCount'),
  setupCard: $('setupCard'), readyText: $('readyText'), switchBtn: $('switchBtn'), sizeBtn: $('sizeBtn'),
  live: $('live'), tech: $('tech'), hints: $('hints'), actions: $('actions'), sizeInfo: $('sizeInfo'), pickModel: $('pickModel'),
};

let worker = null;
let modelReady = false;
let epoch = 0;
let seq = 0;
let pendingChunks = 0;
let note = '', noteErr = false;   // besked som ska stå kvar tills nästa inspelning
let micWarning = '';               // visas så länge mikrofonen är avbruten
let copied = false;
let gpu = { ok: false, f16: false }, loading = null;   // vad telefonen klarar, och vad som laddas just nu
// Förhandstext: samma ljud tolkas i förväg medan man pratar och ersätts sedan av den slutliga texten.
let previewOn = false, previewBusy = false, previewAt = 0, previewMs = 0;
let recent = [];                   // andel osäkra ord i de senaste bitarna
const NAMES = { base: 'Snabb', small: 'Noggrann', medium: 'Bäst' };
const SIZE_MB = { base: 90, small: 210, medium: 550 };
const SMALLER = { medium: 'small', small: 'base' };

// Ljudtillstånd
let stream = null, ctx = null, srcNode = null, procNode = null, muteNode = null;
let recording = false, starting = false, needBreak = false, recStartedAt = 0, timerHandle = null, wakeLock = null;
let buf = new Float32Array(SR * 40);
let bufLen = 0;
let emittedSamples = 0;
let rsSum = 0, rsCnt = 0, rsPhase = 0, rsRatio = 3;

let lastActivity = Date.now();

// ---------- Worker ----------
function createWorker() {
  const workerUrl = new URL('./worker.js', location.href).href;
  // En blob-worker ärver sidans säkerhetspolicy (CSP), så även bakgrundsprocessen är spärrad.
  try {
    const blob = new Blob([`import ${JSON.stringify(workerUrl)};`], { type: 'text/javascript' });
    const blobUrl = URL.createObjectURL(blob);
    const w = new Worker(blobUrl, { type: 'module' });
    return w;
  } catch {
    return new Worker(workerUrl, { type: 'module' });
  }
}

function setStatus(el, text, isErr = false) {
  el.textContent = text;
  el.classList.toggle('err', !!isErr);
}

function onWorkerMessage(e) {
  const m = e.data;
  switch (m.type) {
    case 'progress': {
      const pct = Math.min(100, Math.round((m.loaded / m.total) * 100));
      ui.progressWrap.hidden = false;
      ui.progressBar.style.width = pct + '%';
      setStatus(ui.loadStatus, `Laddar ner: ${pct} % (${Math.round(m.loaded / 1e6)} av ${Math.round(m.total / 1e6)} MB). Håll sidan öppen.`);
      break;
    }
    case 'downloaded': {
      const { size, device, files } = loading;
      dropWorker();
      setStatus(ui.loadStatus, 'Startar modellen...');
      ui.progressWrap.hidden = true;
      runWorker({ size, device, ...files, downloaded: true });
      break;
    }
    case 'status':
      ui.progressWrap.hidden = true;
      setStatus(ui.loadStatus, m.text);
      break;
    case 'ready':
      modelReady = true;
      loading = null;
      previewOn = m.device === 'webgpu';
      previewBusy = false; previewMs = 0;
      ui.progressWrap.hidden = true;
      setStatus(ui.loadStatus, '');
      ui.readyText.textContent = `Modell: ${NAMES[ui.modelSelect.value]}`;
      document.body.classList.add('ready');
      releaseWakeLock();
      clearMarker();
      keepOnlyModel(ui.modelSelect.value);
      ui.loadBtn.disabled = true;
      ui.modelSelect.disabled = true;
      ui.recBtn.disabled = false;
      updateQueueStatus();
      break;
    case 'error':
      loadFailed(m);
      break;
    case 'preview': {
      previewBusy = false;
      previewMs = m.ms || 0;
      const [ep, sq] = String(m.id).split('-');
      if ((recording || pendingChunks > 0) && Number(ep) === epoch && Number(sq) === seq - (pendingChunks > 0 ? 1 : 0)) setLive(m.text);
      break;
    }
    case 'result': {
      const [ep] = String(m.id).split('-');
      if (Number(ep) !== epoch) return; // resultat från före en radering ignoreras
      pendingChunks = Math.max(0, pendingChunks - 1);
      setLive('');
      if (m.words) { recent.push([m.words, m.unsure]); recent = recent.slice(-3); }
      if (m.failed) appendText(`[ljudet vid ${clock(m.start)} kunde inte tolkas]`);
      else if (m.text) appendText(m.text);
      updateQueueStatus();
      break;
    }
  }
}

ui.loadBtn.addEventListener('click', () => {
  if (!window.isSecureContext) {
    setStatus(ui.loadStatus, 'Sidan måste öppnas via en https-adress för att mikrofonen ska fungera.', true);
    return;
  }
  startLoad(ui.modelSelect.value, gpu.ok ? 'webgpu' : 'wasm');
});

async function startLoad(size, device) {
  ui.loadBtn.disabled = true;
  ui.modelSelect.disabled = true;
  ui.progressBar.style.width = '0%';
  ui.progressWrap.hidden = false;
  setStatus(ui.loadStatus, 'Startar...');
  ui.tech.hidden = true;
  dropWorker();
  loading = { size, device };
  requestWakeLock(); // annars slocknar skärmen och nedladdningen stannar
  const files = await filesFor(size, device);
  loading.files = files;
  runWorker({ size, device, ...files });
}

function runWorker(msg) {
  worker = createWorker();
  worker.onmessage = onWorkerMessage;
  worker.onerror = onWorkerCrash;
  worker.postMessage({ type: 'load', ...msg });
}

function dropWorker() {
  if (worker) { worker.onmessage = worker.onerror = null; worker.terminate(); }
  worker = null;
  previewBusy = false;
  setLive('');
}

function resetLoadUi(label) {
  document.body.classList.remove('ready');
  releaseWakeLock();
  showSize();
  ui.progressWrap.hidden = true;
  ui.loadBtn.disabled = false;
  ui.modelSelect.disabled = false;
  ui.loadBtn.textContent = label;
}

function loadFailed(m) {
  const was = loading;
  showTech(`${was ? NAMES[was.size] + ' ' + was.device : ''}: ${String(m.text).slice(0, 160)}`);
  loading = null;
  dropWorker();
  clearMarker();
  if (/quota/i.test(m.text)) {
    resetLoadUi('Försök igen');
    setStatus(ui.loadStatus, 'Telefonen har för lite ledigt utrymme, eller så är Safari i privat läge. Frigör plats, stäng privat läge och försök igen.', true);
  } else if (/locate file|fetch|network|load failed/i.test(m.text)) {
    resetLoadUi('Fortsätt');
    setStatus(ui.loadStatus, 'Nedladdningen avbröts. Kontrollera att telefonen har internet, helst wifi, och tryck Fortsätt. Det som redan är hämtat finns kvar.', true);
  } else if (was && was.size !== 'base') {
    const next = SMALLER[was.size];
    ui.modelSelect.value = next;
    resetLoadUi('Kom igång');
    setStatus(ui.loadStatus, `Telefonen klarade inte ${NAMES[was.size]}. ${NAMES[next]} är vald i stället, tryck Kom igång.`, true);
  } else if (was && was.device === 'webgpu') {
    startLoad('base', 'wasm');
  } else {
    resetLoadUi('Försök igen');
    setStatus(ui.loadStatus, 'Kunde inte starta modellen. Uppdatera iOS till version 26 eller senare och försök igen.', true);
  }
}

function onWorkerCrash() {
  if (!modelReady) { loadFailed({ text: 'crash' }); return; }
  // Kraschade under användning, oftast slut på minne. Texten ligger kvar på sidan.
  const wasRecording = recording;
  if (recording) stopRecording();
  if (pendingChunks > 0) appendText('[här saknas ljud, taligenkänningen stannade]');
  modelReady = false;
  pendingChunks = 0;
  dropWorker();
  ui.recBtn.disabled = true;
  resetLoadUi('Ladda om modellen');
  setStatus(ui.loadStatus, 'Taligenkänningen stannade, troligen för att telefonen fick slut på minne. Texten finns kvar. Ladda om modellen, eller välj en mindre.', true);
  setStatus(ui.queueStatus, wasRecording ? 'Inspelningen stoppades. Det senaste ljudet kom inte med.' : 'Ladda om modellen för att fortsätta.', true);
}

ui.switchBtn.addEventListener('click', () => {
  if (recording || starting || pendingChunks > 0) return;
  dropWorker();
  modelReady = false;
  document.body.classList.remove('ready');
  ui.pickModel.open = true;
  showSize();
  scrollTo(0, 0);
  ui.recBtn.disabled = true;
  ui.loadBtn.disabled = false;
  ui.modelSelect.disabled = false;
  ui.loadBtn.textContent = 'Kom igång';
  setStatus(ui.loadStatus, '');
  setStatus(ui.queueStatus, 'Tryck Kom igång först');
});

// ---------- Inspelning ----------
function resampleInto(input) {
  // Medelvärdesbildning ner till 16 kHz (enkel lågpass + decimering).
  for (let i = 0; i < input.length; i++) {
    rsSum += input[i];
    rsCnt++;
    rsPhase += 1;
    if (rsPhase >= rsRatio) {
      rsPhase -= rsRatio;
      if (bufLen >= buf.length) emitChunk(bufLen); // säkerhetsventil
      buf[bufLen++] = rsSum / rsCnt;
      rsSum = 0; rsCnt = 0;
    }
  }
}

function findCut() {
  const from = MIN_CUT_S * SR, to = Math.min(bufLen, MAX_CHUNK_S * SR) - FRAME;
  let best = to, bestE = Infinity;
  for (let s = from; s <= to; s += HOP) {
    let e = 0;
    for (let i = s; i < s + FRAME; i++) e += buf[i] * buf[i];
    if (e < bestE) { bestE = e; best = s + FRAME / 2; }
  }
  return best;
}

function hasSpeech(chunk) {
  // Hoppar bara över bitar som säkert saknar tal. Ett enda kort svar ska räcka för att biten
  // tolkas, så det är den starkaste ljudrutan som avgör och inte genomsnittet.
  const frames = [];
  for (let s = 0; s + FRAME <= chunk.length; s += HOP) {
    let e = 0;
    for (let i = s; i < s + FRAME; i++) e += chunk[i] * chunk[i];
    frames.push(Math.sqrt(e / FRAME));
  }
  if (!frames.length) return true;
  frames.sort((a, b) => a - b);
  const peak = frames[frames.length - 1], floor = frames[Math.floor(frames.length * 0.2)];
  if (peak < 0.0004) return false;                      // i praktiken helt tyst
  return !(peak < 0.012 && peak < floor * 1.6);         // svagt, jämnt brus
}

function emitChunk(cut) {
  if (cut <= 0) return;
  const chunk = buf.slice(0, cut);
  const start = emittedSamples / SR;
  emittedSamples += cut;
  buf.copyWithin(0, cut, bufLen);
  buf.fill(0, bufLen - cut, bufLen);
  bufLen -= cut;
  previewAt = 0;
  if (chunk.length < SR * 0.3 || !hasSpeech(chunk)) { chunk.fill(0); setLive(''); return; }
  pendingChunks++;
  worker.postMessage({ type: 'chunk', id: `${epoch}-${seq++}`, start, audio: chunk }, [chunk.buffer]);
  updateQueueStatus();
}

function onAudio(ev) {
  if (!recording) return;
  const input = ev.inputBuffer.getChannelData(0);
  let e = 0;
  for (let i = 0; i < input.length; i++) e += input[i] * input[i];
  const level = Math.min(1, Math.sqrt(e / input.length) * 8);
  ui.meterBar.style.width = Math.round(level * 100) + '%';
  resampleInto(input);
  if (bufLen >= MAX_CHUNK_S * SR) emitChunk(findCut());
  else maybePreview();
  lastActivity = Date.now();
}

// Skicka en förhandstolkning när modellen är ledig. Pausen anpassas efter hur snabb telefonen är,
// så att modellen vilar minst halva tiden och den slutliga texten aldrig får vänta länge.
function maybePreview() {
  if (!previewOn || previewBusy || pendingChunks > 0 || previewMs > 6000) return;
  if (bufLen - previewAt < SR * Math.max(2.5, (previewMs / 1000) * 2)) return;
  if (!hasSpeech(buf.subarray(previewAt, bufLen))) { previewAt = bufLen; return; }
  previewAt = bufLen;
  previewBusy = true;
  const audio = buf.slice(0, bufLen);
  worker.postMessage({ type: 'chunk', preview: true, id: `${epoch}-${seq}`, audio }, [audio.buffer]);
}

function setLive(text) {
  ui.live.textContent = text || '';
  ui.live.hidden = !text;
}

async function startRecording() {
  // Ljudmotorn skapas direkt i knapptrycket. Safari på iPhone kan annars vägra starta den,
  // eftersom knapptrycket "räknas" bara en kort stund efter att mikrofonfrågan besvarats.
  starting = true;
  note = ''; micWarning = '';
  ui.recBtn.disabled = true;
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  const resumed = ctx.resume().catch(() => {});
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      // Telefonens samtalsfilter är gjorda för en röst nära mikrofonen och kan dämpa den som sitter längre bort.
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true },
    });
  } catch (err) {
    ctx.close().catch(() => {});
    ctx = null;
    starting = false;
    ui.recBtn.disabled = false;
    setStatus(ui.queueStatus, 'Fick inte tillgång till mikrofonen. Öppna Inställningar, Appar, Safari, Mikrofon, och välj Tillåt eller Fråga. Tryck sedan Spela in igen.', true);
    return;
  }
  await resumed;
  if (ctx.state !== 'running') await ctx.resume().catch(() => {});
  starting = false;
  ui.recBtn.disabled = false;
  if (ui.transcript.value.trim()) needBreak = true;
  rsRatio = ctx.sampleRate / SR;
  rsSum = 0; rsCnt = 0; rsPhase = 0;
  srcNode = ctx.createMediaStreamSource(stream);
  procNode = ctx.createScriptProcessor(4096, 1, 1);
  muteNode = ctx.createGain();
  muteNode.gain.value = 0;
  procNode.onaudioprocess = onAudio;
  // Ta bort allt över 7 kHz innan ljudet räknas ner till 16 kHz, annars viks det ner som brus.
  let tail = srcNode;
  for (const q of [0.51, 0.6, 0.9, 2.56]) {
    const f = ctx.createBiquadFilter();
    f.type = 'lowpass'; f.frequency.value = 7000; f.Q.value = 20 * Math.log10(q);
    tail.connect(f); tail = f;
  }
  tail.connect(procNode);
  procNode.connect(muteNode);
  muteNode.connect(ctx.destination);
  ctx.onstatechange = () => {
    if (recording && ctx && ctx.state !== 'running') {
      micWarning = 'Telefonen pausade mikrofonen. Det som sägs nu kommer inte med.';
    } else micWarning = '';
    updateQueueStatus();
  };
  stream.getAudioTracks().forEach((t) => {
    t.onended = () => { if (recording) { note = 'Mikrofonen stängdes av telefonen. Inspelningen stoppades, texten finns kvar.'; noteErr = true; stopRecording(); } };
    t.onmute = () => { micWarning = 'Mikrofonen är avstängd av telefonen, till exempel av ett samtal. Det som sägs nu kommer inte med.'; updateQueueStatus(); };
    t.onunmute = () => { micWarning = ''; updateQueueStatus(); };
  });

  recording = true;
  recStartedAt = Date.now();
  emittedSamples = 0;
  previewAt = 0; recent = [];
  document.body.classList.add('recording');
  ui.recBtn.classList.add('on');
  ui.recLabel.textContent = 'Stoppa';
  ui.recBtn.setAttribute('aria-label', 'Stoppa inspelning');
  timerHandle = setInterval(tickTimer, 500);
  tickTimer();
  requestWakeLock();
  updateQueueStatus();
}

function stopRecording() {
  if (!recording) return;
  recording = false;
  // Skicka det som är kvar.
  if (bufLen > 0) emitChunk(bufLen);
  teardownAudio();
  document.body.classList.remove('recording');
  ui.recBtn.classList.remove('on');
  ui.recLabel.textContent = 'Spela in';
  ui.recBtn.setAttribute('aria-label', 'Starta inspelning');
  ui.meterBar.style.width = '0%';
  clearInterval(timerHandle);
  releaseWakeLock();
  updateQueueStatus();
}

function teardownAudio() {
  try { if (srcNode) srcNode.disconnect(); } catch {}
  try { if (procNode) { procNode.onaudioprocess = null; procNode.disconnect(); } } catch {}
  try { if (muteNode) muteNode.disconnect(); } catch {}
  if (stream) stream.getTracks().forEach((t) => t.stop());
  if (ctx) ctx.close().catch(() => {});
  stream = ctx = srcNode = procNode = muteNode = null;
  buf.fill(0);
  bufLen = 0;
  rsSum = 0; rsCnt = 0;
}

function tickTimer() {
  ui.timer.textContent = clock((Date.now() - recStartedAt) / 1000);
}
function clock(sec) {
  const s = Math.floor(sec);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch { wakeLock = null; }
}
function releaseWakeLock() {
  try { if (wakeLock) wakeLock.release(); } catch {}
  wakeLock = null;
}

ui.recBtn.addEventListener('click', () => {
  if (!modelReady || starting) return;
  if (recording) {
    if (Date.now() - recStartedAt < 1000) return; // råkat dubbeltryck ska inte stoppa direkt
    stopRecording();
  } else startRecording();
});

function updateQueueStatus() {
  showActions();
  if (!modelReady) return;
  let t, err = false;
  if (recording && micWarning) {
    t = micWarning; err = true;
  } else if (recording) {
    t = pendingChunks > 1 ? `Spelar in. ${pendingChunks} delar väntar på att bli text.`
      : needBreak ? 'Fortsätter i samma text. Är det en ny patient? Stoppa och radera först.'
      : farAway() ? 'Många osäkra ord. Flytta telefonen närmare den som pratar.'
      : previewOn ? 'Spelar in.' : 'Spelar in. Texten kommer ungefär var tjugonde sekund.';
  } else if (pendingChunks > 0) {
    t = pendingChunks === 1 ? 'Gör om det sista till text, vänta...' : `Gör om ${pendingChunks} delar till text, vänta...`;
  } else if (note) {
    t = note; err = noteErr;
  } else {
    t = ui.transcript.value ? 'Klar.' : 'Redo att spela in.';
  }
  ui.switchBtn.disabled = recording || pendingChunks > 0;
  setStatus(ui.queueStatus, t, err);
}

// Uppmätt: 2 till 5 procent osäkra ord när telefonen ligger nära, 12 till 16 procent i ett ekande rum.
function farAway() {
  const w = recent.reduce((a, r) => a + r[0], 0), u = recent.reduce((a, r) => a + r[1], 0);
  return w >= 25 && u / w > 0.09;
}

// ---------- Text ----------
function appendText(text) {
  const ta = ui.transcript;
  const focused = document.activeElement === ta;
  const selS = ta.selectionStart, selE = ta.selectionEnd;
  const atBottom = ta.scrollTop + ta.clientHeight >= ta.scrollHeight - 30;
  let sep = '';
  if (ta.value.trim()) {
    if (needBreak) sep = /\n\n$/.test(ta.value) ? '' : (/\n$/.test(ta.value) ? '\n' : '\n\n');
    else sep = /\s$/.test(ta.value) ? '' : ' ';
  }
  needBreak = false;
  ta.value += sep + text;
  if (focused) ta.setSelectionRange(selS, selE);
  if (atBottom) ta.scrollTop = ta.scrollHeight;
  textChanged();
}

function updateWordCount() {
  const n = ui.transcript.value.trim() ? ui.transcript.value.trim().split(/\s+/).length : 0;
  ui.wordCount.textContent = `${n} ord`;
}
ui.transcript.addEventListener('input', textChanged);

function textChanged() {
  updateWordCount();
  showActions();
  showHints();
}

// Förslag på felstavade läkemedel. Inget ändras förrän användaren trycker på förslaget.
const declined = new Set();
// Knapparna visas så fort det finns något att radera, även ljud som ännu inte blivit text.
function showActions() {
  document.body.classList.toggle('hasText', ui.transcript.value.trim().length > 0 || pendingChunks > 0);
}

function showHints() {
  const list = suggest(ui.transcript.value).filter((h) => !declined.has(h.found.toLowerCase())).slice(0, 6);
  ui.hints.replaceChildren();
  ui.hints.hidden = !list.length;
  if (!list.length) return;
  const title = document.createElement('p');
  title.textContent = 'Menade du läkemedlet? Tryck för att byta.';
  ui.hints.append(title);
  for (const h of list) {
    const row = document.createElement('div');
    const yes = document.createElement('button'), no = document.createElement('button');
    yes.textContent = `${h.found} → ${h.name}`;
    yes.className = 'swap';
    yes.addEventListener('click', () => { replaceWord(h); });
    no.textContent = 'Nej';
    no.setAttribute('aria-label', `Behåll ${h.found}`);
    no.addEventListener('click', () => { declined.add(h.found.toLowerCase()); showHints(); });
    row.append(yes, no);
    ui.hints.append(row);
  }
}
function replaceWord({ found, name }) {
  const esc = found.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![\\p{L}])${esc}(?![\\p{L}])(\\(\\?\\))?`, 'giu');
  ui.transcript.value = ui.transcript.value.replace(re, () => name);
  textChanged();
}

ui.copyBtn.addEventListener('click', async () => {
  const text = ui.transcript.value;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
    ui.copyBtn.textContent = 'Kopierat';
  } catch {
    ui.transcript.select();
    ui.copyBtn.textContent = 'Markerat, kopiera manuellt';
  }
  setTimeout(() => { ui.copyBtn.textContent = 'Kopiera'; }, 2500);
});

let wipeArmed = null;
ui.wipeBtn.addEventListener('click', () => {
  if (!wipeArmed) {
    ui.wipeBtn.textContent = 'Tryck igen för att radera';
    wipeArmed = setTimeout(() => { wipeArmed = null; ui.wipeBtn.textContent = 'Radera allt'; }, 3000);
    return;
  }
  clearTimeout(wipeArmed);
  wipeArmed = null;
  // Töm även urklippet om texten kopierats härifrån, annars ligger den kvar där.
  if (copied) {
    navigator.clipboard.writeText(' ').then(
      () => { note = 'Allt är raderat, även urklippet.'; updateQueueStatus(); },
      () => { note = 'Texten är raderad, men urklippet gick inte att tömma. Kopiera något annat.'; noteErr = true; updateQueueStatus(); });
  }
  wipeAll('Allt är raderat.');
});

const SIZES = ['20px', '25px', '30px'];
let sizeIdx = 0;
ui.sizeBtn.addEventListener('click', () => {
  sizeIdx = (sizeIdx + 1) % SIZES.length;
  ui.transcript.style.fontSize = ui.live.style.fontSize = SIZES[sizeIdx];
});

function wipeAll(message) {
  if (recording) stopRecording();
  epoch++;
  seq = 0;
  pendingChunks = 0;
  emittedSamples = 0;
  if (worker) worker.postMessage({ type: 'wipe' });
  setLive('');
  previewBusy = false; previewAt = 0; recent = [];
  buf.fill(0);
  bufLen = 0;
  ui.transcript.value = '';
  ui.timer.textContent = '00:00';
  ui.wipeBtn.textContent = 'Radera allt';
  declined.clear();
  textChanged();
  copied = false;
  needBreak = false;
  note = message; noteErr = false;
  updateQueueStatus();
  ui.wipeInfo.textContent = '';
}

// ---------- Automatisk radering ----------
['pointerdown', 'keydown', 'input', 'scroll', 'touchstart'].forEach((ev) =>
  document.addEventListener(ev, () => { lastActivity = Date.now(); }, { passive: true, capture: true }));

function checkAutoWipe() {
  const limit = Number(ui.autoWipe.value) * 60 * 1000;
  const hasData = ui.transcript.value.length > 0 || pendingChunks > 0;
  if (recording || !hasData) { ui.wipeInfo.textContent = ''; return; }
  const left = limit - (Date.now() - lastActivity);
  if (left <= 0) {
    wipeAll('Texten raderades automatiskt efter inaktivitet.');
  } else {
    ui.wipeInfo.textContent = `Texten raderas om ${Math.ceil(left / 60000)} min om du inte rör sidan.`;
  }
}
setInterval(checkAutoWipe, 15000);
ui.autoWipe.addEventListener('change', checkAutoWipe);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    checkAutoWipe();
    if (recording) {
      requestWakeLock();
      if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
    }
  }
});

// Fråga innan sidan laddas om av misstag medan det finns text eller en inspelning.
window.addEventListener('beforeunload', (e) => {
  if (recording || pendingChunks > 0 || ui.transcript.value.trim()) e.preventDefault();
});

window.addEventListener('pagehide', () => {
  // Nollställ allt när sidan lämnas.
  wipeAll('');
});

if (!window.isSecureContext) {
  setStatus(ui.loadStatus, 'Sidan måste öppnas via en https-adress för att mikrofonen ska fungera.', true);
} else {
  prepareModel();
}

async function modelUrls() {
  if (!('caches' in window) || !(await caches.has('transformers-cache'))) return [];
  return (await (await caches.open('transformers-cache')).keys()).map((r) => r.url);
}

// Välj de minsta filerna som telefonen klarar, men ladda inte ner på nytt om större redan finns.
async function filesFor(size, device) {
  if (device === 'wasm') return { encoder: 'q8', decoder: 'q8' };
  if (!gpu.f16) return { encoder: 'q4', decoder: 'q4' };
  try {
    const urls = (await modelUrls()).filter((u) => u.includes(`kb-whisper-${size}-`));
    const has = (f) => urls.some((u) => u.endsWith(f) || u.endsWith(f + '?klar'));
    if (!has('merged_q4f16.onnx') && has('merged_q4.onnx')) return { encoder: has('/encoder_model.onnx') ? 'fp32' : 'q4', decoder: 'q4' };
  } catch {}
  return { encoder: 'q4', decoder: 'q4f16' };
}

function showSize() {
  ui.sizeInfo.textContent = `Laddar ner ${SIZE_MB[ui.modelSelect.value]} MB, en enda gång. Använd wifi.`;
}
ui.modelSelect.addEventListener('change', showSize);

// Lappen "laddar" gör att en modell som är för stor för telefonen inte startas om och om igen.
// Den skrivs av worker.js, innehåller bara modellens namn och steg, och tas bort när modellen är igång.
const OLD_MARK = new URL('./_laddar', location.href).href; // från versionen som krävde mycket mer minne
const MARK = new URL('./_startar', location.href).href;
async function clearMarker() {
  try {
    if (await caches.has('transformers-cache')) await (await caches.open('transformers-cache')).delete(MARK);
  } catch {}
}

// Visas bara när något gått fel, så att felet går att hitta från en skärmbild.
function showTech(text) {
  const ua = navigator.userAgent;
  const pick = (re) => (ua.match(re) || [])[0];
  const parts = [text, pick(/iPhone OS [\d_]+/) || pick(/Android [\d.]+/), pick(/CriOS\/[\d.]+/), pick(/Version\/[\d.]+/),
    `skärm ${screen.width}x${screen.height}@${devicePixelRatio}`, gpu.ok ? `GPU ja${gpu.f16 ? ', f16' : ''}` : 'GPU nej',
    navigator.standalone ? 'hemskärm' : 'webbläsare', 'version 28 dec D'];
  ui.tech.textContent = 'Teknisk info: ' + parts.filter(Boolean).join(', ');
  ui.tech.hidden = false;
}

// Finns modellen redan i telefonen laddas den direkt, utan knapptryck och utan ny nedladdning.
// Annars föreslås den modell som telefonen klarar.
async function prepareModel() {
  ui.loadBtn.disabled = true;
  try {
    const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
    if (adapter) gpu = { ok: true, f16: !!(adapter.features && adapter.features.has('shader-f16')) };
  } catch {}
  ui.loadBtn.disabled = false;
  if (!gpu.ok) {
    ui.modelSelect.value = 'base';
    for (const o of ui.modelSelect.options) o.disabled = o.value !== 'base';
    SIZE_MB.base = 185;
    setStatus(ui.loadStatus, 'Den här telefonen är långsam på att göra text. Uppdatera till iOS 26 om det går, då blir det mycket snabbare och bättre.');
  }
  showSize();
  try {
    const urls = await modelUrls();
    if (urls.includes(OLD_MARK)) await (await caches.open('transformers-cache')).delete(OLD_MARK);
    const have = Object.keys(NAMES).filter((n) => urls.some((u) => u.includes(`kb-whisper-${n}-`) && /decoder_model_merged[^?]*\.onnx(\?klar)?$/.test(u)));
    if (urls.includes(MARK)) {
      // Sidan dog medan modellen startade, nästan alltid för att minnet tog slut.
      const cache = await caches.open('transformers-cache');
      const raw = await (await cache.match(MARK)).text();
      let size = raw, step = '';
      try { ({ size, step } = JSON.parse(raw)); } catch {}
      showTech(`${NAMES[size]} stannade vid ${step || 'start'}`);
      await clearMarker();
      const next = SMALLER[size];
      if (gpu.ok && next) ui.modelSelect.value = next;
      showSize();
      setStatus(ui.loadStatus, next
        ? `${NAMES[size]} startade inte klart. Troligen räckte telefonens arbetsminne (RAM) inte till. Det har inget med lagringsutrymme eller iCloud att göra. Stäng andra flikar och appar och tryck Kom igång. ${NAMES[next]} är vald i stället.`
        : 'Modellen startade inte klart. Troligen räckte telefonens arbetsminne (RAM) inte till, det har inget med lagringsutrymme att göra. Stäng andra flikar och appar, starta om telefonen och tryck Kom igång igen.', true);
      return;
    }
    if (have.length !== 1 || (!gpu.ok && have[0] !== 'base')) return;
    ui.modelSelect.value = have[0];
    showSize();
    ui.loadBtn.click();
  } catch { /* cachen är inte tillgänglig, användaren laddar manuellt */ }
}

// Behåll bara modellen som används, så att den laddas automatiskt nästa gång och inte tar dubbel
// plats. Ber också webbläsaren att inte rensa den. Rör bara modellfiler.
async function keepOnlyModel(size) {
  try {
    if (navigator.storage && navigator.storage.persist) await navigator.storage.persist();
    if (!(await caches.has('transformers-cache'))) return;
    const cache = await caches.open('transformers-cache');
    for (const r of await cache.keys()) {
      if (r.url.includes('kb-whisper-') && !r.url.includes(`kb-whisper-${size}`)) await cache.delete(r);
    }
  } catch { /* gör inget, modellen fungerar ändå */ }
}
