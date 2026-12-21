// Server API tests (no browser): access control, score privacy, validation, answers, resume.
import { writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { startServer, check, failures, ROOT } from './helpers.js';

const EXAM = JSON.parse(readFileSync(path.join(ROOT, 'data/exam.json'), 'utf8'));
const answerOf = id => EXAM.questions.find(q => q.id === id).answer;

// ---- default server: no scores returned ----
{
  const srv = await startServer();
  const { call } = srv;
  try {
    const cfg = await call('/api/config', { method: 'GET' });
    check(cfg.status === 200 && cfg.json.codeRequired === false, 'config says no access code needed by default');

    const s = await call('/api/exam/start', { body: { name: 'Asha' } });
    check(s.status === 200 && /^[0-9a-f]{24}\.[\w-]{43}$/.test(s.json.token), 'start returns a session token');
    check(s.json.questions.every(q => !('answer' in q)), 'correct answers are not sent to the browser');
    check(typeof s.json.remainingMs === 'number' && !('expiresAt' in s.json), 'start sends time remaining, not a clock time');
    const t = s.json.token;

    // licence gate
    const kidB64 = Buffer.from(s.json.kid, 'hex').toString('base64url');
    const lic = await call('/api/license/clearkey', { token: t, body: { kids: [kidB64] } });
    check(lic.status === 200 && lic.json.keys.length === 1, 'licence issued for the exam key while active');
    check((await call('/api/license/clearkey', { token: t.slice(0, -1) + (t.endsWith('A') ? 'B' : 'A'), body: { kids: [kidB64] } })).status === 403, 'licence refused with a wrong token');
    check((await call('/api/license/clearkey', { token: t, body: { kids: 'abc' } })).status === 400, 'malformed licence request gets 400, not 500');

    // validation
    check((await call('/api/exam/start', { raw: 'null' })).status === 400, 'JSON null body gets 400');
    check((await call('/api/exam/start', { raw: '[1]' })).status === 400, 'JSON array body gets 400');
    check((await call('/api/exam/start', { raw: '{' })).status === 400, 'broken JSON gets 400');
    check((await call('/api/exam/start', { raw: JSON.stringify({ name: 'x'.repeat(200_000) }) })).status === 413, 'oversized body gets 413');
    check((await call('/api/exam/start', { body: { name: 42 } })).status === 400, 'non-string name gets 400');

    // answers: latest sequence number wins, even if requests arrive out of order
    const q0 = s.json.questions[0].id;
    await call('/api/answer', { token: t, body: { questionId: q0, choice: 2, seq: 200 } });
    await call('/api/answer', { token: t, body: { questionId: q0, choice: 1, seq: 100 } }); // older, arrives late
    const res = await call('/api/exam/resume', { token: t });
    check(res.status === 200 && res.json.answers[q0] === 2, 'an older answer arriving late does not overwrite a newer one');
    check((await call('/api/answer', { token: t, body: { questionId: 'nope', choice: 0 } })).status === 400, 'answer to a question not in the exam is refused');
    check((await call('/api/answer', { token: t, body: { questionId: q0, choice: 9 } })).status === 400, 'out-of-range choice is refused');

    // finish carries answers that were never saved, and returns no score by default
    const q1 = s.json.questions[1].id;
    const fin = await call('/api/exam/finish', { token: t, body: { answers: { [q1]: { choice: answerOf(q1), seq: 1 } } } });
    check(fin.status === 200 && fin.json.answered === 2 && !('score' in fin.json), 'finish saves answers sent with it and does not reveal the score');
    const again = await call('/api/exam/finish', { token: t, body: {} });
    check(again.status === 200 && again.json.answered === 2, 'finishing twice is harmless');
    check((await call('/api/license/clearkey', { token: t, body: { kids: [kidB64] } })).status === 403, 'licence refused after finish');
    check((await call('/api/answer', { token: t, body: { questionId: q0, choice: 0 } })).status === 403, 'answers refused after finish');
    check((await call('/api/exam/resume', { token: t })).status === 409, 'resume refused after finish');
    const results = readFileSync(path.join(srv.dir, 'results.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    check(results.length === 1 && results[0].candidate === 'Asha' && typeof results[0].score === 'number', 'result (with score) is recorded on the server');

    // static files: no path traversal
    const trav = await fetch(srv.base + '/..%2fserver.js');
    check(trav.status === 403 || trav.status === 404, 'path traversal is blocked');
  } finally { srv.stop() }
}

// ---- SHOW_SCORE=true and the start rate limit ----
{
  const srv = await startServer({ SHOW_SCORE: 'true', STARTS_PER_MIN: '3' });
  try {
    const s = await srv.call('/api/exam/start', { body: { name: 'B' } });
    const answers = Object.fromEntries(s.json.questions.map(q => [q.id, { choice: answerOf(q.id), seq: 1 }]));
    const fin = await srv.call('/api/exam/finish', { token: s.json.token, body: { answers } });
    check(fin.json.score === s.json.questions.length, 'with SHOW_SCORE=true the score is returned');
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await srv.call('/api/exam/start', { body: { name: 'B' } })).status);
    check(codes.at(-1) === 429, `starts are rate-limited per address (${codes.join(', ')})`);
  } finally { srv.stop() }
}

// ---- access codes: one exam per code ----
{
  const file = path.join(ROOT, 'test', '.candidates.test.json');
  writeFileSync(file, JSON.stringify([{ code: 'ABC123', name: 'Ravi' }]));
  const srv = await startServer({ CANDIDATES_FILE: file });
  try {
    check((await srv.call('/api/config', { method: 'GET' })).json.codeRequired === true, 'config asks for a code when a candidate list exists');
    check((await srv.call('/api/exam/start', { body: { code: 'WRONG' } })).status === 403, 'wrong code is refused');
    const ok = await srv.call('/api/exam/start', { body: { code: 'ABC123', name: 'Someone else' } });
    check(ok.status === 200 && ok.json.candidate === 'Ravi', 'valid code starts the exam under the listed name');
    check((await srv.call('/api/exam/start', { body: { code: 'ABC123' } })).status === 409, 'a code cannot start a second exam');
  } finally { srv.stop() }
}

process.exitCode = failures() ? 1 : 0;
