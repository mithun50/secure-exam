// End-to-end test in headless Chromium (ClearKey mode).
// 1. Runs the exam and checks each question decrypts and plays through EME.
// 2. Saves the browser-made encrypted MP4 and asks ffmpeg to decrypt it on its own,
//    to prove the Common Encryption output is standard (not just readable by our own player).
// Usage: node test/e2e.js [cenc|cbcs]
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const scheme = process.argv[2] || 'cenc';
const PORT = 8090 + (scheme === 'cbcs' ? 1 : 0);
const out = new URL(`./out-${scheme}/`, import.meta.url).pathname;
mkdirSync(out, { recursive: true });

const srv = spawn('node', ['server.js'], { env: { ...process.env, PORT, SCHEME: scheme }, stdio: 'inherit' });
await new Promise(r => setTimeout(r, 800));
let failed = false;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) failed = true };

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 1000 } });
  const logs = [];
  page.on('console', m => logs.push(m.text()));
  let firstKey;
  page.on('response', async r => { if (r.url().endsWith('/api/exam/start')) firstKey = (await r.json()).questions[0].key });
  page.on('pageerror', e => { console.log('PAGE ERROR', e.message); failed = true });

  // Capture the first protected segment the app builds, for the ffmpeg check.
  await page.addInitScript(() => {
    const orig = SourceBuffer.prototype.appendBuffer; window.__segs = [];
    SourceBuffer.prototype.appendBuffer = function (b) { window.__segs.push(Array.from(new Uint8Array(b.buffer || b, b.byteOffset || 0, b.byteLength))); return orig.call(this, b) };
  });
  await page.goto(`http://localhost:${PORT}/`);
  await page.fill('#name', 'Test Candidate');
  await page.click('#startBtn');
  await page.waitForSelector('#exam:not([hidden])', { timeout: 15000 });
  await page.waitForFunction(() => { const v = document.getElementById('qv'); return v.readyState >= 2 && v.videoWidth > 0 }, null, { timeout: 10000 });

  const n = await page.evaluate(() => document.querySelectorAll('#opts button').length);
  check(n === 4, 'answer buttons rendered');
  check(await page.evaluate(() => !document.body.innerText.includes('Nitrogen') && !document.body.innerText.includes('binary search')), 'question text is not in the page DOM');

  for (let i = 0; i < 5; i++) {
    await page.waitForFunction(() => { const v = document.getElementById('qv'); return v.readyState >= 2 && v.videoWidth > 0 && !v.seeking }, null, { timeout: 10000 });
    const info = await page.evaluate(() => { const v = document.getElementById('qv'); return { w: v.videoWidth, h: v.videoHeight, err: v.error?.message } });
    check(info.w === 960 && !info.err, `question ${i + 1} decrypted and playing (${info.w}x${info.h})`);
    await page.locator('.stage').screenshot({ path: `${out}q${i + 1}.png` });
    await page.click('#opts button >> nth=1');
    await page.click('#next');
    await page.waitForTimeout(150);
  }
  await page.waitForSelector('#done:not([hidden])');
  check(/of 5 correct/.test(await page.textContent('#score')), 'exam finishes with a server-side score: ' + await page.textContent('#score'));

  // Independent decrypt with ffmpeg
  const segs = await page.evaluate(() => window.__segs.slice(0, 2));
  writeFileSync(`${out}q.mp4`, Buffer.from([...segs[0], ...segs[1]]));
  try {
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-decryption_key', firstKey, '-i', `${out}q.mp4`, '-frames:v', '1', `${out}ffmpeg-decrypted.png`]);
    check(true, `ffmpeg decrypted the browser-made ${scheme} file independently (${out}ffmpeg-decrypted.png)`);
  } catch (e) { check(false, 'ffmpeg could not decrypt: ' + e.stderr) }
  console.log('\nTimings:\n  ' + logs.filter(l => l.startsWith('[timing]')).join('\n  '));
} finally { await browser.close(); srv.kill() }

process.exitCode = failed ? 1 : 0;
