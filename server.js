// server.js — exam API + licence gate. No dependencies: `node server.js`.
//
//   DRM_MODE=clearkey  (default) local testing: encrypted, but no screenshot blocking
//   DRM_MODE=axinom    hardware DRM via Axinom (see drm/axinom.js and README.md)
//   SCHEME=cenc|cbcs   encryption scheme (cenc: Widevine/PlayReady; cbcs: also FairPlay-ready)
//   EXAM_MINUTES=30    time limit; licences are refused after it
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { axinomDrm } from './drm/axinom.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const PORT = +process.env.PORT || 8080;
const MODE = process.env.DRM_MODE || 'clearkey';
const SCHEME = process.env.SCHEME || 'cenc';
const EXAM_MS = (+process.env.EXAM_MINUTES || 30) * 60_000;
const EXAM = JSON.parse(await readFile(path.join(ROOT, 'data/exam.json'), 'utf8'));
const sessions = new Map(); // in memory: use Redis or your database in production

const hex = b => b.toString('hex');
const b64url = b => b.toString('base64url');
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = randomBytes(4).readUInt32BE() % (i + 1);[a[i], a[j]] = [a[j], a[i]] } return a };

function drmConfig(s) {
  if (MODE === 'clearkey') return {
    mode: 'clearkey', scheme: SCHEME, order: ['clearkey'],
    systems: { clearkey: { url: '/api/license/clearkey', headers: { Authorization: 'Bearer ' + s.token } } }
  };
  if (MODE === 'axinom') return axinomDrm(s, { scheme: SCHEME, expiresAt: s.expiresAt });
  throw new Error('Unknown DRM_MODE ' + MODE);
}

function auth(req) {
  const t = (req.headers.authorization || '').replace(/^Bearer /, '');
  for (const s of sessions.values()) {
    const a = Buffer.from(s.token), b = Buffer.from(t);
    if (a.length === b.length && timingSafeEqual(a, b)) return s;
  }
  return null;
}
const active = s => s && !s.finished && Date.now() < s.expiresAt;

const routes = {
  'POST /api/exam/start'(body) {
    const name = String(body.name || '').trim().slice(0, 80);
    if (!name) return [400, { error: 'Name is required.' }];
    const s = {
      id: hex(randomBytes(12)), token: b64url(randomBytes(32)), candidate: name,
      startedAt: Date.now(), expiresAt: Date.now() + EXAM_MS, answers: {}, finished: false,
      // a fresh random key per question, per candidate
      questions: shuffle(EXAM.questions.map(q => ({ ...q, kid: randomBytes(16), key: randomBytes(16) })))
    };
    sessions.set(s.id, s);
    return [200, {
      sessionId: s.id, token: s.token, candidate: s.candidate, expiresAt: s.expiresAt,
      // the browser needs text + key to draw and encrypt; the correct answer never leaves the server
      questions: s.questions.map(q => ({ id: q.id, text: q.text, options: q.options, kid: hex(q.kid), key: hex(q.key) })),
      drm: drmConfig(s)
    }];
  },

  // ClearKey licence (test mode). Same gate a real provider token gets: session active + only its own keys.
  'POST /api/license/clearkey'(body, s) {
    if (MODE !== 'clearkey') return [404, { error: 'Not in ClearKey mode.' }];
    if (!active(s)) return [403, { error: 'Exam not active.' }];
    const want = new Set((body.kids || []).map(k => Buffer.from(k, 'base64url').toString('hex')));
    const keys = s.questions.filter(q => want.has(hex(q.kid))).map(q => ({ kty: 'oct', kid: b64url(q.kid), k: b64url(q.key) }));
    return [200, { keys, type: 'temporary' }];
  },

  'POST /api/answer'(body, s) {
    if (!active(s)) return [403, { error: 'Exam not active.' }];
    const q = s.questions.find(x => x.id === body.questionId);
    if (!q || !Number.isInteger(body.choice) || body.choice < 0 || body.choice >= q.options.length) return [400, { error: 'Bad answer.' }];
    s.answers[q.id] = body.choice;
    return [200, { ok: true }];
  },

  'POST /api/exam/finish'(body, s) {
    if (!s) return [401, { error: 'Not signed in.' }];
    s.finished = true;
    const score = s.questions.filter(q => s.answers[q.id] === q.answer).length;
    return [200, { score, total: s.questions.length }];
  }
};

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };
const SECURITY = {
  'Permissions-Policy': 'encrypted-media=(self)',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) {
      const route = routes[`${req.method} ${url.pathname}`];
      if (!route) { res.writeHead(404, SECURITY).end(); return }
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 1e5) throw new Error('Body too large') }
      let body = {}; try { body = raw ? JSON.parse(raw) : {} } catch { return void res.writeHead(400, SECURITY).end() }
      const [code, out] = route(body, auth(req));
      res.writeHead(code, { ...SECURITY, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(out));
      return;
    }
    const file = path.join(PUBLIC, path.normalize(url.pathname === '/' ? '/index.html' : url.pathname));
    if (!file.startsWith(PUBLIC)) { res.writeHead(403).end(); return }
    const data = await readFile(file);
    res.writeHead(200, { ...SECURITY, 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' }).end(data);
  } catch (e) {
    if (e.code === 'ENOENT') res.writeHead(404, SECURITY).end();
    else { console.error(e); res.writeHead(500, SECURITY).end() }
  }
}).listen(PORT, () => console.log(`Secure exam on http://localhost:${PORT}  (DRM_MODE=${MODE}, SCHEME=${SCHEME})`));
