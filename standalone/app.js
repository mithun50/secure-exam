// app.js — exam flow: start or resume → one licence → show questions one at a time, preloading the rest.
import { buildProtectedVideo, probeEncoder } from './secure-video.js';
import { SecurePlayer, psshBoxes, hex2b } from './eme.js';
import { renderQuestion } from './render.js';

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const STORE_KEY = 'secure-exam-token';
const DRM_NAMES = { widevine: 'Widevine', playready: 'PlayReady', clearkey: 'ClearKey (test only)' };
const BANNERS = {
  clearkey: 'Test mode (ClearKey): questions are encrypted, but screenshots are not blocked.',
  'widevine-test': "Google's public Widevine test server: for trying hardware protection only. Don't use it for real exams."
};

const video = $('qv');
let config = { codeRequired: false };
let exam = null, token = null, kid = null, key = null, pssh = null;
let cur = -1, target = 0, forceShow = false, navRun = null, busy = false;
let built = [], answers = {}, lastSeq = 0;
const pending = new Set();
let deadline = 0, timerId = null, finishing = false, finished = false;

const player = new SecurePlayer(video, {
  authHeader: () => token ? { Authorization: 'Bearer ' + token } : {},
  onProblem: msg => stageError(msg)
});

// ---------- storage (lets a reload reopen the same exam) ----------
function store(t) { try { t ? localStorage.setItem(STORE_KEY, t) : localStorage.removeItem(STORE_KEY) } catch { } }
function stored() { try { return localStorage.getItem(STORE_KEY) } catch { return null } }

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
      body: method === 'GET' ? undefined : JSON.stringify(body || {})
    });
  } catch { const e = new Error('No connection to the exam server.'); e.status = 0; throw e }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || `Server error ${r.status}`); e.status = r.status; throw e }
  return j;
}

// ---------- build one question (render → encode → encrypt) ----------
function build(i) {
  if (built[i]) return built[i];
  const q = exam.questions[i];
  const p = (async () => {
    const t0 = performance.now();
    const canvas = renderQuestion(q, i, exam.questions.length);
    const t1 = performance.now();
    const seg = await buildProtectedVideo(canvas, { kid, key, scheme: exam.drm.scheme, pssh });
    seg.ms.render = t1 - t0;
    logTime(`Q${i + 1} draw + encode + encrypt`, seg.ms.render + seg.ms.encode + seg.ms.encrypt);
    return seg;
  })();
  built[i] = p;
  p.catch(() => { if (built[i] === p) built[i] = null }); // a failed build can be retried
  return p;
}

async function preloadAll() {
  for (let i = 0; i < exam.questions.length; i++) {
    try { await build(i) } catch (err) { console.error(`Preparing question ${i + 1} failed`, err) }
  }
  if (built.every(Boolean)) key = null; // every question is encrypted: drop the raw key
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
      const seg = await build(t);
      if (t !== target) continue;
      const waited = performance.now() - t0;
      const { ms } = await player.show(seg);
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
  $('prev').disabled = busy || cur <= 0;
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

// ---------- answers: latest choice wins, retried, never lost at submit ----------
$('opts').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b || cur < 0 || finishing || finished) return;
  const q = exam.questions[cur], k = +b.dataset.k;
  lastSeq = Math.max(Date.now(), lastSeq + 1);
  answers[q.id] = { choice: k, seq: lastSeq };
  for (const x of $('opts').children) x.setAttribute('aria-pressed', x === b);
  save(q.id);
});

function save(qid) {
  const a = answers[qid];
  const p = (async () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (answers[qid] !== a || finishing) return; // superseded, or submit will carry it
      try { await api('/api/answer', { questionId: qid, choice: a.choice, seq: a.seq }); a.saved = true; return }
      catch (err) { if (err.status === 400 || err.status === 403 || err.status === 401) break; await sleep(500 * 2 ** attempt) }
    }
  })();
  pending.add(p);
  p.finally(() => { pending.delete(p); showSaveState() });
  showSaveState();
}

function showSaveState() {
  const el = $('saveMsg');
  const unsaved = Object.values(answers).filter(a => !a.saved).length;
  el.classList.toggle('bad', !pending.size && unsaved > 0);
  el.textContent = pending.size ? 'Saving…'
    : unsaved ? `${unsaved} answer${unsaved > 1 ? 's' : ''} not saved yet. They will be sent when you submit.`
      : Object.keys(answers).length ? 'All answers saved.' : '';
}

// ---------- submit ----------
function openConfirm(timeUp = false) {
  const n = exam.questions.length, answered = exam.questions.filter(q => answers[q.id]).length;
  $('confirmTitle').textContent = timeUp ? 'Time is up' : 'Submit your exam?';
  $('confirmMsg').textContent = timeUp ? 'Your answers are being sent.'
    : answered === n ? `You have answered all ${n} questions.` : `You have answered ${answered} of ${n} questions. Unanswered questions get no marks.`;
  $('confirmErr').textContent = '';
  $('confirmNo').hidden = timeUp;
  $('confirm').hidden = false;
  $('confirmYes').focus();
}
$('confirmNo').onclick = () => { $('confirm').hidden = true; $('next').focus() };
$('confirmYes').onclick = () => submit(false);

