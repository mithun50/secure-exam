// Browser tests for failure handling: network loss, reloads, unsupported devices, slow boot.
import { writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { startServer, check, failures, ROOT } from './helpers.js';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const browser = await chromium.launch();
const settled = page => page.waitForFunction(() => document.getElementById('stage').getAttribute('aria-busy') === 'false' && document.getElementById('qv').readyState >= 2, null, { timeout: 15000 });
const token = page => page.evaluate(() => localStorage.getItem('secure-exam-token'));

// ---- network trouble on reload keeps the exam; unsaved answers survive a reload ----
{
  const srv = await startServer();
  const page = await browser.newPage(); page.on('dialog', d => d.accept());
  try {
    await page.goto(srv.base + '/');
    await page.waitForSelector('#intro:not([hidden])');
    await page.fill('#name', 'R'); await page.click('#startBtn');
    await page.waitForSelector('#exam:not([hidden])'); await settled(page);
    const t = await token(page);

    // answer while saving fails: the answer must be kept on the device
    await page.route('**/api/answer', r => r.abort());
    await page.click('#opts button >> nth=2');
    await page.waitForFunction(() => /not saved yet/.test(document.getElementById('saveMsg').textContent), null, { timeout: 20000 });
    check(/kept on this device/.test(await page.textContent('#saveMsg')), 'an unsaved answer is reported as kept on the device');

    // reload while the server can't be reached: token must survive, error view offers Try again
    await page.route('**/api/exam/resume', r => r.abort());
    await page.reload();
    await page.waitForSelector('#error:not([hidden])', { timeout: 15000 });
    check(await token(page) === t, 'a network failure on reload keeps the exam token and shows Try again');

    // network back: reopen, the unsaved answer is restored and sent
    await page.unroute('**/api/exam/resume'); await page.unroute('**/api/answer');
    const sent = page.waitForRequest(r => r.url().endsWith('/api/answer'), { timeout: 15000 });
    await page.click('#errRetry');
    await page.waitForSelector('#exam:not([hidden])', { timeout: 15000 }); await settled(page);
    const pressed = await page.evaluate(() => [...document.querySelectorAll('#opts button')].findIndex(b => b.getAttribute('aria-pressed') === 'true'));
    check(pressed === 2, 'after reopening, the answer that never reached the server is restored');
    await sent;
    await page.waitForFunction(() => document.getElementById('saveMsg').textContent === 'All answers saved.', null, { timeout: 15000 });
    const r = await srv.call('/api/exam/resume', { token: t });
    check(r.json.answers[r.json.questions[0].id]?.choice === 2, 'the restored answer is then saved on the server');
  } finally { await page.close(); srv.stop() }
}

// ---- FALLBACK=block + access codes: an unsupported device does not use up the code; no start button during boot ----
{
  const file = path.join(ROOT, 'test', '.candidates.resilience.json');
  writeFileSync(file, JSON.stringify([{ code: 'XYZ789', name: 'Meera' }]));
  const srv = await startServer({ CANDIDATES_FILE: file, FALLBACK: 'block' });
  try {
    const ctx1 = await browser.newContext();
    await ctx1.addInitScript(() => { navigator.requestMediaKeySystemAccess = () => Promise.reject(new DOMException('unsupported', 'NotSupportedError')) });
    const p1 = await ctx1.newPage();
    let started = 0; p1.on('request', r => { if (r.url().endsWith('/api/exam/start')) started++ });
    await p1.goto(srv.base + '/');
    await p1.waitForSelector('#intro:not([hidden])');
    await p1.fill('#code', 'xyz789'); await p1.click('#startBtn');
    await p1.waitForSelector('#error:not([hidden])', { timeout: 15000 });
    check(/hardware protection/.test(await p1.textContent('#errMsg')) && started === 0, 'an unsupported device is told so before the exam starts');
    await ctx1.close();
    const p2 = await browser.newPage();
    await p2.goto(srv.base + '/');
    await p2.waitForSelector('#intro:not([hidden])');
    await p2.fill('#code', 'XYZ789'); await p2.click('#startBtn');
    await p2.waitForSelector('#exam:not([hidden])', { timeout: 15000 });
    check(true, 'the same code then works on a supported device');
    await p2.close();

    // slow boot: the start form must not be usable before settings have loaded
    const p3 = await browser.newPage();
    await p3.route('**/api/config', async r => { await new Promise(x => setTimeout(x, 1500)); await r.continue() });
    await p3.goto(srv.base + '/');
    const early = await p3.evaluate(() => ({ intro: !document.getElementById('intro').hidden, loading: !document.getElementById('loading').hidden }));
    check(!early.intro && early.loading, 'while settings load, a loading message shows instead of the start form');
    await p3.waitForSelector('#intro:not([hidden])');
    check(!(await p3.isHidden('#code')) && await p3.isHidden('#name'), 'then the form asks for the access code, not a name');
    await p3.close();
  } finally { srv.stop(); rmSync(file, { force: true }) }
}

// ---- no hardware DRM (iPhone, old Android, L3 phones): basic protection with the split-frame canvas ----
{
  const srv = await startServer({ SHOW_SCORE: 'true' });
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => { navigator.requestMediaKeySystemAccess = () => Promise.reject(new DOMException('unsupported', 'NotSupportedError')) });
  const page = await ctx.newPage(); page.on('dialog', d => d.accept());
  try {
    await page.goto(srv.base + '/');
    await page.waitForSelector('#intro:not([hidden])');
    await page.fill('#name', 'Old phone'); await page.click('#startBtn');
    await page.waitForSelector('#exam:not([hidden])', { timeout: 15000 });
    await page.waitForFunction(() => document.getElementById('stage').getAttribute('aria-busy') === 'false');
    const st = await page.evaluate(() => ({ canvas: !document.getElementById('qc').hidden, video: !document.getElementById('qv').hidden, banner: document.getElementById('devBanner').textContent, label: document.getElementById('drmName').textContent }));
    check(st.canvas && !st.video && /basic protection/.test(st.banner) && st.label === 'basic protection', 'without hardware DRM the exam runs with basic protection and says so');
    // two captures taken at different moments show different, partial frames
    const grab = () => page.evaluate(() => { const c = document.getElementById('qc'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let ink = 0; for (let i = 0; i < d.length; i += 4) if (d[i] < 150) ink++; return ink });
    const a1 = await grab(); await page.waitForTimeout(50); const a2 = await grab();
    check(a1 > 0 && a2 > 0, `a capture gets one frame with part of the text (${a1} and ${a2} dark pixels)`);
    for (let i = 0; i < 5; i++) { await page.click('#opts button >> nth=0'); await page.click('#next'); await page.waitForFunction(() => document.getElementById('stage').getAttribute('aria-busy') === 'false') }
    await page.waitForSelector('#confirm:not([hidden])'); await page.click('#confirmYes');
    await page.waitForSelector('#done:not([hidden])', { timeout: 15000 });
    const line = (await import('node:fs')).readFileSync(path.join(srv.dir, 'results.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)[0];
    check(line.protection === 'fallback' && line.answered === 5, 'the result records that basic protection was used');
  } finally { await ctx.close(); srv.stop() }
}

// ---- FALLBACK=block: such a device is refused with a clear message ----
{
  const srv = await startServer({ FALLBACK: 'block' });
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => { navigator.requestMediaKeySystemAccess = () => Promise.reject(new DOMException('unsupported', 'NotSupportedError')) });
  const page = await ctx.newPage();
  try {
    await page.goto(srv.base + '/'); await page.waitForSelector('#intro:not([hidden])');
    await page.fill('#name', 'X'); await page.click('#startBtn');
    await page.waitForSelector('#error:not([hidden])', { timeout: 15000 });
    check(/check\.html/.test(await page.textContent('#errMsg')), 'with FALLBACK=block the device is refused and pointed to the device check');
    const r = await srv.call('/api/exam/start', { body: { name: 'Y', protection: 'fallback' } });
    check(r.status === 403, 'the server also refuses a fallback start when FALLBACK=block');
  } finally { await ctx.close(); srv.stop() }
}

// ---- device check page ----
{
  const srv = await startServer();
  const page = await browser.newPage();
  try {
    await page.goto(srv.base + '/check.html');
    await page.waitForFunction(() => document.getElementById('verdict').textContent !== 'Checking…', null, { timeout: 20000 });
    const v = await page.textContent('#verdict'), n = await page.locator('#rows tr').count();
    check(/^(Yes|Partly|No)/.test(v) && n > 10, `the device check page reports a verdict and ${n} details ("${v.slice(0, 60)}…")`);
  } finally { await page.close(); srv.stop() }
}

await browser.close();
process.exitCode = failures() ? 1 : 0;
