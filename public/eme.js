// eme.js
// Picks the strongest DRM the device offers, opens ONE key session for the whole
// exam and plays protected segments.
import { fbox, cat } from './secure-video.js';

const KEY_SYSTEMS = {
  widevine: 'com.widevine.alpha',
  playready: 'com.microsoft.playready.recommendation',
  clearkey: 'org.w3.clearkey'
};
const SYSTEM_IDS = {
  widevine: 'edef8ba979d64acea3c827dcd51d21ed',
  playready: '9a04f07998404286ab92e65be0885f95',
  clearkey: '1077efecc0b24d02ace33c1e52e2fb4b'
};
const LICENCE_TIMEOUT_MS = 15_000, READY_TIMEOUT_MS = 25_000;
export const hex2b = h => new Uint8Array(h.match(/../g).map(x => parseInt(x, 16)));
const b2hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');
const b64url = b => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64 = b => btoa(String.fromCharCode(...b));
const guidSwap = k => new Uint8Array([k[3], k[2], k[1], k[0], k[5], k[4], k[7], k[6], ...k.slice(8)]);
const bytesOf = x => x instanceof ArrayBuffer ? new Uint8Array(x) : new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
const timeout = (ms, msg) => new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms));
const abortAfter = ms => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(ms) : undefined;

// ---- init data (PSSH) for each system ----
function widevineData(kids, scheme) {
  // WidevinePsshData protobuf: repeated bytes key_id = 2; uint32 protection_scheme = 9
  const parts = kids.map(k => cat(new Uint8Array([0x12, 16]), k));
  const fourcc = [...scheme].reduce((a, c) => a * 256 + c.charCodeAt(0), 0);
  const varint = []; for (let v = fourcc; ; v = Math.floor(v / 128)) { if (v < 128) { varint.push(v); break } varint.push((v & 127) | 128) }
  return cat(...parts, new Uint8Array([0x48, ...varint]));
}
function playreadyData(kids, scheme) {
  // PlayReady KIDs are GUIDs: first three fields little-endian.
  const alg = scheme === 'cenc' ? 'AESCTR' : 'AESCBC';
  const xml = `<WRMHEADER xmlns="http://schemas.microsoft.com/DRM/2007/03/PlayReadyHeader" version="4.3.0.0"><DATA><PROTECTINFO><KIDS>${kids.map(k => `<KID ALGID="${alg}" VALUE="${b64(guidSwap(k))}"></KID>`).join('')}</KIDS></PROTECTINFO></DATA></WRMHEADER>`;
  const rec = new Uint8Array(xml.length * 2); for (let i = 0; i < xml.length; i++) { rec[i * 2] = xml.charCodeAt(i); rec[i * 2 + 1] = 0 }
  const le16 = v => new Uint8Array([v & 255, v >> 8]), le32 = v => new Uint8Array([v & 255, (v >> 8) & 255, (v >> 16) & 255, v >>> 24]);
  return cat(le32(rec.length + 10), le16(1), le16(1), le16(rec.length), rec);
}
function pssh(system, kids, scheme) {
  const id = hex2b(SYSTEM_IDS[system]);
  if (system === 'clearkey') { // version 1 box with KIDs, no data
    const n = kids.length; return fbox('pssh', 1, 0, id, new Uint8Array([0, 0, 0, n]), ...kids, new Uint8Array(4));
  }
  const data = system === 'widevine' ? widevineData(kids, scheme) : playreadyData(kids, scheme);
  const len = data.length;
  return fbox('pssh', 0, 0, id, new Uint8Array([len >>> 24, (len >> 16) & 255, (len >> 8) & 255, len & 255]), data);
}

// PSSH boxes for the init segment (all hardware systems the exam allows).
export const psshBoxes = (drm, kidsHex) =>
  drm.order.filter(n => n !== 'clearkey').map(n => pssh(n, kidsHex.map(hex2b), drm.scheme));

// PlayReady on Windows wraps its SOAP challenge in UTF-16 XML with the HTTP headers to send.
function unwrapPlayReady(message) {
  const text = new TextDecoder('utf-16le').decode(message);
  if (!text.includes('PlayReadyKeyMessage')) return { body: message, headers: { 'Content-Type': 'text/xml; charset=utf-8' } };
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const challenge = doc.getElementsByTagName('Challenge')[0];
  const body = Uint8Array.from(atob(challenge.textContent.trim()), c => c.charCodeAt(0));
  const headers = {};
  for (const h of doc.getElementsByTagName('HttpHeader'))
    headers[h.getElementsByTagName('name')[0].textContent.trim()] = h.getElementsByTagName('value')[0].textContent.trim();
  return { body, headers };
}

