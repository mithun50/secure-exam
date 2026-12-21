// secure-video.js
// Turns a canvas into a one-frame H.264 video, packages it as fragmented MP4
// and encrypts it with Common Encryption ('cenc' or 'cbcs'), entirely in the browser.
// The output plays through EME, so a hardware DRM licence puts it on the
// protected display path (black in screenshots, recordings and Circle to Search).

const te = new TextEncoder();
export const cat = (...a) => { let n = 0; for (const x of a) n += x.length; const o = new Uint8Array(n); let p = 0; for (const x of a) { o.set(x, p); p += x.length } return o };
const u8 = v => new Uint8Array([v & 255]);
const u16 = v => new Uint8Array([(v >> 8) & 255, v & 255]);
const u32 = v => new Uint8Array([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
const u64 = v => cat(u32(Math.floor(v / 2 ** 32)), u32(v >>> 0));
const str = s => te.encode(s);
const zeros = n => new Uint8Array(n);
export const box = (t, ...p) => { const b = cat(...p); return cat(u32(b.length + 8), str(t), b) };
export const fbox = (t, v, f, ...p) => box(t, u8(v), u8(f >> 16), u8(f >> 8), u8(f), ...p);
const MATRIX = cat(...[0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].map(u32));
const TIMESCALE = 1000;
const SAMPLE_MS = 6 * 3600 * 1000; // one frame shown for up to 6 hours

// ---------- 1. Encode ----------
// High/Main/Baseline at level 4.0 first (frames up to 960x2176), then 5.1 for taller frames.
const AVC_CODECS = ['avc1.640028', 'avc1.4d0028', 'avc1.42e028', 'avc1.640033', 'avc1.42e033'];
const ENCODE_TIMEOUT_MS = 10_000;
const cfgCache = new Map();

// Finds an H.264 config this device can encode at exactly this frame size.
export async function probeEncoder(width, height) {
  if (!('VideoEncoder' in self)) throw new Error('This browser has no WebCodecs video encoder. Use an up-to-date Chrome or Edge.');
  const id = `${width}x${height}`;
  if (cfgCache.has(id)) return cfgCache.get(id);
  for (const codec of AVC_CODECS) {
    const c = { codec, width, height, bitrate: 8e6, framerate: 1, avc: { format: 'avc' }, latencyMode: 'quality' };
    try { if ((await VideoEncoder.isConfigSupported(c)).supported) { cfgCache.set(id, c); return c } } catch { }
  }
  throw new Error(`This device cannot encode H.264 video at ${width}x${height}.`);
}

export async function encodeCanvas(canvas) {
  const cfg = await probeEncoder(canvas.width, canvas.height);
  let data, desc, err;
  const enc = new VideoEncoder({
    output: (chunk, meta) => {
      const d = meta?.decoderConfig?.description;
      if (d) desc = d instanceof ArrayBuffer ? new Uint8Array(d.slice(0)) : new Uint8Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
      data = new Uint8Array(chunk.byteLength); chunk.copyTo(data);
    },
    error: e => { err = e }
  });
  try {
    enc.configure(cfg);
    const frame = new VideoFrame(canvas, { timestamp: 0, duration: 1e6 });
    enc.encode(frame, { keyFrame: true });
    frame.close();
    await Promise.race([enc.flush(), new Promise((_, rej) => setTimeout(() => rej(new Error('The video encoder did not respond.')), ENCODE_TIMEOUT_MS))]);
  } finally { if (enc.state !== 'closed') enc.close() }
  if (err) throw err;
  if (!data || !desc) throw new Error('The encoder returned no frame.');
  const hex = b => b.toString(16).padStart(2, '0');
  return { data, avcC: desc, codec: `avc1.${hex(desc[1])}${hex(desc[2])}${hex(desc[3])}`, width: cfg.width, height: cfg.height };
}

// ---------- 2. Encrypt (Common Encryption, ISO/IEC 23001-7) ----------
// Slice NAL units keep their length, NAL header and the first 32 bytes clear
// (this covers the slice header, which hardware decoders need to read).
// The protected part is a whole number of 16-byte blocks.
const CLEAR_SLICE_PREFIX = 32;

// The senc/saiz entry for one sample is at most 255 bytes, which allows 40 subsamples
// with an 8-byte IV (cenc) or 42 without (cbcs).
const MAX_SUBS = { cenc: 40, cbcs: 42 };

function subsamples(data, nalLen, scheme) {
  const nals = [];
  for (let p = 0; p < data.length;) {
    let n = 0; for (let i = 0; i < nalLen; i++) n = n * 256 + data[p + i];
    const end = p + nalLen + n, type = data[p + nalLen] & 0x1f;
    let prot = 0;
    if (type >= 1 && type <= 5 && n > 1 + CLEAR_SLICE_PREFIX + 16) { const body = n - 1 - CLEAR_SLICE_PREFIX; prot = body - body % 16 }
    nals.push({ start: p, end, prot });
    p = end;
  }
  // Clear-only NAL units are folded into the clear bytes of the next protected one.
  // If an encoder makes more slices than an entry can describe, the remaining slices
  // stay clear: the sample is still signalled as encrypted, so it still goes to the
  // secure decoder, but less of it is encrypted.
  const subs = [], ranges = []; let clear = 0, downgraded = false;
  const push = (c, p) => { while (c > 0xffff) { subs.push([0xffff, 0]); c -= 0xffff } subs.push([c, p]) };
  for (const { start, end, prot } of nals) {
    // entries this slice needs, plus enough for everything after it if all of that stays clear
    const need = 1 + Math.floor((clear + end - start - prot) / 0xffff);
    const tail = Math.ceil((data.length - end) / 0xffff);
    if (prot && subs.length + need + tail <= MAX_SUBS[scheme]) {
      clear += end - start - prot;
      push(clear, prot); ranges.push([end - prot, end]); clear = 0;
    } else { if (prot) downgraded = true; clear += end - start }
  }
  if (clear) push(clear, 0);
  if (subs.length > MAX_SUBS[scheme]) throw new Error('Video frame has too many parts to encrypt.');
  return { subs, ranges, downgraded };
}

const keyCache = new Map();
async function aesKey(raw, name) {
  const id = name + [...raw].join(',');
  if (!keyCache.has(id)) keyCache.set(id, await crypto.subtle.importKey('raw', raw, { name }, false, ['encrypt']));
  return keyCache.get(id);
}

export async function encryptSample(data, { key, scheme, iv, nalLen }) {
  const out = data.slice();
  const { subs, ranges, downgraded } = subsamples(data, nalLen, scheme);
  if (scheme === 'cenc') {
    // AES-CTR over all protected bytes of the sample, as one continuous stream.
    const plain = cat(...ranges.map(([a, b]) => data.subarray(a, b)));
    const counter = cat(iv, zeros(8));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CTR', counter, length: 64 }, await aesKey(key, 'AES-CTR'), plain));
    let o = 0; for (const [a, b] of ranges) { out.set(ct.subarray(o, o + b - a), a); o += b - a }
  } else {
    // 'cbcs': AES-CBC, pattern 1 encrypted : 9 clear blocks, IV reset per subsample.
    const k = await aesKey(key, 'AES-CBC');
    for (const [a, b] of ranges) {
      const idx = []; for (let blk = 0; a + blk * 16 + 16 <= b; blk += 10) idx.push(a + blk * 16);
      const plain = cat(...idx.map(s => data.subarray(s, s + 16)));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, k, plain)); // last block is padding: dropped
      idx.forEach((s, i) => out.set(ct.subarray(i * 16, i * 16 + 16), s));
    }
  }
  return { data: out, subs, downgraded };
}

// ---------- 3. Package (fragmented MP4) ----------
export function initSegment({ width, height, avcC, kid, scheme, iv, pssh = [] }) {
  const tenc = scheme === 'cenc'
    ? fbox('tenc', 0, 0, u8(0), u8(0), u8(1), u8(8), kid)
    : fbox('tenc', 1, 0, u8(0), u8(0x19), u8(1), u8(0), kid, u8(16), iv);
  const sinf = box('sinf', box('frma', str('avc1')), fbox('schm', 0, 0, str(scheme), u32(0x10000)), box('schi', tenc));
  const encv = box('encv', zeros(6), u16(1), zeros(16), u16(width), u16(height), u32(0x480000), u32(0x480000), u32(0), u16(1), zeros(32), u16(0x18), u16(0xffff), box('avcC', avcC), sinf);
  const stbl = box('stbl', fbox('stsd', 0, 0, u32(1), encv), fbox('stts', 0, 0, u32(0)), fbox('stsc', 0, 0, u32(0)), fbox('stsz', 0, 0, u32(0), u32(0)), fbox('stco', 0, 0, u32(0)));
  const minf = box('minf', fbox('vmhd', 0, 1, zeros(8)), box('dinf', fbox('dref', 0, 0, u32(1), fbox('url ', 0, 1))), stbl);
  const mdia = box('mdia', fbox('mdhd', 0, 0, u32(0), u32(0), u32(TIMESCALE), u32(0), u16(0x55c4), u16(0)), fbox('hdlr', 0, 0, u32(0), str('vide'), zeros(12), str('VideoHandler\0')), minf);
  const trak = box('trak', fbox('tkhd', 0, 3, u32(0), u32(0), u32(1), u32(0), u32(0), zeros(8), u16(0), u16(0), u16(0), u16(0), MATRIX, u32(width * 65536), u32(height * 65536)), mdia);
  const moov = box('moov', fbox('mvhd', 0, 0, u32(0), u32(0), u32(TIMESCALE), u32(0), u32(0x10000), u16(0x100), zeros(10), MATRIX, zeros(24), u32(2)), trak, box('mvex', fbox('trex', 0, 0, u32(1), u32(1), u32(0), u32(0), u32(0))), ...pssh);
  return cat(box('ftyp', str('iso6'), u32(0), str('iso6'), str('isom'), str('avc1'), str('dash')), moov);
}

