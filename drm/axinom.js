// drm/axinom.js — hardware DRM through Axinom DRM's licence service.
//
// The browser already encrypted the questions with the exam's key, so there is no
// packaging step. Right before each licence request the browser asks our server for a
// short-lived token (an "entitlement message"). It carries the key inline, encrypted with
// your communication key, and demands hardware-backed playback. Because the token is
// minted per request and only for an active exam, a finished or expired exam gets no
// new licence.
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
//   AXINOM_WV_CERT      Widevine service certificate (base64). Optional: saves one round trip
//                       per exam start on Android, where Chrome asks for it first.
//   AXINOM_REQUIRE_HW   "false" to allow software DRM (e.g. desktop Chrome on Mac) — no black screenshots there
import { createHmac, createCipheriv } from 'node:crypto';

const guid = b => { const h = b.toString('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` };
const b64url = o => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');

export function checkAxinomConfig() {
  const id = process.env.AXINOM_COM_KEY_ID, key = process.env.AXINOM_COM_KEY;
  if (!id || !key) throw new Error('DRM_MODE=axinom needs AXINOM_COM_KEY_ID and AXINOM_COM_KEY.');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error('AXINOM_COM_KEY_ID must be a GUID.');
  if (Buffer.from(key, 'base64').length !== 32) throw new Error('AXINOM_COM_KEY must be 32 bytes, base64-encoded.');
}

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

export function axinomDrm({ scheme }) {
  const hw = process.env.AXINOM_REQUIRE_HW !== 'false';
  const cert = process.env.AXINOM_WV_CERT;
  return {
    mode: 'axinom', scheme,
    order: ['widevine', 'playready'],
    systems: {
      widevine: { url: process.env.AXINOM_WV_URL || 'https://drm-widevine-licensing.axprod.net/AcquireLicense', tokenUrl: '/api/license/token', robustness: hw ? ['HW_SECURE_ALL', 'HW_SECURE_DECODE'] : ['HW_SECURE_ALL', 'HW_SECURE_DECODE', 'SW_SECURE_DECODE', 'SW_SECURE_CRYPTO'], ...(cert ? { serverCertificate: cert } : {}) },
      playready: { url: process.env.AXINOM_PR_URL || 'https://drm-playready-licensing.axprod.net/AcquireLicense', tokenUrl: '/api/license/token', robustness: hw ? ['3000'] : ['3000', '2000'] }
    },
    // Server-side only (not serialised to the browser): headers for one licence request.
    tokenHeaders(session) {
      const comKey = Buffer.from(process.env.AXINOM_COM_KEY, 'base64');
      const now = Date.now();
      const message = {
        version: 1,
        com_key_id: process.env.AXINOM_COM_KEY_ID,
        message: {
          type: 'entitlement_message',
          version: 2,
          // the licence lives until the exam ends; the token itself only for a minute
          license: { duration: Math.max(60, Math.ceil((session.expiresAt - now) / 1000)), allow_persistence: false },
          content_keys_source: { inline: [{ id: guid(session.kid), encrypted_key: wrapKey(session.key, comKey), usage_policy: 'exam' }] },
          content_key_usage_policies: [{
            name: 'exam',
            widevine: { device_security_level: hw ? 'HW_SECURE_ALL' : 'SW_SECURE_CRYPTO' },
            playready: { min_device_security_level: hw ? 3000 : 2000, play_enablers: [] }
          }]
        },
        begin_date: new Date(now - 60_000).toISOString(),   // allows for clock difference with Axinom
        expiration_date: new Date(now + 60_000).toISOString()
      };
      return { 'X-AxDRM-Message': sign(message, comKey) };
    }
  };
}
