// app.js — exam flow: start or resume → one licence → show questions one at a time, preloading the rest.
import { buildProtectedVideo, probeEncoder } from './secure-video.js';
import { SecurePlayer, psshBoxes, hex2b, chooseKeySystem } from './eme.js';
import { renderQuestion } from './render.js';
import { SplitFrameStage } from './fallback.js';

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const STORE_KEY = 'secure-exam-token', ANSWERS_KEY = 'secure-exam-unsaved';
const API_TIMEOUT_MS = 15_000;
const DRM_NAMES = { widevine: 'Widevine', playready: 'PlayReady', clearkey: 'ClearKey (test only)' };
const BANNERS = {
  clearkey: 'Test mode (ClearKey): questions are encrypted, but screenshots are not blocked.',
  'widevine-test': "Google's public Widevine test server: for trying hardware protection only. Don't use it for real exams.",
  fallback: 'This device has no hardware protection, so the exam uses basic protection: screenshots are not blocked, but they only capture part of each question.'
};

const video = $('qv');
const fstage = new SplitFrameStage($('qc'));
let tier = 'drm'; // 'drm' (protected video) or 'fallback' (split-frame canvas)
let config = null;
let exam = null, token = null, kid = null, key = null, pssh = null;
let cur = -1, target = 0, forceShow = false, navRun = null, busy = false;
let built = [], answers = {}, lastSeq = 0;
const pending = new Set();
let deadline = 0, timerId = null, syncId = null, finishing = false, finished = false, timeUp = false, entering = false;

const player = new SecurePlayer(video, {
  authHeader: () => token ? { Authorization: 'Bearer ' + token } : {},
  onProblem: msg => stageError(msg)
});

// ---------- storage: the token (to reopen after a reload) and answers not yet saved ----------
function store(t) { try { t ? localStorage.setItem(STORE_KEY, t) : (localStorage.removeItem(STORE_KEY), localStorage.removeItem(ANSWERS_KEY)) } catch { } }
function stored() { try { return localStorage.getItem(STORE_KEY) } catch { return null } }
function storeUnsaved() {
  try {
    const u = Object.fromEntries(Object.entries(answers).filter(([, a]) => !a.saved).map(([id, a]) => [id, { choice: a.choice, seq: a.seq }]));
    Object.keys(u).length ? localStorage.setItem(ANSWERS_KEY, JSON.stringify({ token, answers: u })) : localStorage.removeItem(ANSWERS_KEY);
  } catch { }
}
function storedUnsaved() {
  try { const v = JSON.parse(localStorage.getItem(ANSWERS_KEY) || 'null'); return v && v.token === token ? v.answers : {} } catch { return {} }
}

// ---------- timing log ----------
const times = [];
function logTime(label, ms) {
  times.push([label, Math.round(ms)]);
  $('times').replaceChildren(...times.map(([l, m]) => { const li = document.createElement('li'), s = document.createElement('span'), b = document.createElement('b'); s.textContent = l; b.textContent = `${m} ms`; li.append(s, b); return li }));
  console.log(`[timing] ${label}: ${Math.round(ms)} ms`);
}

// ---------- api ----------
async function api(path, body, method = 'POST') {
  let r;
  try {
    r = await fetch(path, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: method === 'GET' ? undefined : JSON.stringify(body || {}),
      signal: AbortSignal.timeout ? AbortSignal.timeout(API_TIMEOUT_MS) : undefined
    });
  } catch (err) {
    const e = new Error(err.name === 'TimeoutError' ? 'The exam server did not answer in time.' : 'No connection to the exam server.');
    e.status = 0; throw e;
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || `Server error ${r.status}`); e.status = r.status; throw e }
  return j;
}