// ---- choose a key system ----
// Tries each system, each accepted security level (strongest first) and a few H.264 profiles,
// because some secure decoders only report Baseline/Main support.
const FALLBACK_CODECS = ['avc1.42e01e', 'avc1.4d401f', 'avc1.640028'];
const HARDWARE_LEVELS = new Set(['HW_SECURE_ALL', 'HW_SECURE_DECODE', '3000']);
export async function chooseKeySystem(drm, codec) {
  const tried = [];
  const codecs = [...new Set([codec, ...FALLBACK_CODECS])];
  for (const name of drm.order) {
    const cfg = drm.systems[name];
    const levels = [].concat(cfg.robustness ?? '');
    for (const robustness of levels) {
      const conf = {
        initDataTypes: [name === 'clearkey' ? 'keyids' : 'cenc'],
        videoCapabilities: codecs.map(c => ({ contentType: `video/mp4; codecs="${c}"`, robustness, encryptionScheme: drm.scheme })),
        distinctiveIdentifier: 'optional', persistentState: 'optional', sessionTypes: ['temporary']
      };
      try {
        const access = await navigator.requestMediaKeySystemAccess(KEY_SYSTEMS[name], [conf]);
        return { name, cfg, access, robustness, hardware: HARDWARE_LEVELS.has(robustness) };
      } catch (e) { tried.push(`${name}${robustness ? ' ' + robustness : ''}`) }
    }
  }
  const err = new Error(`No supported DRM on this device. Tried: ${tried.join(', ')}.`);
  err.code = 'NO_DRM'; throw err;
}

// ---- one key session per exam ----
export class SecurePlayer {
  // onProblem(message) is called if playback or a key fails after the exam has started.
  constructor(video, { authHeader = () => ({}), onProblem = () => { } } = {}) {
    this.video = video; this.authHeader = authHeader; this.onProblem = onProblem;
    video.addEventListener('error', () => this.opened && this.onProblem(`Video error ${video.error?.code || ''} ${video.error?.message || ''}`.trim()));
  }

