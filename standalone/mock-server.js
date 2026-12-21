// mock-server.js — STANDALONE DEMO ONLY.
// Stands in for server.js inside the browser so the exam runs on a static host.
// It answers the same /api/ calls (config, start, resume, ClearKey licence, answer, finish).
// Here the answers and keys live in the page, so this is for trying the flow, not for real exams.
(() => {
  const EXAM = [
    { id: 'q1', text: "Which gas makes up most of Earth's atmosphere?", options: ['Oxygen', 'Nitrogen', 'Carbon dioxide', 'Argon'], answer: 1 },
    { id: 'q2', text: 'What is the time complexity of binary search on a sorted array of n items?', options: ['O(n)', 'O(n log n)', 'O(log n)', 'O(1)'], answer: 2 },
    { id: 'q3', text: 'Which planet has the shortest year?', options: ['Mercury', 'Venus', 'Mars', 'Neptune'], answer: 0 },
    { id: 'q4', text: 'In HTTP, which status code means the requested resource was not found?', options: ['301', '403', '500', '404'], answer: 3 },
    { id: 'q5', text: 'Which data structure works on a first-in, first-out basis?', options: ['Stack', 'Queue', 'Tree', 'Hash map'], answer: 1 }
  ];
  const EXAM_MS = 30 * 60_000;
  const hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  const rnd = n => crypto.getRandomValues(new Uint8Array(n));
  const b64url = b => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const fromB64url = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
  const json = (code, o) => new Response(JSON.stringify(o), { status: code, headers: { 'Content-Type': 'application/json' } });
  const sessions = new Map();
  const S = h => { const m = /^Bearer (\w+)\./.exec(h || ''); return m && sessions.get(m[1]) };
  const active = s => s && !s.finished && Date.now() < s.expiresAt;
  const payload = (s, token) => ({
    sessionId: s.id, ...(token ? { token } : {}), candidate: s.candidate, remainingMs: Math.max(0, s.expiresAt - Date.now()),
    kid: hex(s.kid), key: hex(s.key),
    questions: s.qs.map(q => ({ id: q.id, text: q.text, options: q.options })),
    answers: s.answers,
    drm: { mode: 'clearkey', scheme: 'cenc', order: ['clearkey'], systems: { clearkey: { url: '/api/license/clearkey', auth: true } } }
  });
  const save = (s, qid, choice, seq) => {
    const q = s.qs.find(x => x.id === qid); if (!q || !Number.isInteger(choice)) return false;
    if (!Number.isSafeInteger(seq) || seq < 0) seq = 0;
    const prev = s.answers[qid]; if (!prev || seq >= prev.seq) s.answers[qid] = { choice, seq }; return true;
  };
  const routes = {
    'GET /api/config': () => json(200, { codeRequired: false, mode: 'clearkey', drm: { mode: 'clearkey', scheme: 'cenc', order: ['clearkey'], systems: { clearkey: { url: '/api/license/clearkey', auth: true } } } }),
    'POST /api/exam/status'(b, s) { return s ? json(200, { remainingMs: Math.max(0, s.expiresAt - Date.now()), finished: s.finished }) : json(401, { error: 'Session not found.' }) },
    'POST /api/exam/start'(b) {
      const name = String(b.name || '').trim().slice(0, 80); if (!name) return json(400, { error: 'Name is required.' });
      const s = { id: hex(rnd(12)), candidate: name, expiresAt: Date.now() + EXAM_MS, answers: {}, finished: false, kid: rnd(16), key: rnd(16), qs: [...EXAM].sort(() => Math.random() - .5) };
      sessions.set(s.id, s);
      return json(200, payload(s, `${s.id}.${b64url(rnd(32))}`));
    },
    'POST /api/exam/resume'(b, s) { if (!s) return json(401, { error: 'Session not found.' }); if (s.finished) return json(409, { error: 'This exam has already been submitted.' }); return json(200, payload(s)) },
    'POST /api/license/clearkey'(b, s) {
      if (!active(s)) return json(403, { error: 'Exam not active.' });
      const want = new Set((b.kids || []).map(k => hex(fromB64url(k))));
      return json(200, { type: 'temporary', keys: want.has(hex(s.kid)) ? [{ kty: 'oct', kid: b64url(s.kid), k: b64url(s.key) }] : [] });
    },
    'POST /api/answer'(b, s) { if (!active(s)) return json(403, { error: 'Exam not active.' }); return save(s, b.questionId, b.choice, b.seq) ? json(200, { ok: true }) : json(400, { error: 'Bad answer.' }) },
    'POST /api/exam/finish'(b, s) {
      if (!s) return json(401, { error: 'Session not found.' });
      if (!s.finished && b.answers) for (const [k, v] of Object.entries(b.answers)) save(s, k, v.choice, v.seq);
      s.finished = true;
      return json(200, { submitted: true, answered: Object.keys(s.answers).length, total: s.qs.length, score: s.qs.filter(q => s.answers[q.id]?.choice === q.answer).length });
    }
  };
  // Sessions only live in this page, so a reload cannot resume: forget any stored token.
  try { localStorage.removeItem('secure-exam-token'); localStorage.removeItem('secure-exam-unsaved') } catch { }
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const req = input instanceof Request ? input : null;
    const url = req ? req.url : String(input);
    let path = '';
    try { const u = new URL(url, location.href); if (u.origin === location.origin || url.startsWith('/api/')) path = u.pathname } catch { }
    const method = (init.method || req?.method || 'GET').toUpperCase();
    const route = routes[`${method} ${path}`];
    if (!route) return realFetch(input, init);
    let body = {};
    const raw = init.body ?? (req ? await req.clone().arrayBuffer() : null);
    if (raw) { const t = typeof raw === 'string' ? raw : new TextDecoder().decode(raw); try { body = JSON.parse(t) || {} } catch { } }
    const headers = new Headers(init.headers || req?.headers || {});
    return route(body, S(headers.get('Authorization')));
  };
})();