async function submit(auto) {
  if (finishing || finished) return;
  finishing = true; updateNav();
  $('confirmYes').disabled = true;
  if (auto) openConfirm(true);
  try {
    await Promise.race([Promise.allSettled([...pending]), sleep(5000)]);
    const all = Object.fromEntries(Object.entries(answers).map(([id, a]) => [id, { choice: a.choice, seq: a.seq }]));
    let r, lastErr;
    for (let attempt = 0; attempt < 4 && !r; attempt++) {
      try { r = await api('/api/exam/finish', { answers: all, auto }) }
      catch (err) { lastErr = err; if (err.status === 401) break; await sleep(800 * 2 ** attempt) }
    }
    if (!r) throw lastErr;
    finished = true; clearInterval(timerId); store(null);
    await player.close();
    video.removeAttribute('src'); video.load();
    $('confirm').hidden = true;
    setView('done');
    $('score').textContent = r.score !== undefined ? `${r.score} of ${r.total} correct` : `${r.answered} of ${r.total} questions answered`;
    $('doneNote').textContent = r.score !== undefined ? '' : 'Your answers are saved. Results will be shared after the exam.';
  } catch (err) {
    finishing = false; updateNav();
    $('confirm').hidden = false;
    $('confirmNo').hidden = auto;
    $('confirmErr').textContent = `Could not submit: ${err.message} Check your connection, then press Submit again.`;
  } finally { $('confirmYes').disabled = false }
}

// ---------- timer (relative to this device's clock, so clock differences don't matter) ----------
function startTimer(remainingMs) {
  deadline = Date.now() + remainingMs;
  const tick = () => {
    const left = Math.max(0, deadline - Date.now());
    $('timer').textContent = `${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, '0')} left`;
    if (!left && !finishing && !finished) { clearInterval(timerId); submit(true) }
  };
  clearInterval(timerId); tick(); timerId = setInterval(tick, 1000);
}

// ---------- start / resume ----------
async function enter(payload, T = performance.now()) {
  exam = payload;
  answers = Object.fromEntries(Object.entries(payload.answers || {}).map(([id, c]) => [id, { choice: c, seq: 0, saved: true }]));
  kid = hex2b(payload.kid); key = hex2b(payload.key);
  pssh = payload.drm.pssh ? [Uint8Array.from(atob(payload.drm.pssh), c => c.charCodeAt(0))] : psshBoxes(payload.drm, [payload.kid]);
  $('who').textContent = `${exam.candidate} · ${exam.sessionId.slice(0, 8).toUpperCase()}`;
  const banner = BANNERS[payload.drm.mode];
  $('devBanner').hidden = !banner; $('devBanner').textContent = banner || '';
  setStatus('Preparing secure exam…');
  const probe = await probeEncoder(960, 720);
  // Licence and first question in parallel.
  const [lic] = await Promise.all([
    player.open(payload.drm, [payload.kid], probe.codec).then(r => { logTime(`Licence (${r.system})`, r.ms); return r }),
    build(0)
  ]);
  $('drmName').textContent = DRM_NAMES[lic.system] || lic.system;
  setView('exam');
  startTimer(payload.remainingMs);
  preloadAll();
  await go(0);
  logTime('Total until first question', performance.now() - T);
}

async function start(e) {
  e.preventDefault();
  $('startErr').textContent = '';
  if (!window.isSecureContext) return fail(new Error('This exam needs a secure (HTTPS) connection.'));
  const body = config.codeRequired ? { code: $('code').value.trim() } : { name: $('name').value.trim() };
  if (!body.code && !body.name) { (config.codeRequired ? $('code') : $('name')).focus(); return }
  $('startBtn').disabled = true;
  setView('loading'); setStatus('Starting…');
  const T = performance.now();
  try {
    const r = await api('/api/exam/start', body);
    token = r.token; store(token);
    logTime('Start exam (server)', performance.now() - T);
    await enter(r, T);
  } catch (err) {
    console.error(err);
    if (!exam && [400, 403, 409, 429].includes(err.status)) { setView('intro'); $('startErr').textContent = err.message }
    else fail(err);
  } finally { $('startBtn').disabled = false }
}

function fail(err) {
  setView('error');
  $('errMsg').textContent = err.code === 'NO_DRM'
    ? 'This device or browser cannot show the exam with hardware protection. Use Chrome on an Android phone, or Edge on Windows.'
    : err.message;
  $('errDetail').textContent = err.code === 'NO_DRM' ? err.message : '';
}
$('errRetry').onclick = () => location.reload();

// ---------- hide when the exam loses focus (helps where hardware DRM is missing) ----------
function setHidden(v) {
  if (!exam || finished || $('exam').hidden) return;
  $('stage').classList.toggle('covered', v);
  if (v) video.pause(); else video.play().catch(() => { });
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

// ---------- boot: read settings, reopen an exam after a reload ----------
(async () => {
  try { config = await api('/api/config', null, 'GET') } catch { }
  $('nameLabel').hidden = $('name').hidden = config.codeRequired;
  $('name').required = !config.codeRequired;
  $('codeLabel').hidden = $('code').hidden = !config.codeRequired;
  $('code').required = config.codeRequired;
  const saved = stored();
  if (!saved) return;
  token = saved;
  setView('loading'); setStatus('Reopening your exam…');
  try { await enter(await api('/api/exam/resume')) }
  catch (err) {
    if (exam) return fail(err);
    store(null); token = null; setView('intro');
    if (err.status === 409) $('startErr').textContent = err.message;
  }
})();
