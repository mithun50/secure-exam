// server.js — exam API + licence gate. No dependencies: `node server.js`.
//
//   DRM_MODE=clearkey  (default) local testing: encrypted, but no screenshot blocking
//   DRM_MODE=axinom    hardware DRM via Axinom (see drm/axinom.js and README.md)
//   DRM_MODE=widevine-test  Google's PUBLIC Widevine test servers: free, for trying the black
//                      screenshot on an Android phone; never for real exams (drm/widevine-test.js)
//   SCHEME=cenc|cbcs   encryption scheme (cenc: Widevine/PlayReady; cbcs: also FairPlay-ready)
//   EXAM_MINUTES=30    time limit
//   SHOW_SCORE=true    return the score when a candidate submits (off by default: a score
//                      returned per attempt lets anyone work out the answers by trial)
//   data/candidates.json  (or CANDIDATES_FILE) optional list of {"code","name"}: when present, an access code is
//                      required to start and each code can start only one exam
//   ADMIN_TOKEN=...    enables POST /api/admin/reset-code {code} (header "Authorization: Bearer <ADMIN_TOKEN>")
//                      to let a candidate start again, e.g. after a device problem
//   FALLBACK=canvas    (default) devices without hardware DRM get basic protection (split-frame
//                      canvas: screenshots only capture part of each question); FALLBACK=block refuses them
//   TRUST_PROXY=1      behind a reverse proxy or tunnel: take the client address for the start
//                      rate limit from the last X-Forwarded-For entry
import http from 'node:http';
import { readFile, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { axinomDrm, checkAxinomConfig } from './drm/axinom.js';
import { getContentKey, forwardLicence, widevineTestDrm } from './drm/widevine-test.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const PORT = +process.env.PORT || 8080;
const MODE = process.env.DRM_MODE || 'clearkey';
const SCHEME = process.env.SCHEME || 'cenc';
const EXAM_MS = (+process.env.EXAM_MINUTES || 30) * 60_000;
const SHOW_SCORE = process.env.SHOW_SCORE === 'true';
const RESULTS = process.env.RESULTS_FILE || path.join(ROOT, 'data/results.jsonl');
const GRACE_MS = 30_000;          // answers sent with "finish" just after time-up still count
const KEEP_MS = 10 * 60_000;      // forget sessions this long after they end
const MAX_SESSIONS = +process.env.MAX_SESSIONS || 10_000;
const STARTS_PER_MIN = +process.env.STARTS_PER_MIN || 60; // per client address
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const FALLBACK = process.env.FALLBACK === 'block' ? 'block' : 'canvas';
const MAX_BODY = 100_000;

if (!['clearkey', 'axinom', 'widevine-test'].includes(MODE)) throw new Error('DRM_MODE must be clearkey, axinom or widevine-test');
if (!['cenc', 'cbcs'].includes(SCHEME)) throw new Error('SCHEME must be cenc or cbcs');
if (MODE === 'axinom') checkAxinomConfig(); // fail at startup, not per candidate
await appendFile(process.env.RESULTS_FILE || path.join(ROOT, 'data/results.jsonl'), ''); // fail at startup if results can't be written

const EXAM = JSON.parse(await readFile(path.join(ROOT, 'data/exam.json'), 'utf8'));
const CODES_FILE = process.env.CANDIDATES_FILE || path.join(ROOT, 'data/candidates.json');
const normCode = c => String(c).trim().toUpperCase(); // codes are case-insensitive
const CODES = existsSync(CODES_FILE) ? new Map(JSON.parse(await readFile(CODES_FILE, 'utf8')).map(c => [normCode(c.code), String(c.name)])) : null;
const usedCodes = new Map(); // code -> session id ('' while the session is being created)
const sessions = new Map(); // in memory: use Redis or your database in production

const hex = b => b.toString('hex');
const b64url = b => b.toString('base64url');
const sha = s => createHash('sha256').update(s).digest();
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = randomBytes(4).readUInt32BE() % (i + 1);[a[i], a[j]] = [a[j], a[i]] } return a };
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const active = s => !!s && !s.finished && Date.now() < s.expiresAt;

// Token = "<session id>.<secret>": O(1) lookup, then one constant-time compare of hashes.
function auth(req) {
  const m = /^Bearer ([0-9a-f]{24})\.([\w-]{43})$/.exec(req.headers.authorization || '');
  const s = m && sessions.get(m[1]);
  return s && timingSafeEqual(sha(m[2]), s.secretHash) ? s : null;
}

