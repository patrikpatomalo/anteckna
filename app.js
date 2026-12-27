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
};

let worker = null;
let modelReady = false;
let epoch = 0;
let seq = 0;
let pendingChunks = 0;
let note = '', noteErr = false;   // besked som ska stå kvar tills nästa inspelning
let micWarning = '';               // visas så länge mikrofonen är avbruten
let copied = false;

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
      setStatus(ui.loadStatus, `Laddar ner modellen: ${pct} % (${Math.round(m.loaded / 1e6)} av ${Math.round(m.total / 1e6)} MB)`);
      break;
    }
    case 'status':
      setStatus(ui.loadStatus, m.text);
      break;
    case 'ready':
      modelReady = true;
      ui.progressWrap.hidden = true;
      setStatus(ui.loadStatus, m.device === 'webgpu'
        ? '' : 'Telefonen saknar grafikstöd för modellen, så texten kan komma med fördröjning.');
      ui.readyText.textContent = `Taligenkänningen är redo (${ui.modelSelect.value === 'small' ? 'Noggrann' : 'Snabb'})`;
      ui.setupCard.classList.add('ready');
      keepOnlyModel(ui.modelSelect.value);
      ui.loadBtn.textContent = 'Modellen är laddad';
      ui.loadBtn.disabled = true;
      ui.modelSelect.disabled = true;
      ui.recBtn.disabled = false;
      updateQueueStatus();
      break;
    case 'error':
      setStatus(ui.loadStatus, /locate file|fetch|network|load failed/i.test(m.text)
        ? 'Kunde inte hämta modellen. Kontrollera att telefonen har internet (helst wifi) för första nedladdningen och försök igen.'
        : m.text + ' Försök igen, eller välj Snabb.', true);
      ui.loadBtn.disabled = false;
      ui.modelSelect.disabled = false;
      ui.loadBtn.textContent = 'Försök igen';
      break;
    case 'queue':
      updateQueueStatus();
      break;
    case 'result': {
      const [ep] = String(m.id).split('-');
      if (Number(ep) !== epoch) return; // resultat från före en radering ignoreras
      pendingChunks = Math.max(0, pendingChunks - 1);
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
  if (!worker) {
    worker = createWorker();
    worker.onmessage = onWorkerMessage;
    worker.onerror = () => {
      if (modelReady) {
        // Kraschade under användning, oftast slut på minne. Texten ligger kvar på sidan.
        const wasRecording = recording;
        if (recording) stopRecording();
        if (pendingChunks > 0) appendText('[här saknas ljud, taligenkänningen stannade]');
        ui.setupCard.classList.remove('ready');
        modelReady = false;
        pendingChunks = 0;
        try { worker.terminate(); } catch {}
        worker = null;
        ui.recBtn.disabled = true;
        ui.loadBtn.disabled = false;
        ui.modelSelect.disabled = false;
        ui.loadBtn.textContent = 'Ladda om modellen';
        setStatus(ui.loadStatus, 'Taligenkänningen stannade, troligen för att telefonen fick slut på minne. Texten finns kvar. Ladda om modellen, eller välj Snabb om du använde Noggrann.', true);
        setStatus(ui.queueStatus, wasRecording ? 'Inspelningen stoppades. Det senaste ljudet kom inte med.' : 'Ladda om modellen för att fortsätta.', true);
      } else {
        try { worker.terminate(); } catch {}
        worker = null;
        setStatus(ui.loadStatus, 'Bakgrundsprocessen kunde inte starta. Uppdatera iOS till version 26 eller senare och försök igen.', true);
        ui.loadBtn.disabled = false;
        ui.modelSelect.disabled = false;
        ui.loadBtn.textContent = 'Försök igen';
      }
    };
  }
  ui.loadBtn.disabled = true;
  ui.modelSelect.disabled = true;
  ui.progressWrap.hidden = false;
  setStatus(ui.loadStatus, 'Startar...');
  worker.postMessage({ type: 'load', size: ui.modelSelect.value });
});

