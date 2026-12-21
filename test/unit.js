// Unit tests for the packager (runs in Node: WebCrypto is built in).
import { encryptSample, mediaSegment } from '../public/secure-video.js';
import { check, failures } from './helpers.js';

const nal = (type, len) => { const b = new Uint8Array(4 + len); new DataView(b.buffer).setUint32(0, len); b[4] = type; for (let i = 5; i < b.length; i++) b[i] = (i * 7) & 255; return b };
const join = parts => { const o = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let p = 0; for (const x of parts) { o.set(x, p); p += x.length } return o };
const key = new Uint8Array(16).fill(7);

for (const scheme of ['cenc', 'cbcs']) {
  const iv = new Uint8Array(scheme === 'cenc' ? 8 : 16).fill(3);
  // SEI + AUD (clear-only) + 3 slices: clear units fold into the next slice's clear bytes
  const small = join([nal(9, 2), nal(6, 20), nal(5, 400), nal(5, 400), nal(1, 400)]);
  const a = await encryptSample(small, { key, scheme, iv, nalLen: 4 });
  check(a.subs.length === 3 && !a.downgraded, `${scheme}: clear-only NAL units do not use subsample entries (${a.subs.length} entries)`);
  check(a.subs.reduce((s, [c, p]) => s + c + p, 0) === small.length, `${scheme}: subsamples cover the whole sample`);
  // 60 slices: more than one senc entry can describe; must not throw, extra slices stay clear
  const many = join(Array.from({ length: 60 }, () => nal(5, 200)));
  let b, err;
  try { b = await encryptSample(many, { key, scheme, iv, nalLen: 4 }); mediaSegment({ data: b.data, subs: b.subs, scheme, iv }) } catch (e) { err = e }
  check(!err && b.downgraded && b.subs.length <= (scheme === 'cenc' ? 40 : 42), `${scheme}: 60 slices encrypt without error (${b?.subs.length} entries, rest left clear)`);
  check(b && b.subs.reduce((s, [c, p]) => s + c + p, 0) === many.length, `${scheme}: subsamples still cover the whole sample`);
  // many large slices: the clear tail after the last encrypted slice is over 64 KB
  for (const [count, size] of [[100, 1500], [135, 1200], [122, 1400]]) {
    const big = join(Array.from({ length: count }, () => nal(5, size)));
    let c, e2; try { c = await encryptSample(big, { key, scheme, iv, nalLen: 4 }); mediaSegment({ data: c.data, subs: c.subs, scheme, iv }) } catch (e) { e2 = e }
    check(!e2 && c.subs.reduce((s, [x, y]) => s + x + y, 0) === big.length, `${scheme}: ${count} slices of ${size} bytes (clear tail over 64 KB) encrypt without error`);
  }
}
process.exitCode = failures() ? 1 : 0;
