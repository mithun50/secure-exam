// Shared test helpers: start a server on a free port, small assertions.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';

export const ROOT = new URL('..', import.meta.url).pathname;
let failed = 0;
export const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) failed++ };
export const failures = () => failed;

const freePort = () => new Promise(r => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)) }) });

export async function startServer(env = {}) {
  const port = await freePort();
  const dir = mkdtempSync(path.join(tmpdir(), 'exam-test-'));
  const proc = spawn('node', ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: port, RESULTS_FILE: path.join(dir, 'results.jsonl'), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', d => log += d); proc.stderr.on('data', d => log += d);
  for (let i = 0; i < 50 && !log.includes('Secure exam on'); i++) await new Promise(r => setTimeout(r, 100));
  if (!log.includes('Secure exam on')) throw new Error('Server did not start:\n' + log);
  const base = `http://localhost:${port}`;
  const call = async (p, { body, token, method = 'POST', raw } = {}) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: method === 'GET' ? undefined : (raw ?? JSON.stringify(body ?? {})) });
    let j = null; try { j = await r.json() } catch { }
    return { status: r.status, json: j };
  };
  return { base, port, dir, call, log: () => log, stop: () => proc.kill() };
}