// The DRM setup the browser needs. Without a session (in /api/config) it lets the device
// check it can play the exam BEFORE an access code is used up.
function drmConfig(s) {
  if (MODE === 'clearkey') return {
    mode: 'clearkey', scheme: SCHEME, order: ['clearkey'],
    systems: { clearkey: { url: '/api/license/clearkey', auth: true } }
  };
  if (MODE === 'widevine-test') return widevineTestDrm({ scheme: SCHEME, pssh: s?.pssh });
  return axinomDrm({ scheme: SCHEME });
}

// What the browser gets: question text + the exam key (needed to draw and encrypt on the
// device). Correct answers never leave the server.
const payload = (s, token) => ({
  sessionId: s.id, ...(token ? { token } : {}), candidate: s.candidate,
  remainingMs: Math.max(0, s.expiresAt - Date.now()),
  kid: hex(s.kid), key: hex(s.key),
  questions: s.questions.map(q => ({ id: q.id, text: q.text, options: q.options })),
  answers: s.answers, // { questionId: { choice, seq } }
  drm: drmConfig(s)
});

// Client address for the rate limit. Behind a proxy every request comes from the proxy, so with
// TRUST_PROXY=1 use the address the proxy appended (the LAST X-Forwarded-For entry: earlier
// entries can be forged by the client).
function clientAddress(req) {
  const xff = TRUST_PROXY && req.headers['x-forwarded-for'];
  return xff ? xff.split(',').at(-1).trim() : req.socket.remoteAddress;
}
const startLog = new Map(); // address -> times of accepted starts in the last minute
function rateLimited(addr) {
  const now = Date.now(), t = (startLog.get(addr) || []).filter(x => now - x < 60_000);
  if (t.length >= STARTS_PER_MIN) { startLog.set(addr, t); return true } // refused tries don't count
  t.push(now); startLog.set(addr, t);
  return false;
}

// Ends the exam and writes the result. Resolves only once the result is on disk; if writing
// fails it throws, the client retries, and the session is kept until it succeeds.
async function finish(s, extra) {
  if (!s.finished) {
    s.finished = true; s.finishedAt = Date.now();
    const score = s.questions.filter(q => s.answers[q.id]?.choice === q.answer).length;
    s.result = { score, total: s.questions.length, answered: Object.keys(s.answers).length };
    s.resultLine = { at: new Date().toISOString(), session: s.id, candidate: s.candidate, code: s.code || null, protection: s.protection, ...s.result, timedOut: Date.now() >= s.expiresAt, ...extra };
  }
  if (!s.resultSaved) {
    s.resultWrite ||= appendFile(RESULTS, JSON.stringify(s.resultLine) + '\n').then(() => { s.resultSaved = true }).finally(() => { s.resultWrite = null });
    await s.resultWrite;
  }
  return { submitted: true, answered: s.result.answered, total: s.result.total, ...(SHOW_SCORE ? { score: s.result.score } : {}) };
}

// Returns 'bad', 'saved' or 'stale' (a newer answer for this question is already stored).
function saveAnswer(s, qid, choice, seq) {
  const q = s.questions.find(x => x.id === qid);
  if (!q || !Number.isInteger(choice) || choice < 0 || choice >= q.options.length) return 'bad';
  if (!Number.isSafeInteger(seq) || seq < 0) seq = 0;
  const prev = s.answers[qid];
  if (prev && seq < prev.seq) return 'stale';
  s.answers[qid] = { choice, seq };
  return 'saved';
}