// ---------- device check: run BEFORE starting, so an access code isn't used up on a device that can't run the exam ----------
// Returns { tier: 'drm', codec } or, when the device can't do hardware DRM and the exam allows
// it, { tier: 'fallback', reason }.
let deviceOk = null;
function checkDevice() {
  return deviceOk ||= (async () => {
    if (!window.isSecureContext) throw new Error('This exam needs a secure (HTTPS) connection.');
    try {
      if (!navigator.requestMediaKeySystemAccess || !window.MediaSource) { const e = new Error('This browser has no protected-video support.'); e.code = 'NO_DRM'; throw e }
      const probe = await probeEncoder(960, 720);
      if (config?.drm) {
        const ks = await chooseKeySystem(config.drm, probe.codec);
        // Software DRM can't stop screenshots; the split-frame canvas does better there.
        if (!ks.hardware && config.drm.mode !== 'clearkey') { const e = new Error(`Only software DRM (${ks.name} ${ks.robustness || ''}) on this device.`); e.code = 'NO_DRM'; throw e }
      }
      return { tier: 'drm', codec: probe.codec };
    } catch (err) {
      const unsupported = err.code === 'NO_DRM' || /WebCodecs|encode/.test(err.message);
      if (unsupported && config?.fallback !== 'block') return { tier: 'fallback', reason: err.message };
      if (unsupported) err.code = 'NO_DRM';
      throw err;
    }
  })().catch(err => { deviceOk = null; throw err });
}

// ---------- build one question (render → encode → encrypt) ----------
function build(i) {
  if (built[i]) return built[i];
  const q = exam.questions[i];
  const p = (async () => {
    // If the device's encoder can't make a tall frame, lay the question out smaller.
    for (const maxH of [2160, 1920, 1080]) {
      const t0 = performance.now();
      const canvas = renderQuestion(q, i, exam.questions.length, { maxH });
      const t1 = performance.now();
      try {
        const seg = await buildProtectedVideo(canvas, { kid, key, scheme: exam.drm.scheme, pssh });
        seg.ms.render = t1 - t0;
        logTime(`Q${i + 1} draw + encode + encrypt`, seg.ms.render + seg.ms.encode + seg.ms.encrypt);
        return seg;
      } catch (err) {
        if (!/cannot encode/.test(err.message) || canvas.height <= 1080) throw err;
      }
    }
  })();
  built[i] = p;
  p.catch(() => { if (built[i] === p) built[i] = null }); // a failed build can be retried
  return p;
}

async function preloadAll() {
  for (let i = 0; i < exam.questions.length; i++) {
    try { await build(i) } catch (err) { console.error(`Preparing question ${i + 1} failed`, err) }
  }
}

// ---------- navigation: one swap at a time, latest request wins ----------
function go(i, force = false) {
  target = Math.max(0, Math.min(exam.questions.length - 1, i));
  if (force) forceShow = true;
  if (!navRun) navRun = runNav().finally(() => { navRun = null });
  return navRun;
}

async function runNav() {
  setBusy(true);
  try {
    while (cur !== target || forceShow) {
      forceShow = false;
      const t = target, t0 = performance.now();
      let waited = 0, ms;
      if (tier === 'fallback') ({ ms } = fstage.show(renderQuestion(exam.questions[t], t, exam.questions.length)));
      else {
        const seg = await build(t);
        if (t !== target) continue;
        waited = performance.now() - t0;
        ({ ms } = await player.show(seg));
      }
      cur = t;
      renderChrome();
      logTime(`Q${t + 1} on screen${waited > 5 ? '' : ' (preloaded)'}`, waited + ms);
    }
    $('stageErr').hidden = true;
  } catch (err) {
    console.error(err);
    stageError(err.message);
  } finally { setBusy(false) }
}

function renderChrome() {
  const q = exam.questions[cur];
  $('qn').textContent = `Question ${cur + 1} of ${exam.questions.length}`;
  $('opts').replaceChildren(...q.options.map((_, k) => {
    const b = document.createElement('button'), L = String.fromCharCode(65 + k);
    b.dataset.k = k; b.textContent = L; b.setAttribute('aria-label', `Answer ${L}`);
    b.setAttribute('aria-pressed', answers[q.id]?.choice === k);
    return b;
  }));
  updateNav();
}

function setBusy(v) { busy = v; $('stage').setAttribute('aria-busy', v); updateNav() }
function updateNav() {
  if (!exam) return;
  const last = exam.questions.length - 1;
  $('prev').disabled = busy || cur <= 0 || finishing;
  $('next').disabled = busy || cur < 0 || finishing;
  $('next').textContent = cur === last ? 'Finish exam' : 'Next question';
}

