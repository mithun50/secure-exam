// drm/axinom.js — hardware DRM through Axinom DRM's licence service.
//
// The browser already encrypted each question with its own key, so there is no
// packaging step. This module signs a licence token (an "entitlement message")
// that carries the keys inline, encrypted with your communication key, and
// demands hardware-backed playback. The browser sends it with the licence request.
//
// VERIFY BEFORE PRODUCTION: field names and the key-wrapping method below follow
// Axinom's entitlement message v2 as documented at the time of writing. Check
// them against your Axinom account docs and test on a real Android phone.
//
// Env:
//   AXINOM_COM_KEY_ID   communication key id (GUID)
//   AXINOM_COM_KEY      communication key (base64, 32 bytes)
//   AXINOM_WV_URL       Widevine licence URL (default Axinom's)
//   AXINOM_PR_URL       PlayReady licence URL (default Axinom's)
//   AXINOM_REQUIRE_HW   "false" to allow software DRM (e.g. desktop Chrome on Mac) — no black screenshots there
import { createHmac, createCipheriv } from 'node:crypto';

const guid = b => { const h = b.toString('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` };
const b64url = o => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');

function wrapKey(key, comKey) {
  // AES-256-CBC, IV = first 16 bytes of the communication key, no padding (key is one block).
  const c = createCipheriv('aes-256-cbc', comKey, comKey.subarray(0, 16));
  c.setAutoPadding(false);
  return Buffer.concat([c.update(key), c.final()]).toString('base64');
}

function sign(payload, secret) {
  const head = b64url({ alg: 'HS256', typ: 'JWT' }), body = b64url(payload);
  return `${head}.${body}.${createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url')}`;
}

export function axinomDrm(session, { scheme, expiresAt }) {
  const comKeyId = process.env.AXINOM_COM_KEY_ID, comKeyB64 = process.env.AXINOM_COM_KEY;
  if (!comKeyId || !comKeyB64) throw new Error('Set AXINOM_COM_KEY_ID and AXINOM_COM_KEY.');
  const comKey = Buffer.from(comKeyB64, 'base64');
  const hw = process.env.AXINOM_REQUIRE_HW !== 'false';
  const seconds = Math.max(60, Math.ceil((expiresAt - Date.now()) / 1000));

  const message = {
    version: 1,
    com_key_id: comKeyId,
    message: {
      type: 'entitlement_message',
      version: 2,
      license: { duration: seconds, allow_persistence: false },
      content_keys_source: {
        inline: session.questions.map(q => ({ id: guid(q.kid), encrypted_key: wrapKey(q.key, comKey), usage_policy: 'exam' }))
      },
      content_key_usage_policies: [{
        name: 'exam',
        widevine: { device_security_level: hw ? 'HW_SECURE_ALL' : 'SW_SECURE_CRYPTO' },
        playready: { min_device_security_level: hw ? 3000 : 2000, play_enablers: [] }
      }]
    },
    begin_date: new Date(Date.now() - 60_000).toISOString(),
    expiration_date: new Date(expiresAt).toISOString()
  };
  const token = sign(message, comKey);
  const headers = { 'X-AxDRM-Message': token };
  return {
    mode: 'axinom', scheme,
    order: ['widevine', 'playready'],
    systems: {
      widevine: { url: process.env.AXINOM_WV_URL || 'https://drm-widevine-licensing.axprod.net/AcquireLicense', headers, robustness: hw ? 'HW_SECURE_ALL' : 'SW_SECURE_CRYPTO' },
      playready: { url: process.env.AXINOM_PR_URL || 'https://drm-playready-licensing.axprod.net/AcquireLicense', headers, robustness: hw ? '3000' : '2000' }
    }
  };
}