const routes = {
  'GET /api/config'() {
    return [200, { codeRequired: !!CODES, mode: MODE, fallback: FALLBACK, drm: drmConfig(null) }];
  },

  // Time left, for the client to keep its countdown right after sleep or a clock change.
  'POST /api/exam/status'(body, s) {
    if (!s) return [401, { error: 'Session not found or expired.' }];
    return [200, { remainingMs: Math.max(0, s.expiresAt - Date.now()), finished: s.finished }];
  },

  // Lets a candidate start again (their unfinished exam is closed and recorded).
  async 'POST /api/admin/reset-code'(body, _s, req) {
    const t = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (!ADMIN_TOKEN || !timingSafeEqual(sha(t), sha(ADMIN_TOKEN))) return [403, { error: 'Not allowed.' }];
    if (!CODES) return [404, { error: 'Access codes are not in use.' }];
    const code = normCode(body.code ?? '');
    if (!CODES.has(code)) return [404, { error: 'Unknown code.' }];
    const old = sessions.get(usedCodes.get(code));
    if (old) { await finish(old, { auto: true, closedBy: 'admin-reset' }); sessions.delete(old.id) }
    usedCodes.delete(code);
    return [200, { ok: true }];
  },

  async 'POST /api/exam/start'(body, _s, req) {
    if (rateLimited(clientAddress(req))) return [429, { error: 'Too many attempts. Wait a minute and try again.' }];
    if (sessions.size >= MAX_SESSIONS) return [503, { error: 'The exam server is full. Try again shortly.' }];
    const protection = body.protection === 'fallback' ? 'fallback' : 'hardware';
    if (protection === 'fallback' && FALLBACK === 'block') return [403, { error: 'This exam needs a device with hardware protection.' }];
    let name, code = null;
    if (CODES) {
      code = typeof body.code === 'string' ? normCode(body.code) : '';
      if (!CODES.has(code)) return [403, { error: 'That access code is not valid.' }];
      if (usedCodes.has(code)) return [409, { error: 'That access code has already been used. If your exam was interrupted, reopen it on the same device, or ask the organiser to reset your code.' }];
      name = CODES.get(code);
      usedCodes.set(code, ''); // reserve now: the key server call below can take seconds
    } else {
      name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
      if (!name) return [400, { error: 'Name is required.' }];
    }
    const id = hex(randomBytes(12)), secret = b64url(randomBytes(32));
    // one key per candidate's exam; each question gets its own random IV
    let keys = { kid: randomBytes(16), key: randomBytes(16), pssh: null };
    if (MODE === 'widevine-test') {
      try { keys = await getContentKey(randomBytes(16), SCHEME) }
      catch (e) { console.error(e); if (code) usedCodes.delete(code); return [502, { error: 'The Widevine test key server is not answering. Try again shortly.' }] }
    }
    const s = {
      id, secretHash: sha(secret), candidate: name, code, protection,
      startedAt: Date.now(), expiresAt: Date.now() + EXAM_MS, answers: {}, finished: false,
      ...keys,
      questions: shuffle(EXAM.questions.map(q => ({ ...q })))
    };
    const out = payload(s, `${id}.${secret}`); // built first, so a DRM config error leaks no session
    sessions.set(id, s);
    if (code) usedCodes.set(code, id);
    return [200, out];
  },

  // Reopen after a reload or crash, with the same token.
  'POST /api/exam/resume'(body, s) {
    if (!s) return [401, { error: 'Session not found or expired.' }];
    if (s.finished) return [409, { error: 'This exam has already been submitted.' }];
    if (!active(s)) return [409, { error: 'Time is up for this exam.' }];
    if (body.protection === 'fallback') { // reopened on a weaker device: record the weaker protection
      if (FALLBACK === 'block') return [403, { error: 'This exam needs a device with hardware protection.' }];
      s.protection = 'fallback';
    }
    return [200, payload(s)];
  },

  // ClearKey licence (test mode): session active + only its own key.
  'POST /api/license/clearkey'(body, s) {
    if (MODE !== 'clearkey') return [404, { error: 'Not in ClearKey mode.' }];
    if (!active(s)) return [403, { error: 'Exam not active.' }];
    if (!Array.isArray(body.kids) || !body.kids.every(k => typeof k === 'string')) return [400, { error: 'Bad licence request.' }];
    const want = new Set(body.kids.map(k => Buffer.from(k, 'base64url').toString('hex')));
    const keys = want.has(hex(s.kid)) ? [{ kty: 'oct', kid: b64url(s.kid), k: b64url(s.key) }] : [];
    return [200, { keys, type: 'temporary' }];
  },

  // Hardware DRM: a short-lived licence token, minted per licence request, so a finished or
  // expired exam gets no new licences.
  'POST /api/license/token'(body, s) {
    if (MODE !== 'axinom') return [404, { error: 'Not in provider mode.' }];
    if (!active(s)) return [403, { error: 'Exam not active.' }];
    return [200, { headers: axinomDrm({ scheme: SCHEME }).tokenHeaders(s) }];
  },

  // Widevine test mode: forward the device's licence request to Google's test proxy,
  // but only while this exam is active.
  async 'POST /api/license/widevine'(body, s) {
    if (MODE !== 'widevine-test') return [404, { error: 'Not in Widevine test mode.' }];
    if (!active(s)) return [403, { error: 'Exam not active.' }];
    if (!Buffer.isBuffer(body) || !body.length) return [400, { error: 'Bad licence request.' }];
    try {
      const r = await forwardLicence(body);
      return r.status === 200 ? [200, r.body] : [502, { error: `Widevine test licence server answered ${r.status}: ${r.body.toString('utf8').slice(0, 200)}` }];
    } catch (e) { console.error(e); return [502, { error: 'The Widevine test licence server is not answering.' }] }
  },

  'POST /api/answer'(body, s) {
    if (!active(s)) return [403, { error: 'Exam not active.' }];
    const r = saveAnswer(s, body.questionId, body.choice, body.seq);
    if (r === 'bad') return [400, { error: 'Bad answer.' }];
    return [200, { ok: true, stale: r === 'stale' }];
  },

  // The client sends every answer it holds, so nothing in flight is lost.
  async 'POST /api/exam/finish'(body, s) {
    if (!s) return [401, { error: 'Session not found or expired.' }];
    if (!s.finished && Date.now() < s.expiresAt + GRACE_MS && isObj(body.answers))
      for (const [qid, v] of Object.entries(body.answers)) if (isObj(v)) saveAnswer(s, qid, v.choice, v.seq);
    try { return [200, await finish(s, { auto: body.auto === true })] }
    catch (e) { console.error('Could not save result', e); return [500, { error: 'Your answers are safe on the server, but the result could not be recorded yet. Please press Submit again.' }] }
  }
};