function stageError(msg) {
  $('stageErrMsg').textContent = `The question could not be shown: ${msg}`;
  $('stageErr').hidden = false;
}
$('stageRetry').onclick = () => { $('stageErr').hidden = true; go(cur < 0 ? target : cur, true) };
$('prev').onclick = () => cur > 0 && go(cur - 1);
$('next').onclick = () => cur === exam.questions.length - 1 ? openConfirm() : go(cur + 1);

// ---------- answers: latest choice wins, kept on the device until saved, resent until saved ----------
$('opts').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b || cur < 0 || finishing || finished) return;
  const q = exam.questions[cur], k = +b.dataset.k;
  lastSeq = Math.max(Date.now(), lastSeq + 1);
  answers[q.id] = { choice: k, seq: lastSeq };
  storeUnsaved();
  for (const x of $('opts').children) x.setAttribute('aria-pressed', x === b);
  save(q.id);
});

function save(qid) {
  const a = answers[qid];
  if (a.saving) return;
  a.saving = true;
  const p = (async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (answers[qid] !== a || finishing || finished) return; // superseded, or submit carries it
      try { await api('/api/answer', { questionId: qid, choice: a.choice, seq: a.seq }); a.saved = true; storeUnsaved(); return }
      catch (err) { if ([400, 401, 403].includes(err.status)) break; await sleep(500 * 2 ** attempt) }
    }
  })();
  pending.add(p);
  p.finally(() => { a.saving = false; pending.delete(p); showSaveState() });
  showSaveState();
}
const resendUnsaved = () => { if (exam && !finishing && !finished) for (const [id, a] of Object.entries(answers)) if (!a.saved) save(id) };
addEventListener('online', resendUnsaved);
setInterval(resendUnsaved, 20_000);

function showSaveState() {
  const el = $('saveMsg');
  const unsaved = Object.values(answers).filter(a => !a.saved).length;
  el.classList.toggle('bad', !pending.size && unsaved > 0);
  el.textContent = pending.size ? 'Saving…'
    : unsaved ? `${unsaved} answer${unsaved > 1 ? 's' : ''} not saved yet. They are kept on this device and will be sent when the connection returns, or when you submit.`
      : Object.keys(answers).length ? 'All answers saved.' : '';
}

// ---------- submit ----------
function openConfirm() {
  const n = exam.questions.length, answered = exam.questions.filter(q => answers[q.id]).length;
  $('confirmTitle').textContent = timeUp ? 'Time is up' : 'Submit your exam?';
  $('confirmMsg').textContent = timeUp ? 'Your answers are being sent.'
    : answered === n ? `You have answered all ${n} questions.` : `You have answered ${answered} of ${n} questions. Unanswered questions get no marks.`;
  $('confirmErr').textContent = '';
  $('confirmNo').hidden = timeUp;
  $('confirm').hidden = false;
  $('confirmYes').focus();
}
$('confirmNo').onclick = () => { if (finishing) return; $('confirm').hidden = true; $('next').focus() };
$('confirmYes').onclick = () => submit();

async function submit() {
  if (finishing || finished) return;
  finishing = true; updateNav();
  $('confirmYes').disabled = true; $('confirmNo').hidden = true;
  if (timeUp) openConfirm();
  try {
    await Promise.race([Promise.allSettled([...pending]), sleep(5000)]);
    const all = Object.fromEntries(Object.entries(answers).map(([id, a]) => [id, { choice: a.choice, seq: a.seq }]));
    let r, lastErr;
    for (let attempt = 0; attempt < 4 && !r; attempt++) {
      try { r = await api('/api/exam/finish', { answers: all, auto: timeUp }) }
      catch (err) { lastErr = err; if (err.status === 401) break; await sleep(800 * 2 ** attempt) }
    }
    if (!r) throw lastErr;
    finished = true; clearInterval(timerId); clearInterval(syncId); store(null);
    fstage.stop();
    await player.close();
    video.removeAttribute('src'); video.load();
    $('confirm').hidden = true;
    setView('done');
    $('score').textContent = r.score !== undefined ? `${r.score} of ${r.total} correct` : `${r.answered} of ${r.total} questions answered`;
    $('doneNote').textContent = r.score !== undefined ? '' : 'Your answers are saved. Results will be shared after the exam.';
  } catch (err) {
    finishing = false; updateNav();
    $('confirm').hidden = false;
    $('confirmNo').hidden = timeUp;
    $('confirmErr').textContent = `Could not submit: ${err.message} Check your connection, then press Submit again.`;
  } finally { $('confirmYes').disabled = false }
}

