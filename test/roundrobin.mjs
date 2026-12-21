#!/usr/bin/env node
/**
 * Key pool test: spins up a mock upstream that records which Authorization
 * key each attempt used, plus the real proxy. Verifies:
 *  - numbered env keys (UPSTREAM_API_KEY1..3) are pooled (messy formatting tolerated)
 *  - even round-robin rotation across the pool
 *  - aggregate pacing: 3 keys x 40/min = 120/min, one attempt every 500ms
 *  - transparent retry on the next key after a 429
 *  - UPSTREAM_API_KEYS list form still works; pacing can be disabled via env
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const proxyDir = join(here, '..');
let passed = 0;
const ok = (name) => { passed++; console.log(`  PASS ${name}`); };

const VALID = new Set(['Bearer key-a', 'Bearer key-b', 'Bearer key-c']);
let attempts = [];
let failNextAttempt = false;
const mock = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  JSON.parse(Buffer.concat(chunks).toString() || '{}');
  if (req.url !== '/v1/chat/completions') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: 'not found' } }));
  }
  const auth = req.headers.authorization || '';
  attempts.push(auth);
  if (failNextAttempt) {
    failNextAttempt = false;
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
    return res.end(JSON.stringify({ error: { message: 'rate limited' } }));
  }
  if (!VALID.has(auth)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: 'invalid key' } }));
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    id: 'chatcmpl-mock', model: 'mock-model',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  }));
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

function startProxy(port, extraEnv) {
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: proxyDir,
    env: {
      ...process.env,
      PORT: String(port), HOST: '127.0.0.1', LOG_FILE: 'none',
      UPSTREAM_BASE_URL: `http://127.0.0.1:${mockPort}/v1`,
      DEFAULT_MODEL: 'mock-model',
      PROXY_API_KEY: 'proxy-secret',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  return { child, log: () => log };
}

async function waitForHealth(port, getLog) {
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`proxy on ${port} did not start:\n${getLog()}`);
}

const auth = { 'Content-Type': 'application/json', 'x-api-key': 'proxy-secret', 'anthropic-version': '2023-06-01' };
async function ask(port) {
  return fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
  });
}

let proxy1 = null;
let proxy2 = null;
try {
  // ---- phase 1: numbered keys (one value deliberately quoted), paced ----
  proxy1 = startProxy(18788, {
    UPSTREAM_API_KEY1: 'key-a',
    UPSTREAM_API_KEY2: '"key-b"',
    UPSTREAM_API_KEY3: 'key-c',
  });
  await waitForHealth(18788, proxy1.log);

  const health = await (await fetch('http://127.0.0.1:18788/health')).json();
  assert.equal(health.upstream_key_count, 3, JSON.stringify(health));
  assert.equal(health.rate_limit_per_key_per_minute, 40);
  assert.equal(health.rate_limit_interval_ms, 500); // 60000 / (3 keys x 40/min) = 2 req/sec
  ok('numbered env keys pooled (3 keys); paced at 120/min = 500ms interval');

  attempts = [];
  const t0 = Date.now();
  for (let i = 0; i < 4; i++) assert.equal((await ask(18788)).status, 200);
  const elapsed = Date.now() - t0;
  assert.deepEqual(attempts, ['Bearer key-a', 'Bearer key-b', 'Bearer key-c', 'Bearer key-a']);
  assert.ok(elapsed >= 1400, `pacing: 4 requests should span >=1400ms, took ${elapsed}ms`);
  ok('round-robin a,b,c,a with pacing (4 requests took >=1.4s)');

  failNextAttempt = true;
  attempts = [];
  const retried = await ask(18788);
  assert.equal(retried.status, 200);
  assert.equal(attempts.length, 2);
  assert.notEqual(attempts[0], attempts[1]);
  ok('429 on first attempt transparently retries next key (client sees 200)');

  const health2 = await (await fetch('http://127.0.0.1:18788/health')).json();
  assert.deepEqual(health2.keys.map((k) => k.key_suffix), ['ey-a', 'ey-b', 'ey-c']);
  ok('health reports per-key suffixes');

  proxy1.child.kill();
  proxy1 = null;

  // ---- phase 2: list form still works; pacing disable override ----
  proxy2 = startProxy(18789, {
    UPSTREAM_API_KEYS: 'key-a,key-b',
    RATE_LIMIT_MIN_INTERVAL_MS: '0',
  });
  await waitForHealth(18789, proxy2.log);

  attempts = [];
  for (let i = 0; i < 6; i++) assert.equal((await ask(18789)).status, 200);
  assert.deepEqual(attempts, [
    'Bearer key-a', 'Bearer key-b', 'Bearer key-a',
    'Bearer key-b', 'Bearer key-a', 'Bearer key-b',
  ]);
  ok('list-form keys rotate evenly; pacing override 0 disables spacing');
} finally {
  if (proxy1) proxy1.child.kill();
  if (proxy2) proxy2.child.kill();
  mock.close();
}

console.log(`\nAll ${passed} round-robin checks passed.`);