// Forget finished or expired sessions (their results are already in data/results.jsonl).
setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if ((!s.finished && now >= s.expiresAt + GRACE_MS) || (s.finished && !s.resultSaved && !s.resultWrite))
      finish(s, { auto: true, closedBy: 'server' }).catch(e => console.error('Could not save result', e));
    // keep a session until its result is on disk
    if (s.resultSaved && now > Math.max(s.expiresAt, s.finishedAt || 0) + KEEP_MS) sessions.delete(id);
  }
  for (const [ip, t] of startLog) if (!t.some(x => now - x < 60_000)) startLog.delete(ip);
}, 30_000).unref();

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };
const SECURITY = {
  'Permissions-Policy': 'encrypted-media=(self)',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
};
const send = (res, code, out) => Buffer.isBuffer(out)
  ? res.writeHead(code, { ...SECURITY, 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' }).end(out)
  : res.writeHead(code, { ...SECURITY, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(out));
const RAW_BODY = new Set(['POST /api/license/widevine']); // licence requests are binary

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) {
      const route = routes[`${req.method} ${url.pathname}`];
      if (!route) return send(res, 404, { error: 'Not found.' });
      const chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > MAX_BODY) { res.setHeader('Connection', 'close'); return send(res, 413, { error: 'Request too large.' }) } chunks.push(c) }
      const raw = Buffer.concat(chunks);
      let body = {};
      if (RAW_BODY.has(`${req.method} ${url.pathname}`)) body = raw;
      else {
        if (raw.length) { try { body = JSON.parse(raw.toString('utf8')) } catch { return send(res, 400, { error: 'Bad JSON.' }) } }
        if (!isObj(body)) return send(res, 400, { error: 'Bad request.' });
      }
      const [code, out] = await route(body, auth(req), req);
      return send(res, code, out);
    }
    const decoded = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    if (decoded.includes('\0')) { res.writeHead(400, SECURITY).end(); return }
    const rel = path.normalize(decoded);
    const file = path.join(PUBLIC, rel);
    if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403, SECURITY).end(); return }
    const data = await readFile(file);
    res.writeHead(200, { ...SECURITY, 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' }).end(data);
  } catch (e) {
    if (['ENOENT', 'EISDIR', 'ENOTDIR', 'ENAMETOOLONG'].includes(e.code)) res.writeHead(404, SECURITY).end();
    else if (e instanceof URIError) res.writeHead(400, SECURITY).end();
    else { console.error(e); if (!res.headersSent) res.writeHead(500, SECURITY).end() }
  }
}).listen(PORT, () => console.log(`Secure exam on http://localhost:${PORT}  (DRM_MODE=${MODE}, SCHEME=${SCHEME}${CODES ? ', access codes on' : ''}${SHOW_SCORE ? ', scores shown' : ''})`));