// ---------- timer: counts the server's time remaining, re-checked with the server ----------
function setDeadline(remainingMs, receivedAt) { deadline = receivedAt + remainingMs }
function startTimer() {
  const tick = () => {
    const left = Math.max(0, deadline - performance.now());
    $('timer').textContent = `${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, '0')} left`;
    if (!left && !finishing && !finished && !timeUp) { timeUp = true; clearInterval(timerId); submit() }
  };
  clearInterval(timerId); tick(); timerId = setInterval(tick, 1000);
  // performance.now() can stop while a device sleeps: re-sync with the server now and then.
  const sync = async () => {
    if (!exam || finished) return;
    try { const t0 = performance.now(), r = await api('/api/exam/status'); setDeadline(r.remainingMs, t0); tick() } catch { }
  };
  clearInterval(syncId); syncId = setInterval(sync, 60_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sync() });
}

// ---------- start / resume ----------
async function enter(payload, receivedAt, T = performance.now()) {
  exam = payload;
  built = []; cur = -1; target = 0; forceShow = false;
  answers = Object.fromEntries(Object.entries(payload.answers || {}).map(([id, a]) => [id, { choice: a.choice, seq: a.seq || 0, saved: true }]));
  for (const [id, a] of Object.entries(storedUnsaved())) // answers kept on this device win if newer
    if (exam.questions.some(q => q.id === id) && (!answers[id] || a.seq > answers[id].seq)) answers[id] = { choice: a.choice, seq: a.seq };
  lastSeq = Math.max(0, ...Object.values(answers).map(a => a.seq));
  kid = hex2b(payload.kid); key = hex2b(payload.key);
  pssh = payload.drm.pssh ? [Uint8Array.from(atob(payload.drm.pssh), c => c.charCodeAt(0))] : psshBoxes(payload.drm, [payload.kid]);
  setDeadline(payload.remainingMs, receivedAt);
  $('who').textContent = `${exam.candidate} · ${exam.sessionId.slice(0, 8).toUpperCase()}`;
  setStatus('Preparing secure exam…');
  const dev = await checkDevice();
  tier = dev.tier;
  const banner = BANNERS[tier === 'fallback' ? 'fallback' : payload.drm.mode];
  $('devBanner').hidden = !banner; $('devBanner').textContent = banner || '';
  $('qv').hidden = tier === 'fallback'; $('qc').hidden = tier !== 'fallback';
  if (tier === 'fallback') {
    console.warn('Using basic protection:', dev.reason);
    $('drmName').textContent = 'basic protection';
  } else {
    // Licence and first question in parallel.
    const [lic] = await Promise.all([
      player.open(payload.drm, [payload.kid], dev.codec, pssh).then(r => { logTime(`Licence (${r.system} ${r.robustness || ''})`, r.ms); return r }),
      build(0)
    ]);
    $('drmName').textContent = DRM_NAMES[lic.system] || lic.system;
  }
  setView('exam');
  if (document.hidden || !document.hasFocus()) setHidden(true);
  startTimer();
  resendUnsaved();
  if (tier === 'drm') preloadAll();
  await go(0);
  logTime('Total until first question', performance.now() - T);
}

