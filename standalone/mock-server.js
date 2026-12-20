// mock-server.js — STANDALONE DEMO ONLY.
// Stands in for server.js inside the browser so the exam runs on a static host.
// It answers the same /api/ calls (start, ClearKey licence, answer, finish).
// Here the answers and keys live in the page, so this is for trying the flow, not for real exams.
(() => {
  const EXAM = [
    { id: 'q1', text: "Which gas makes up most of Earth's atmosphere?", options: ['Oxygen', 'Nitrogen', 'Carbon dioxide', 'Argon'], answer: 1 },
    { id: 'q2', text: 'What is the time complexity of binary search on a sorted array of n items?', options: ['O(n)', 'O(n log n)', 'O(log n)', 'O(1)'], answer: 2 },
    { id: 'q3', text: 'Which planet has the shortest year?', options: ['Mercury', 'Venus', 'Mars', 'Neptune'], answer: 0 },
    { id: 'q4', text: 'In HTTP, which status code means the requested resource was not found?', options: ['301', '403', '500', '404'], answer: 3 },
    { id: 'q5', text: 'Which data structure works on a first-in, first-out basis?', options: ['Stack', 'Queue', 'Tree', 'Hash map'], answer: 1 }
  ];
  const hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');
  const rnd = n => crypto.getRandomValues(new Uint8Array(n));
  const b64url = b => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const fromB64url = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
  let S = null;
  const json = (code, o) => new Response(JSON.stringify(o), { status: code, headers: { 'Content-Type': 'application/json' } });
  const active = () => S && !S.finished && Date.now() < S.expiresAt;
  const routes = {
    '/api/exam/start'(b) {
      const qs = EXAM.map(q => ({ ...q, kid: rnd(16), key: rnd(16) })).sort(() => Math.random() - .5);
      S = { id: hex(rnd(12)), token: b64url(rnd(32)), candidate: String(b.name || '').slice(0, 80), expiresAt: Date.now() + 30 * 60000, answers: {}, finished: false, qs };
      return json(200, {
        sessionId: S.id, token: S.token, candidate: S.candidate, expiresAt: S.expiresAt,
        questions: qs.map(q => ({ id: q.id, text: q.text, options: q.options, kid: hex(q.kid), key: hex(q.key) })),
        drm: { mode: 'clearkey', scheme: 'cenc', order: ['clearkey'], systems: { clearkey: { url: '/api/license/clearkey', headers: { Authorization: 'Bearer ' + S.token } } } }
      });
    },
    '/api/license/clearkey'(b) {
      if (!active()) return json(403, { error: 'Exam not active.' });
      const want = new Set((b.kids || []).map(k => hex(fromB64url(k))));
      return json(200, { type: 'temporary', keys: S.qs.filter(q => want.has(hex(q.kid))).map(q => ({ kty: 'oct', kid: b64url(q.kid), k: b64url(q.key) })) });
    },
    '/api/answer'(b) { if (!active()) return json(403, { error: 'Exam not active.' }); S.answers[b.questionId] = b.choice; return json(200, { ok: true }) },
    '/api/exam/finish'() { S.finished = true; return json(200, { score: S.qs.filter(q => S.answers[q.id] === q.answer).length, total: S.qs.length }) }
  };
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const path = url.startsWith('/api/') ? url : (() => { try { const u = new URL(url); return u.origin === location.origin ? u.pathname : '' } catch { return '' } })();
    if (!routes[path]) return realFetch(input, init);
    let body = {};
    if (init.body) { const t = typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body); try { body = JSON.parse(t) } catch { } }
    return routes[path](body);
  };
})();