  async licenceHeaders(cfg) {
    const h = {};
    if (cfg.auth) Object.assign(h, this.authHeader());
    if (cfg.tokenUrl) {
      const r = await fetch(cfg.tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', ...this.authHeader() }, body: '{}', signal: abortAfter(LICENCE_TIMEOUT_MS) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `Could not get a licence token (${r.status}).`);
      Object.assign(h, j.headers);
    }
    return h;
  }

  // initBoxes: the PSSH boxes that are in the video's init segment. The CDM gets exactly
  // those (e.g. the key server's PSSH in widevine-test mode), so request and content agree.
  async open(drm, kidsHex, codec, initBoxes = []) {
    if (!window.isSecureContext) throw new Error('DRM needs HTTPS (or localhost).');
    if (!navigator.requestMediaKeySystemAccess) throw new Error('This browser has no Encrypted Media Extensions.');
    const t0 = performance.now();
    const { name, cfg, access, robustness } = await chooseKeySystem(drm, codec);
    this.system = name; this.robustness = robustness;
    const kids = kidsHex.map(hex2b);
    const mk = await access.createMediaKeys();
    if (cfg.serverCertificate) {
      try { await mk.setServerCertificate(Uint8Array.from(atob(cfg.serverCertificate), c => c.charCodeAt(0))) }
      catch (e) { console.warn('Service certificate rejected; the CDM will request one.', e) }
    }
    await this.video.setMediaKeys(mk);
    const session = this.session = mk.createSession('temporary');

    // A reported KID counts if it matches as-is or GUID-swapped (PlayReady on some platforms).
    const want = new Set(kidsHex.map(h => h.toLowerCase()));
    const statusOf = () => {
      const ok = new Set(); let bad = null;
      session.keyStatuses.forEach((st, id) => {
        const b = bytesOf(id); if (b.length !== 16) return; // skip dummy ids
        const forms = [b2hex(b), b2hex(guidSwap(b))].filter(h => want.has(h));
        if (!forms.length) return;
        if (st === 'usable') ok.add(forms[0]);
        else if (st !== 'status-pending' && st !== 'usable-in-future') bad = `${forms[0]}: ${st}`;
      });
      return { ok, bad, missing: [...want].filter(k => !ok.has(k)) };
    };

    let settle;
    const ready = new Promise((resolve, reject) => { settle = { resolve, reject } });
    session.addEventListener('message', async e => {
      try {
        const type = e.messageType || 'license-request';
        let url = cfg.url;
        if (type === 'individualization-request') {
          if (!cfg.individualizationUrl) throw new Error('This device needs DRM set-up that the exam server does not offer (individualization). Try another device.');
          url = cfg.individualizationUrl;
        } else if (type !== 'license-request' && type !== 'license-renewal') throw new Error(`Unsupported DRM message "${type}".`);
        let body = e.message, headers = {};
        if (name === 'playready') ({ body, headers } = unwrapPlayReady(e.message));
        Object.assign(headers, await this.licenceHeaders(cfg));
        const r = await fetch(url, { method: 'POST', headers, body, signal: abortAfter(LICENCE_TIMEOUT_MS) });
        if (!r.ok) throw new Error(`Licence server refused (${r.status}): ${(await r.text()).slice(0, 200)}`);
        await session.update(await r.arrayBuffer());
      } catch (err) {
        const msg = err.name === 'TimeoutError' || err.name === 'AbortError' ? 'The licence server did not answer in time.' : err.message;
        if (this.opened) this.onProblem(msg); else settle.reject(new Error(msg));
      }
    });
    session.addEventListener('keystatuseschange', () => {
      const { bad, missing } = statusOf();
      if (bad) {
        const msg = `Key not usable (${bad}). The device may lack the required hardware security.`;
        if (this.opened) this.onProblem(msg); else settle.reject(new Error(msg));
      } else if (!missing.length) settle.resolve();
    });

    const initData = name === 'clearkey'
      ? new TextEncoder().encode(JSON.stringify({ kids: kids.map(b64url) }))
      : initBoxes.length ? cat(...initBoxes) : pssh(name, kids, drm.scheme);
    await session.generateRequest(name === 'clearkey' ? 'keyids' : 'cenc', initData);
    await Promise.race([ready, timeout(READY_TIMEOUT_MS, 'Timed out waiting for the exam key.')]).catch(err => {
      const { missing } = statusOf();
      throw missing.length && /Timed out/.test(err.message) ? new Error(`${err.message} Missing: ${missing.join(', ')}.`) : err;
    });
    this.opened = true;
    return { system: name, robustness, ms: performance.now() - t0 };
  }

  // Swap in a question: new MediaSource on the same <video>, same MediaKeys.
  // Resolves when a frame is available; rejects on a decode or key error.
  async show(seg) {
    const t0 = performance.now();
    const v = this.video, ms = new MediaSource();
    const url = URL.createObjectURL(ms);
    const opened = new Promise(r => ms.addEventListener('sourceopen', r, { once: true }));
    const old = this.url; this.url = url; v.src = url;
    if (old) URL.revokeObjectURL(old);
    await opened;
    const sb = ms.addSourceBuffer(`video/mp4; codecs="${seg.codec}"`);
    const append = b => new Promise((res, rej) => {
      sb.addEventListener('updateend', res, { once: true });
      sb.addEventListener('error', () => rej(new Error('The browser rejected the protected video.')), { once: true });
      sb.appendBuffer(b);
    });
    await append(seg.init); await append(seg.media);
    ms.endOfStream();

    const cleanup = [];
    const on = (ev, fn) => { v.addEventListener(ev, fn); cleanup.push(() => v.removeEventListener(ev, fn)) };
    const result = new Promise((resolve, reject) => {
      const ok = () => resolve();
      if ('requestVideoFrameCallback' in v) v.requestVideoFrameCallback(ok);
      for (const ev of ['loadeddata', 'playing', 'ended']) on(ev, ok);
      if (v.readyState >= 2) ok();
      on('error', () => reject(new Error(`The protected video could not be decoded (${v.error?.code || '?'}).`)));
      on('waitingforkey', () => setTimeout(() => v.readyState < 2 && reject(new Error('The exam key is not available on this device.')), 1500));
      // Fallback: judge by whether a frame was decoded (readyState >= 2), not by metadata.
      // A hidden page may pause decoding, so wait until it is visible again before deciding.
      const judge = () => {
        if (v.error) return reject(new Error(`The protected video could not be decoded (${v.error.code}).`));
        if (v.readyState >= 2) return resolve();
        if (document.hidden) { const vis = () => { if (!document.hidden) { document.removeEventListener('visibilitychange', vis); setTimeout(judge, 2000) } }; document.addEventListener('visibilitychange', vis); cleanup.push(() => document.removeEventListener('visibilitychange', vis)); return }
        reject(new Error('The question did not appear.'));
      };
      setTimeout(judge, 5000);
    });
    v.play().catch(() => { });
    try { await result } finally { cleanup.forEach(f => f()) }
    return { ms: performance.now() - t0 };
  }

  async close() {
    this.opened = false;
    try { await Promise.race([this.session?.close(), new Promise(r => setTimeout(r, 2000))]) } catch { }
  }
}