async function start(e) {
  e.preventDefault();
  if (entering || exam) return;
  $('startErr').textContent = '';
  const body = config.codeRequired ? { code: $('code').value.trim() } : { name: $('name').value.trim() };
  if (!body.code && !body.name) { (config.codeRequired ? $('code') : $('name')).focus(); return }
  entering = true; $('startBtn').disabled = true;
  setView('loading'); setStatus('Checking this device…');
  const T = performance.now();
  try {
    const dev = await checkDevice(); // before the access code is used up
    setStatus('Starting…');
    const t0 = performance.now();
    const r = await api('/api/exam/start', { ...body, protection: dev.tier === 'fallback' ? 'fallback' : 'hardware' });
    token = r.token; store(token);
    logTime('Start exam (server)', performance.now() - T);
    await enter(r, t0, T);
  } catch (err) {
    console.error(err);
    if (!exam && [400, 403, 409, 429].includes(err.status)) { setView('intro'); $('startErr').textContent = err.message }
    else fail(err);
  } finally { entering = false; $('startBtn').disabled = false }
}

function fail(err) {
  setView('error');
  $('errMsg').textContent = err.code === 'NO_DRM'
    ? 'This exam needs hardware protection, which this device or browser does not have. Try Chrome (not an in-app browser, not incognito) on another Android phone, or Edge on Windows. Open /check.html on this device to see why.'
    : err.message;
  $('errDetail').textContent = err.code === 'NO_DRM' ? err.message : '';
}
$('errRetry').onclick = () => location.reload();

// ---------- hide when the exam loses focus (helps where hardware DRM is missing) ----------
function setHidden(v) {
  if (!exam || finished || $('exam').hidden) return;
  $('stage').classList.toggle('covered', v);
  if (tier === 'fallback') fstage.pause(v);
  else if (v) video.pause(); else video.play().catch(() => { });
}
document.addEventListener('visibilitychange', () => document.hidden && setHidden(true));
addEventListener('blur', () => setHidden(true));
$('cover').addEventListener('click', () => setHidden(false));
for (const ev of ['contextmenu', 'copy', 'cut', 'dragstart']) document.addEventListener(ev, e => exam && e.preventDefault());
const captureKeys = e => {
  if (!exam) return;
  if (e.key === 'PrintScreen' || ((e.ctrlKey || e.metaKey) && e.shiftKey)) setHidden(true); // Windows sends PrintScreen on keyup only
  if (e.type === 'keydown' && (e.ctrlKey || e.metaKey) && ['p', 's'].includes(e.key.toLowerCase())) e.preventDefault();
};
addEventListener('keydown', captureKeys);
addEventListener('keyup', captureKeys);
addEventListener('beforeunload', e => { if (exam && !finished) { e.preventDefault(); e.returnValue = '' } });

// ---------- view helpers ----------
function setView(v) { for (const id of ['intro', 'loading', 'exam', 'error', 'done']) $(id).hidden = id !== v }
function setStatus(t) { $('status').textContent = t }
$('startForm').addEventListener('submit', start);
$('showTimes').addEventListener('change', e => { $('timesBox').hidden = !e.target.checked });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { });

// ---------- boot: read settings, reopen an exam after a reload, else show the start form ----------
(async () => {
  setView('loading'); setStatus('Loading…');
  try { config = await api('/api/config', null, 'GET') }
  catch (err) { return fail(new Error(`${err.message} Check your connection and try again.`)) }
  $('nameLabel').hidden = $('name').hidden = config.codeRequired;
  $('name').required = !config.codeRequired;
  $('codeLabel').hidden = $('code').hidden = !config.codeRequired;
  $('code').required = config.codeRequired;
  const saved = stored();
  if (!saved) return setView('intro');
  token = saved; entering = true;
  setStatus('Reopening your exam…');
  try {
    const dev = await checkDevice().catch(() => ({ tier: 'fallback' }));
    const t0 = performance.now(), r = await api('/api/exam/resume', { protection: dev.tier === 'fallback' ? 'fallback' : 'hardware' });
    await enter(r, t0);
  }
  catch (err) {
    console.error(err);
    if (!exam && (err.status === 401 || err.status === 409)) { // the exam really is over or gone
      store(null); token = null; setView('intro');
      if (err.status === 409) $('startErr').textContent = err.message;
    } else fail(err); // network or server trouble: keep the token, offer "Try again"
  } finally { entering = false }
})();
