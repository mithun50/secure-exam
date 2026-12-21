// app.js — exam flow: start → one licence for all questions → show + preload.
import { buildProtectedVideo, probeEncoder } from './secure-video.js';
import { SecurePlayer, psshBoxes, hex2b } from './eme.js';
import { renderQuestion } from './render.js';

const $ = id => document.getElementById(id);
const video = $('qv'), player = new SecurePlayer(video);
let exam = null, cur = 0, built = [], answers = {}, hiddenByFocus = false, timerId;

// ---------- timing log ----------
const times = [];
function logTime(label, ms) {
  times.push([label, Math.round(ms)]);
  $('times').innerHTML = times.map(([l, m]) => `<li><span>${l}</span><b>${m} ms</b></li>`).join('');
  console.log(`[timing] ${label}: ${Math.round(ms)} ms`);
}

// ---------- api ----------
async function api(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(exam ? { Authorization: 'Bearer ' + exam.token } : {}) }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Server error ${r.status}`);
  return j;
}

// ---------- build one question (render → encode → encrypt) ----------
function build(i) {
  if (built[i]) return built[i];
  const q = exam.questions[i];
  return (built[i] = (async () => {
    const t0 = performance.now();
    const canvas = renderQuestion(q, i, exam.questions.length);
    const t1 = performance.now();
    const seg = await buildProtectedVideo(canvas, { kid: hex2b(q.kid), key: hex2b(q.key), scheme: exam.drm.scheme, pssh: psshBoxes(exam.drm, exam.questions.map(x => x.kid)) });
    q.key = null; // drop the raw key once the question is encrypted
    seg.ms.render = t1 - t0;
    return seg;
  })());
}

async function preloadAll() {
  for (let i = 0; i < exam.questions.length; i++) {
    const seg = await build(i);
    if (!seg.logged) { seg.logged = 1; logTime(`Q${i + 1} draw + encode + encrypt`, seg.ms.render + seg.ms.encode + seg.ms.encrypt) }
  }
}

// ---------- show ----------
async function show(i) {
  cur = i;
  const q = exam.questions[i];
  $('qn').textContent = `Question ${i + 1} of ${exam.questions.length}`;
  $('prev').disabled = i === 0;
  $('next').textContent = i === exam.questions.length - 1 ? 'Finish exam' : 'Next question';
  $('opts').innerHTML = q.options.map((_, k) => {
    const L = String.fromCharCode(65 + k);
    return `<button data-k="${k}" aria-pressed="${answers[q.id] === k}" aria-label="Answer ${L}">${L}</button>`;
  }).join('');
  const t0 = performance.now();
  const seg = await build(i);
  const waited = performance.now() - t0;
  const { ms } = await player.show(seg);
  logTime(`Q${i + 1} on screen${waited > 5 ? '' : ' (preloaded)'}`, waited + ms);
}

// ---------- start ----------
async function start(e) {
  e.preventDefault();
  const name = $('name').value.trim();
  if (!name) { $('name').focus(); return }
  $('startBtn').disabled = true;
  setView('loading'); setStatus('Preparing secure exam…');
  const T = performance.now();
  try {
    exam = await api('/api/exam/start', { name });
    logTime('Start exam (server)', performance.now() - T);
    $('who').textContent = `${exam.candidate} · ${exam.sessionId.slice(0, 8).toUpperCase()}`;
    if (exam.drm.mode === 'clearkey') $('devBanner').hidden = false;
    const probe = await probeEncoder(1280, 720);
    // Licence and first question run in parallel.
    const [lic] = await Promise.all([
      player.open(exam.drm, exam.questions.map(q => q.kid), probe.codec).then(r => { logTime(`Licence (${r.system}, all ${exam.questions.length} keys)`, r.ms); return r }),
      build(0)
    ]);
    $('drmName').textContent = { widevine: 'Widevine', playready: 'PlayReady', clearkey: 'ClearKey (test only)' }[lic.system];
    setView('exam');
    await show(0);
    logTime('Total until first question', performance.now() - T);
    startTimer();
    preloadAll().catch(err => console.error(err));
  } catch (err) {
    console.error(err);
    setView('error');
    $('errMsg').textContent = err.code === 'NO_DRM'
      ? 'This device or browser cannot show the exam with hardware protection. Use Chrome on Android, Edge or Chrome on Windows, or the exam app.'
      : err.message;
    $('errDetail').textContent = err.code === 'NO_DRM' ? err.message : '';
  }
}

// ---------- answers ----------
$('opts').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  const q = exam.questions[cur], k = +b.dataset.k;
  answers[q.id] = k;
  for (const x of $('opts').children) x.setAttribute('aria-pressed', x === b);
  api('/api/answer', { questionId: q.id, choice: k }).catch(err => setStatus('Answer not saved: ' + err.message));
});
$('prev').onclick = () => cur > 0 && show(cur - 1);
$('next').onclick = async () => {
  if (cur < exam.questions.length - 1) return show(cur + 1);
  const r = await api('/api/exam/finish');
  await player.close(); clearInterval(timerId);
  video.removeAttribute('src'); video.load();
  setView('done');
  $('score').textContent = `${r.score} of ${r.total} correct`;
};

// ---------- timer ----------
function startTimer() {
  const tick = () => {
    const left = Math.max(0, exam.expiresAt - Date.now());
    $('timer').textContent = `${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, '0')} left`;
    if (!left) { clearInterval(timerId); $('next').textContent = 'Finish exam'; cur = exam.questions.length - 1; $('next').click() }
  };
  tick(); timerId = setInterval(tick, 1000);
}

// ---------- watermark (HTML overlay: shows on top of the black box in a capture) ----------
const wm = $('wm'), wctx = wm.getContext('2d');
function drawWatermark(t) {
  if (exam && $('exam').hidden === false) {
    const r = wm.getBoundingClientRect(), d = devicePixelRatio || 1;
    if (wm.width !== Math.round(r.width * d)) { wm.width = Math.round(r.width * d); wm.height = Math.round(r.height * d) }
    wctx.clearRect(0, 0, wm.width, wm.height);
    wctx.save(); wctx.globalAlpha = .16; wctx.fillStyle = '#7a7a7a'; wctx.font = `600 ${12 * d}px system-ui,sans-serif`;
    const txt = `${exam.candidate} · ${exam.sessionId.slice(0, 8)} · ${new Date().toLocaleTimeString()}`;
    const step = 260 * d, off = (t / 80) % step;
    wctx.translate(wm.width / 2, wm.height / 2); wctx.rotate(-0.3);
    for (let y = -wm.height; y < wm.height; y += 44 * d) for (let x = -wm.width - step; x < wm.width; x += step) wctx.fillText(txt, x + off + ((y / (44 * d)) % 2 ? step / 2 : 0), y);
    wctx.restore();
  }
  requestAnimationFrame(drawWatermark);
}
requestAnimationFrame(drawWatermark);

// ---------- hide when the exam loses focus (helps where hardware DRM is missing) ----------
function setHidden(v) {
  if (!exam || $('exam').hidden) return;
  hiddenByFocus = v;
  $('stage').classList.toggle('covered', v);
  if (v) video.pause(); else video.play().catch(() => { });
}
document.addEventListener('visibilitychange', () => document.hidden && setHidden(true));
addEventListener('blur', () => setHidden(true));
$('cover').addEventListener('click', () => setHidden(false));
for (const ev of ['contextmenu', 'copy', 'cut', 'dragstart']) document.addEventListener(ev, e => exam && e.preventDefault());
addEventListener('keydown', e => {
  if (!exam) return;
  if (e.key === 'PrintScreen' || ((e.ctrlKey || e.metaKey) && e.shiftKey)) setHidden(true);
  if ((e.ctrlKey || e.metaKey) && ['p', 's'].includes(e.key.toLowerCase())) e.preventDefault();
});

// ---------- view helpers ----------
function setView(v) { for (const id of ['intro', 'loading', 'exam', 'error', 'done']) $(id).hidden = id !== v }
function setStatus(t) { $('status').textContent = t }
$('startForm').addEventListener('submit', start);
$('showTimes').addEventListener('change', e => { $('timesBox').hidden = !e.target.checked });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { });
