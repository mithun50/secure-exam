// drm/widevine-test.js — Google's PUBLIC Widevine test servers (signer "widevine_test").
//
// FOR TRYING HARDWARE PROTECTION ONLY. Google publishes these credentials for development;
// the servers have no uptime promise and must not be used for real exams.
//
// How it fits together:
//   1. At exam start our server asks Google's test key server for a key for a random
//      content id (one per candidate's exam). The answer carries the key, its id and a
//      Widevine PSSH holding that content id and the scheme (checked against the live
//      server: the PSSH has no key id or provider; the proxy URL names the provider).
//   2. The browser encrypts the questions with that key and puts the PSSH in the video.
//   3. The phone's Widevine module sends its licence request to OUR server, which checks
//      the exam is still active and forwards it to Google's test licence proxy, which
//      expects the raw request bytes and finds the key from the content id inside them.
//
// Request format, credentials and signing follow Shaka Packager:
//   docs/source/tutorials/widevine.rst, packager/media/base/widevine_key_source.cc,
//   request_signer.cc, proto_json_util.cc (snake_case JSON; proto `bytes` fields as base64).
import { createHash, createCipheriv } from 'node:crypto';

// Overridable for tests (test/widevine.js points them at local fakes).
export const KEY_SERVER = process.env.WIDEVINE_KEY_SERVER || 'https://license.uat.widevine.com/cenc/getcontentkey/widevine_test';
export const LICENCE_PROXY = process.env.WIDEVINE_LICENCE_PROXY || 'https://proxy.uat.widevine.com/proxy?provider=widevine_test';
const SIGNER = 'widevine_test';
export const AES_KEY = Buffer.from('1ae8ccd0e7985cc0b6203a55855a1034afc252980e970ca90e5202689f947ab9', 'hex');
export const AES_IV = Buffer.from('d58ce954203b7c9a9a9d467f59839249', 'hex');
const WIDEVINE_SYSTEM_ID = Buffer.from('edef8ba979d64acea3c827dcd51d21ed', 'hex');
const TIMEOUT_MS = 10_000;

// signature = AES-256-CBC(PKCS#7)(SHA-1(request JSON)), as in Shaka's AesRequestSigner.
export function sign(requestJson) {
  const hash = createHash('sha1').update(requestJson).digest();
  const c = createCipheriv('aes-256-cbc', AES_KEY, AES_IV);
  return Buffer.concat([c.update(hash), c.final()]);
}

export function keyRequestBody(contentId, scheme) {
  const request = JSON.stringify({
    content_id: contentId.toString('base64'),
    tracks: [{ type: 'SD' }],
    drm_types: ['WIDEVINE'],
    protection_scheme: scheme === 'cbcs' ? 'CBCS' : 'CENC'
  });
  return JSON.stringify({
    request: Buffer.from(request).toString('base64'),
    signature: sign(request).toString('base64'),
    signer: SIGNER
  });
}

const psshBox = data => {
  const size = 32 + data.length, b = Buffer.alloc(size);
  b.writeUInt32BE(size, 0); b.write('pssh', 4); b.writeUInt32BE(0, 8); // version 0, flags 0
  WIDEVINE_SYSTEM_ID.copy(b, 12); b.writeUInt32BE(data.length, 28); data.copy(b, 32);
  return b;
};

// Parses the key server's answer into { kid, key, pssh } (pssh = full Widevine PSSH box).
export function parseKeyResponse(text) {
  const outer = JSON.parse(text);
  if (!outer.response) throw new Error(`Widevine test key server: unexpected answer ${text.slice(0, 200)}`);
  const res = JSON.parse(Buffer.from(outer.response, 'base64').toString('utf8'));
  if (res.status !== 'OK') throw new Error(`Widevine test key server refused: ${res.status}`);
  const track = (res.tracks || []).find(t => t.type === 'SD') || (res.tracks || [])[0];
  if (!track?.key_id || !track?.key) throw new Error('Widevine test key server returned no key.');
  const p = (track.pssh || []).find(x => !x.drm_type || x.drm_type === 'WIDEVINE') || {};
  const pssh = p.boxes ? Buffer.from(p.boxes, 'base64') : p.data ? psshBox(Buffer.from(p.data, 'base64')) : null;
  if (!pssh) throw new Error('Widevine test key server returned no PSSH.');
  return { kid: Buffer.from(track.key_id, 'base64'), key: Buffer.from(track.key, 'base64'), pssh };
}

export async function getContentKey(contentId, scheme) {
  const r = await fetch(KEY_SERVER, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: keyRequestBody(contentId, scheme), signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`Widevine test key server error ${r.status}: ${text.slice(0, 200)}`);
  const out = parseKeyResponse(text);
  if (out.kid.length !== 16 || out.key.length !== 16) throw new Error('Widevine test key server returned a key of the wrong size.');
  return out;
}

// Forwards the device's licence request (raw bytes) and returns the raw licence.
export async function forwardLicence(challenge) {
  const r = await fetch(LICENCE_PROXY, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
    body: challenge, signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  return { status: r.status, body: Buffer.from(await r.arrayBuffer()) };
}

export function widevineTestDrm({ scheme, pssh }) {
  const hw = process.env.WIDEVINE_REQUIRE_HW !== 'false';
  return {
    mode: 'widevine-test', scheme, order: ['widevine'],
    ...(pssh ? { pssh: pssh.toString('base64') } : {}),
    systems: { widevine: { url: '/api/license/widevine', auth: true, robustness: hw ? ['HW_SECURE_ALL', 'HW_SECURE_DECODE'] : ['HW_SECURE_ALL', 'HW_SECURE_DECODE', 'SW_SECURE_DECODE', 'SW_SECURE_CRYPTO'] } }
  };
}