ui.switchBtn.addEventListener('click', () => {
  if (recording || starting || pendingChunks > 0) return;
  if (worker) worker.terminate();
  worker = null;
  modelReady = false;
  ui.setupCard.classList.remove('ready');
  ui.recBtn.disabled = true;
  ui.loadBtn.disabled = false;
  ui.modelSelect.disabled = false;
  ui.loadBtn.textContent = 'Ladda modell';
  setStatus(ui.loadStatus, '');
  setStatus(ui.queueStatus, 'Ladda modellen först');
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
  if (peak < 0.002) return false;                       // i praktiken helt tyst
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
  if (chunk.length < SR * 0.3 || !hasSpeech(chunk)) { chunk.fill(0); return; }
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
  lastActivity = Date.now();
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
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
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
  srcNode.connect(procNode);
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
  if (!modelReady) return;
  let t, err = false;
  if (recording && micWarning) {
    t = micWarning; err = true;
  } else if (recording) {
    t = pendingChunks > 1 ? `Spelar in. ${pendingChunks} delar väntar på att bli text.`
      : needBreak ? 'Fortsätter i samma text. Är det en ny patient? Stoppa och radera först.'
      : 'Spelar in. Texten kommer ungefär var tjugonde sekund.';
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
  updateWordCount();
}

function updateWordCount() {
  const n = ui.transcript.value.trim() ? ui.transcript.value.trim().split(/\s+/).length : 0;
  ui.wordCount.textContent = `${n} ord`;
}
ui.transcript.addEventListener('input', updateWordCount);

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

const SIZES = ['16px', '20px', '25px'];
let sizeIdx = 0;
ui.sizeBtn.addEventListener('click', () => {
  sizeIdx = (sizeIdx + 1) % SIZES.length;
  ui.transcript.style.fontSize = SIZES[sizeIdx];
});

function wipeAll(message) {
  if (recording) stopRecording();
  epoch++;
  seq = 0;
  pendingChunks = 0;
  emittedSamples = 0;
  if (worker) worker.postMessage({ type: 'wipe' });
  buf.fill(0);
  bufLen = 0;
  ui.transcript.value = '';
  ui.timer.textContent = '00:00';
  ui.wipeBtn.textContent = 'Radera allt';
  updateWordCount();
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

window.addEventListener('pagehide', () => {
  // Nollställ allt när sidan lämnas.
  wipeAll('');
});

if (!window.isSecureContext) {
  setStatus(ui.loadStatus, 'Sidan måste öppnas via en https-adress för att mikrofonen ska fungera.', true);
} else {
  prepareModel();
}

// Finns modellen redan i telefonen laddas den direkt, utan knapptryck och utan ny nedladdning.
// Annars föreslås den modell som telefonen klarar. Läser bara modellcachen.
async function prepareModel() {
  try {
    if ('caches' in window && await caches.has('transformers-cache')) {
      const cache = await caches.open('transformers-cache');
      const urls = (await cache.keys()).map((r) => r.url);
      const has = (name) => urls.some((u) => u.includes(name) && u.includes('decoder_model_merged'));
      const base = has('kb-whisper-base'), small = has('kb-whisper-small');
      if (base !== small) {
        ui.modelSelect.value = base ? 'base' : 'small';
        ui.loadBtn.click();
        return;
      }
    }
  } catch { /* cachen är inte tillgänglig, användaren laddar manuellt */ }
  let gpu = null;
  try { gpu = navigator.gpu ? await navigator.gpu.requestAdapter() : null; } catch {}
  if (!gpu && !modelReady && !ui.loadBtn.disabled) {
    ui.modelSelect.value = 'base';
    setStatus(ui.loadStatus, 'Den här telefonen saknar grafikstöd för modellen (kommer med iOS 26). Därför är Snabb förvald. Det fungerar, men texten kommer långsammare.');
  }
}

// Behåll bara modellen som används, så att den laddas automatiskt nästa gång och inte tar dubbel
// plats. Ber också webbläsaren att inte rensa den. Rör bara modellfiler.
async function keepOnlyModel(size) {
  try {
    if (navigator.storage && navigator.storage.persist) await navigator.storage.persist();
    if (!(await caches.has('transformers-cache'))) return;
    const cache = await caches.open('transformers-cache');
    const other = size === 'small' ? 'kb-whisper-base' : 'kb-whisper-small';
    for (const r of await cache.keys()) if (r.url.includes(other)) await cache.delete(r);
  } catch { /* gör inget, modellen fungerar ändå */ }
}
