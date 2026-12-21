// Widevine test-server mode, tested offline against local fakes of Google's key server and
// licence proxy. The fake key server checks the request exactly as the real one is specified
// (Shaka Packager: base64 request + AES-CBC(SHA-1) signature + signer "widevine_test").
// Set LIVE=1 to also call Google's real test key server (needs network access to it).
import http from 'node:http';
import { createHash, createDecipheriv, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { startServer, check, failures } from './helpers.js';
const require = createRequire(import.meta.url);

const wv = await import('../drm/widevine-test.js');

// ---- request format and signature ----
{
  const cid = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
  const outer = JSON.parse(wv.keyRequestBody(cid, 'cenc'));
  check(Object.keys(outer).sort().join() === 'request,signature,signer' && outer.signer === 'widevine_test', 'outer body has request, signature, signer=widevine_test');
  const inner = Buffer.from(outer.request, 'base64').toString('utf8');
  const req = JSON.parse(inner);
  check(Buffer.from(req.content_id, 'base64').equals(cid) && req.tracks[0].type === 'SD' && req.drm_types[0] === 'WIDEVINE' && req.protection_scheme === 'CENC', 'inner request: snake_case fields, base64 content id, SD track, WIDEVINE, CENC');
  check(JSON.parse(Buffer.from(JSON.parse(wv.keyRequestBody(cid, 'cbcs')).request, 'base64')).protection_scheme === 'CBCS', 'cbcs scheme is requested as CBCS');
  const d = createDecipheriv('aes-256-cbc', wv.AES_KEY, wv.AES_IV);
  const plain = Buffer.concat([d.update(Buffer.from(outer.signature, 'base64')), d.final()]);
  check(plain.equals(createHash('sha1').update(inner).digest()), 'signature decrypts to SHA-1 of the inner request (AES-256-CBC, PKCS#7)');
}

// ---- response parsing ----
const fakeResponse = (cid, { boxes = true } = {}) => {
  const kid = createHash('md5').update(cid).digest(), key = createHash('md5').update(Buffer.concat([cid, Buffer.from('k')])).digest();
  // WidevinePsshData as Google's live test key server returns it: content_id (4) + protection_scheme (9)
  const data = Buffer.concat([Buffer.from([0x22, cid.length]), cid, Buffer.from([0x48, 0xe3, 0xdc, 0x95, 0x9b, 0x06])]);
  const box = Buffer.alloc(32 + data.length); box.writeUInt32BE(box.length, 0); box.write('pssh', 4); Buffer.from('edef8ba979d64acea3c827dcd51d21ed', 'hex').copy(box, 12); box.writeUInt32BE(data.length, 28); data.copy(box, 32);
  const res = { status: 'OK', tracks: [{ type: 'SD', key_id: kid.toString('base64'), key: key.toString('base64'), pssh: [{ drm_type: 'WIDEVINE', data: data.toString('base64'), ...(boxes ? { boxes: box.toString('base64') } : {}) }] }] };
  return { text: JSON.stringify({ response: Buffer.from(JSON.stringify(res)).toString('base64') }), kid, key, box };
};
{
  const cid = randomBytes(16);
  const f = fakeResponse(cid), r = wv.parseKeyResponse(f.text);
  check(r.kid.equals(f.kid) && r.key.equals(f.key) && r.pssh.equals(f.box), 'parses key, key id and PSSH box from a base64 response');
  const g = fakeResponse(cid, { boxes: false }), r2 = wv.parseKeyResponse(g.text);
  check(r2.pssh.equals(g.box), 'builds the PSSH box itself when only PSSH data is returned');
  let threw = false; try { wv.parseKeyResponse(JSON.stringify({ response: Buffer.from(JSON.stringify({ status: 'SIGNATURE_FAILED' })).toString('base64') })) } catch { threw = true }
  check(threw, 'a refusal from the key server becomes an error');
}

// ---- the exam server in widevine-test mode, against local fakes ----
const seen = { keyRequests: 0, badSignatures: 0, licenceBodies: [] };
const fake = http.createServer(async (req, res) => {
  let body = Buffer.alloc(0); for await (const c of req) body = Buffer.concat([body, c]);
  if (req.url.startsWith('/key')) {
    seen.keyRequests++;
    const outer = JSON.parse(body.toString()), inner = Buffer.from(outer.request, 'base64');
    const d = createDecipheriv('aes-256-cbc', wv.AES_KEY, wv.AES_IV);
    let ok = false; try { ok = Buffer.concat([d.update(Buffer.from(outer.signature, 'base64')), d.final()]).equals(createHash('sha1').update(inner).digest()) } catch { }
    if (!ok) { seen.badSignatures++; return res.end(JSON.stringify({ response: Buffer.from(JSON.stringify({ status: 'SIGNATURE_FAILED' })).toString('base64') })) }
    res.end(fakeResponse(Buffer.from(JSON.parse(inner).content_id, 'base64')).text);
  } else { seen.licenceBodies.push(body); res.end(Buffer.from('LICENCE:' + body.toString('hex'))) }
}).listen(0);
await new Promise(r => fake.once('listening', r));
const fp = fake.address().port;
const srv = await startServer({ DRM_MODE: 'widevine-test', WIDEVINE_KEY_SERVER: `http://localhost:${fp}/key`, WIDEVINE_LICENCE_PROXY: `http://localhost:${fp}/proxy` });
try {
  const s = await srv.call('/api/exam/start', { body: { name: 'W' } });
  check(s.status === 200 && seen.keyRequests === 1 && seen.badSignatures === 0, 'start gets a key from the key server with a valid signature');
  const pssh = Buffer.from(s.json.drm.pssh, 'base64');
  const cid = pssh.subarray(34, 50); // field 4 (content id) right after the 32-byte box header
  check(s.json.drm.mode === 'widevine-test' && s.json.drm.systems.widevine.robustness[0] === 'HW_SECURE_ALL' && pssh.equals(fakeResponse(cid).box) && s.json.kid === fakeResponse(cid).kid.toString('hex'), 'start passes on the key server\'s PSSH unchanged, with its key id, and demands hardware security');

  const challenge = randomBytes(300);
  const lic = await fetch(srv.base + '/api/license/widevine', { method: 'POST', headers: { Authorization: 'Bearer ' + s.json.token }, body: challenge });
  const licBody = Buffer.from(await lic.arrayBuffer());
  check(lic.status === 200 && seen.licenceBodies.at(-1).equals(challenge) && licBody.toString() === 'LICENCE:' + challenge.toString('hex'), 'licence request bytes go to the proxy unchanged, and the licence comes back unchanged');
  const noAuth = await fetch(srv.base + '/api/license/widevine', { method: 'POST', body: challenge });
  check(noAuth.status === 403, 'licence refused without a valid session');
  await srv.call('/api/exam/finish', { token: s.json.token });
  const after = await fetch(srv.base + '/api/license/widevine', { method: 'POST', headers: { Authorization: 'Bearer ' + s.json.token }, body: challenge });
  check(after.status === 403 && seen.licenceBodies.length === 1, 'licence refused after finish (and never forwarded)');

  // In a browser without hardware Widevine (headless Chromium has none) the exam must refuse clearly.
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(srv.base + '/');
    await page.fill('#name', 'W2'); await page.click('#startBtn');
    await page.waitForSelector('#exam:not([hidden])', { timeout: 20000 });
    check(/basic protection/.test(await page.textContent('#devBanner')), 'without hardware Widevine the exam falls back to basic protection and says so');

    // The device must receive exactly the key server's PSSH (the one in the video), not one built
    // in the browser. Stand in for Widevine with ClearKey and record what generateRequest gets.
    const ctx = await browser.newContext();
    await ctx.addInitScript(() => {
      const real = navigator.requestMediaKeySystemAccess.bind(navigator);
      navigator.requestMediaKeySystemAccess = (ks, cfgs) => real('org.w3.clearkey', cfgs.map(c => ({ ...c, initDataTypes: ['cenc'], videoCapabilities: c.videoCapabilities.map(v => ({ contentType: v.contentType })) })));
      MediaKeySession.prototype.generateRequest = function (type, data) { window.__init = { type, b64: btoa(String.fromCharCode(...new Uint8Array(data.buffer || data, data.byteOffset || 0, data.byteLength))) }; return Promise.reject(new Error('stub')) };
    });
    const p2 = await ctx.newPage();
    let startJson; p2.on('response', async r => { if (r.url().endsWith('/api/exam/start')) startJson = await r.json() });
    await p2.goto(srv.base + '/');
    await p2.fill('#name', 'W3'); await p2.click('#startBtn');
    await p2.waitForFunction(() => window.__init, null, { timeout: 20000 });
    const init = await p2.evaluate(() => window.__init);
    check(init.type === 'cenc' && init.b64 === startJson.drm.pssh, 'the device gets exactly the key server\'s PSSH as its licence request data');
    await ctx.close();
  } finally { await browser.close() }
} finally { srv.stop(); fake.close() }

// ---- optional: Google's real test key server ----
if (process.env.LIVE === '1') {
  try {
    for (const scheme of ['cenc', 'cbcs']) {
      const cid = randomBytes(16), r = await wv.getContentKey(cid, scheme), again = await wv.getContentKey(cid, scheme);
      check(r.kid.length === 16 && r.key.length === 16 && r.pssh.subarray(4, 8).toString() === 'pssh' && r.pssh.includes(cid) && again.key.equals(r.key),
        `LIVE ${scheme}: Google's test key server accepts our signature and returns a key and a PSSH with our content id (same id, same key)`);
    }
    const junk = await wv.forwardLicence(randomBytes(64));
    check(junk.status === 400 && /SignedMessage/.test(junk.body.toString()), 'LIVE: Google\'s test licence proxy is reachable and expects a raw licence request');
  } catch (e) { check(false, 'LIVE: Google test key server: ' + e.message) }
}
process.exitCode = failures() ? 1 : 0;
