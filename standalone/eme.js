// eme.js
// Picks the strongest DRM the device offers, opens ONE key session for the whole
// exam (all question keys in one licence) and plays protected segments.
import { box, fbox, cat } from './secure-video.js';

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
export const hex2b = h => new Uint8Array(h.match(/../g).map(x => parseInt(x, 16)));
const b64url = b => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64 = b => btoa(String.fromCharCode(...b));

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
  const guid = k => b64(new Uint8Array([k[3], k[2], k[1], k[0], k[5], k[4], k[7], k[6], ...k.slice(8)]));
  const alg = scheme === 'cenc' ? 'AESCTR' : 'AESCBC';
  const xml = `<WRMHEADER xmlns="http://schemas.microsoft.com/DRM/2007/03/PlayReadyHeader" version="4.3.0.0"><DATA><PROTECTINFO><KIDS>${kids.map(k => `<KID ALGID="${alg}" VALUE="${guid(k)}"></KID>`).join('')}</KIDS></PROTECTINFO></DATA></WRMHEADER>`;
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

// ---- choose a key system ----
export async function chooseKeySystem(drm, codec) {
  const tried = [];
  for (const name of drm.order) {
    const cfg = drm.systems[name];
    const conf = {
      initDataTypes: [name === 'clearkey' ? 'keyids' : 'cenc'],
      videoCapabilities: [{ contentType: `video/mp4; codecs="${codec}"`, robustness: cfg.robustness || '', encryptionScheme: drm.scheme }],
      distinctiveIdentifier: 'optional', persistentState: 'optional', sessionTypes: ['temporary']
    };
    try { return { name, cfg, access: await navigator.requestMediaKeySystemAccess(KEY_SYSTEMS[name], [conf]) } }
    catch (e) { tried.push(`${name}${cfg.robustness ? ' (' + cfg.robustness + ')' : ''}`) }
  }
  const err = new Error(`No supported DRM on this device. Tried: ${tried.join(', ')}.`);
  err.code = 'NO_DRM'; throw err;
}

// ---- one key session per exam ----
export class SecurePlayer {
  constructor(video) { this.video = video }

  async open(drm, kidsHex, codec) {
    if (!window.isSecureContext) throw new Error('DRM needs HTTPS (or localhost).');
    if (!navigator.requestMediaKeySystemAccess) throw new Error('This browser has no Encrypted Media Extensions.');
    const t0 = performance.now();
    const { name, cfg, access } = await chooseKeySystem(drm, codec);
    this.system = name; this.scheme = drm.scheme;
    const kids = kidsHex.map(hex2b);
    const mk = await access.createMediaKeys();
    if (cfg.serverCertificate) await mk.setServerCertificate(Uint8Array.from(atob(cfg.serverCertificate), c => c.charCodeAt(0)));
    await this.video.setMediaKeys(mk);
    const session = this.session = mk.createSession('temporary');
    const want = new Set(kidsHex.map(h => h.toLowerCase()));
    const ready = new Promise((resolve, reject) => {
      session.addEventListener('message', async e => {
        try {
          const r = await fetch(cfg.url, { method: 'POST', headers: cfg.headers || {}, body: e.message });
          if (!r.ok) throw new Error(`Licence server refused (${r.status}): ${(await r.text()).slice(0, 200)}`);
          await session.update(await r.arrayBuffer());
        } catch (err) { reject(err) }
      });
      session.addEventListener('keystatuseschange', () => {
        const ok = new Set(); let bad = null;
        session.keyStatuses.forEach((st, kid) => {
          const h = [...new Uint8Array(kid.buffer || kid)].map(b => b.toString(16).padStart(2, '0')).join('');
          if (st === 'usable') ok.add(h);
          else if (st !== 'status-pending') bad = `${h}: ${st}`;
        });
        if (bad) reject(new Error(`Key not usable (${bad}). The device may lack the required hardware security.`));
        else if ([...want].every(k => ok.has(k))) resolve();
      });
    });
    const initData = name === 'clearkey'
      ? new TextEncoder().encode(JSON.stringify({ kids: kids.map(b64url) }))
      : pssh(name, kids, drm.scheme);
    await session.generateRequest(name === 'clearkey' ? 'keyids' : 'cenc', initData);
    await ready;
    return { system: name, ms: performance.now() - t0 };
  }

  // Swap in a question: new MediaSource on the same <video>, same MediaKeys.
  async show(seg) {
    const t0 = performance.now();
    const v = this.video, ms = new MediaSource();
    const url = URL.createObjectURL(ms);
    const opened = new Promise(r => ms.addEventListener('sourceopen', r, { once: true }));
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = url; v.src = url;
    await opened;
    const sb = ms.addSourceBuffer(`video/mp4; codecs="${seg.codec}"`);
    const append = b => new Promise((res, rej) => { sb.addEventListener('updateend', res, { once: true }); sb.addEventListener('error', rej, { once: true }); sb.appendBuffer(b) });
    await append(seg.init); await append(seg.media);
    ms.endOfStream();
    const shown = new Promise(res => {
      if ('requestVideoFrameCallback' in v) v.requestVideoFrameCallback(() => res());
      else v.addEventListener('playing', () => res(), { once: true });
    });
    await v.play().catch(() => { });
    await Promise.race([shown, new Promise(r => setTimeout(r, 3000))]);
    return { ms: performance.now() - t0 };
  }

  async close() { try { await this.session?.close() } catch { } }
}
