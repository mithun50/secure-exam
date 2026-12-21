// End-to-end test in headless Chromium (ClearKey mode). Usage: node test/e2e.js [cenc|cbcs]
// - checks the question ON SCREEN is the one the page says it is (image match against a reference render)
// - fast double-clicks, resume after reload, a full submit with the right score
// - ffmpeg must decrypt the browser-made file to the reference image, and must fail with a wrong key
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startServer, check, failures, ROOT } from './helpers.js';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const scheme = process.argv[2] || 'cenc';
const out = path.join(ROOT, 'test', `out-${scheme}`); mkdirSync(out, { recursive: true });
const EXAM = JSON.parse(readFileSync(path.join(ROOT, 'data/exam.json'), 'utf8'));
const srv = await startServer({ SCHEME: scheme, SHOW_SCORE: 'true' });
const browser = await chromium.launch();

try {
  const page = await browser.newPage({ viewport: { width: 900, height: 1100 } });
  const logs = [];
  page.on('console', m => logs.push(m.text()));
  page.on('pageerror', e => check(false, 'page error: ' + e.message));
  page.on('dialog', d => d.accept());
  let exam;
  page.on('response', async r => { if (r.url().endsWith('/api/exam/start')) exam = await r.json() });
  await page.addInitScript(() => {
    const orig = SourceBuffer.prototype.appendBuffer; window.__segs = [];
    SourceBuffer.prototype.appendBuffer = function (b) { window.__segs.push(Array.from(new Uint8Array(b.buffer || b, b.byteOffset || 0, b.byteLength))); return orig.call(this, b) };
  });

  // Which question is on screen? Compare a screenshot of the video with every question's reference render.
  const settled = () => page.waitForFunction(() => document.getElementById('stage').getAttribute('aria-busy') === 'false' && document.getElementById('qv').readyState >= 2, null, { timeout: 15000 });
  async function shownIndex() {
    await settled();
    const shot = (await page.locator('#qv').screenshot()).toString('base64');
    return page.evaluate(async ({ shot, qs }) => {
      const { renderQuestion } = await import('/render.js');
      const sig = async src => {
        const img = src instanceof HTMLCanvasElement ? src : await new Promise(r => { const i = new Image(); i.onload = () => r(i); i.src = 'data:image/png;base64,' + src });
        const w = 120, h = Math.round(img.height * w / img.width), c = new OffscreenCanvas(w, h), x = c.getContext('2d');
        x.drawImage(img, 0, 0, w, h); const d = x.getImageData(0, 0, w, h).data, g = [];
        for (let i = 0; i < d.length; i += 4) g.push((d[i] + d[i + 1] + d[i + 2]) / 3);
        return { g, h };
      };
      const s = await sig(shot);
      const scores = await Promise.all(qs.map(async (q, j) => {
        const r = await sig(renderQuestion(q, j, qs.length)); const n = Math.min(s.h, r.h) * 120; let diff = 0;
        for (let i = 0; i < n; i++) diff += Math.abs(s.g[i] - r.g[i]);
        return diff / n;
      }));
      const best = scores.indexOf(Math.min(...scores));
      return { best, score: scores[best], next: [...scores].sort((a, b) => a - b)[1] };
    }, { shot, qs: exam.questions });
  }
  const label = () => page.textContent('#qn');

  await page.goto(srv.base + '/');
  await page.fill('#name', 'Test Candidate');
  await page.click('#startBtn');
  await page.waitForSelector('#exam:not([hidden])', { timeout: 20000 });
  check(await page.evaluate(() => !document.body.innerText.includes(' Nitrogen') && !document.body.innerText.includes('binary search')), 'question text is not in the page DOM');

  let m = await shownIndex();
  check(m.best === 0 && (await label()).startsWith('Question 1 '), `question 1 on screen matches its label (diff ${m.score.toFixed(1)} vs next ${m.next.toFixed(1)})`);

  // answer Q1 correctly, then fast double-click Next: must land on Q2, not skip or finish
  const pick = async i => { const k = EXAM.questions.find(q => q.id === exam.questions[i].id).answer; await page.click(`#opts button >> nth=${k}`) };
  await pick(0);
  await page.evaluate(() => { const n = document.getElementById('next'); n.click(); n.click(); n.click() });
  m = await shownIndex();
  check(m.best === 1 && (await label()).startsWith('Question 2 '), 'fast triple-click on Next moves exactly one question, and video matches label');

  // reload mid-exam: resumes the same exam with the saved answer
  await page.waitForFunction(() => document.getElementById('saveMsg').textContent.includes('saved'));
  await page.reload();
  await page.waitForSelector('#exam:not([hidden])', { timeout: 20000 });
  m = await shownIndex();
  const pressed = await page.evaluate(() => [...document.querySelectorAll('#opts button')].findIndex(b => b.getAttribute('aria-pressed') === 'true'));
  const want0 = EXAM.questions.find(q => q.id === exam.questions[0].id).answer;
  check(m.best === 0 && pressed === want0, 'after a reload the same exam reopens with the saved answer');

  // go through every question, checking the video each time, answering correctly
  for (let i = 0; i < exam.questions.length; i++) {
    m = await shownIndex();
    check(m.best === i && (await label()).startsWith(`Question ${i + 1} `), `question ${i + 1}: video shows the labelled question`);
    await pick(i);
    if (i < exam.questions.length - 1) await page.click('#next');
  }
  await page.click('#next'); // "Finish exam" opens the confirmation
  await page.waitForSelector('#confirm:not([hidden])');
  check((await page.textContent('#confirmMsg')).includes('all 5'), 'confirmation shows how many questions are answered');
  await page.click('#confirmYes');
  await page.waitForSelector('#done:not([hidden])', { timeout: 15000 });
  check((await page.textContent('#score')).includes('5 of 5'), 'submitting gives the right score: ' + await page.textContent('#score'));

  // ffmpeg: decrypt the first segment the page built, compare with the reference image
  const segs = await page.evaluate(() => window.__segs.slice(0, 2));
  writeFileSync(`${out}/q.mp4`, Buffer.from([...segs[0], ...segs[1]]));
  const refPng = await page.evaluate(async q => (await import('/render.js')).renderQuestion(q, 0, 5).toDataURL('image/png').split(',')[1], exam.questions[0]);
  writeFileSync(`${out}/reference.png`, Buffer.from(refPng, 'base64'));
  const decode = k => execFileSync('ffmpeg', ['-v', 'error', '-err_detect', 'explode', '-y', '-decryption_key', k, '-i', `${out}/q.mp4`, '-frames:v', '1', `${out}/decrypted.png`], { stdio: 'pipe' });
  try {
    decode(exam.key);
    const r = spawnSync('ffmpeg', ['-i', `${out}/decrypted.png`, '-i', `${out}/reference.png`, '-lavfi', 'psnr', '-f', 'null', '-'], { encoding: 'utf8' });
    const p = /average:([\d.]+|inf)/.exec(r.stderr);
    const v = p ? (p[1] === 'inf' ? Infinity : +p[1]) : 0;
    check(v > 30, `ffmpeg decrypts the browser-made ${scheme} file to the reference image (PSNR ${v.toFixed(1)} dB)`);
  } catch (e) { check(false, 'ffmpeg could not decrypt with the right key: ' + e.stderr) }
  let wrongOk = false;
  try { decode('00112233445566778899aabbccddeeff') } catch { wrongOk = true }
  check(wrongOk, 'ffmpeg fails with a wrong key (so the check above means something)');

  console.log('\nTimings:\n  ' + logs.filter(l => l.startsWith('[timing]')).join('\n  '));
} finally { await browser.close(); srv.stop() }
process.exitCode = failures() ? 1 : 0;