export function mediaSegment({ data, subs, scheme, iv, seq = 1 }) {
  const entry = cat(scheme === 'cenc' ? iv : zeros(0), u16(subs.length), ...subs.map(([c, p]) => cat(u16(c), u32(p))));
  if (entry.length > 255) throw new Error('Too many subsamples for one saiz entry.');
  const build = (saioOff, dataOff) => {
    const tfhd = fbox('tfhd', 0, 0x020000, u32(1));
    const tfdt = fbox('tfdt', 1, 0, u64(0));
    const trun = fbox('trun', 0, 0x701, u32(1), u32(dataOff), u32(SAMPLE_MS), u32(data.length), u32(0x02000000));
    const saiz = fbox('saiz', 0, 0, u8(0), u32(1), u8(entry.length));
    const saio = fbox('saio', 0, 0, u32(1), u32(saioOff));
    const senc = fbox('senc', 0, 2, u32(1), entry);
    const mfhd = fbox('mfhd', 0, 0, u32(seq));
    const moof = box('moof', mfhd, box('traf', tfhd, tfdt, trun, saiz, saio, senc));
    return { moof, sencPos: 8 + mfhd.length + 8 + tfhd.length + tfdt.length + trun.length + saiz.length + saio.length };
  };
  const first = build(0, 0);
  const { moof } = build(first.sencPos + 16, first.moof.length + 8);
  return cat(moof, box('mdat', data));
}

// ---------- 4. All together ----------
export async function buildProtectedVideo(canvas, { kid, key, scheme, pssh }) {
  const t0 = performance.now();
  const enc = await encodeCanvas(canvas);
  const t1 = performance.now();
  const iv = crypto.getRandomValues(new Uint8Array(scheme === 'cenc' ? 8 : 16));
  const nalLen = (enc.avcC[4] & 3) + 1;
  const { data, subs, downgraded } = await encryptSample(enc.data, { key, scheme, iv, nalLen });
  const init = initSegment({ ...enc, kid, scheme, iv, pssh });
  const media = mediaSegment({ data, subs, scheme, iv });
  const t2 = performance.now();
  if (downgraded) console.warn('Encoder produced many slices; some were left unencrypted (still routed to the secure decoder).');
  return { init, media, codec: enc.codec, width: enc.width, height: enc.height, downgraded, ms: { encode: t1 - t0, encrypt: t2 - t1 } };
}
