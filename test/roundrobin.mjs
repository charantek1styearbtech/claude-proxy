#!/usr/bin/env node
/**
 * Round-robin key pool test: spins up a mock upstream that records which
 * Authorization key each attempt used, plus the real proxy configured with
 * UPSTREAM_API_KEYS=key-a,key-b. Verifies pure even distribution (no caps,
 * no cooldowns) and transparent retry on the next key after a 429.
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

let attempts = [];
let failNextA = false;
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
  if (auth === 'Bearer key-a' && failNextA) {
    failNextA = false;
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
    return res.end(JSON.stringify({ error: { message: 'rate limited' } }));
  }
  if (auth !== 'Bearer key-a' && auth !== 'Bearer key-b') {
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
      // Deliberately messy formatting: quotes + comma+space separators.
      UPSTREAM_API_KEYS: '"key-a", key-b',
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
  proxy1 = startProxy(18788, {});
  await waitForHealth(18788, proxy1.log);

  const health = await (await fetch('http://127.0.0.1:18788/health')).json();
  assert.equal(health.upstream_key_count, 2, JSON.stringify(health));
  ok('health reports upstream_key_count=2');

  attempts = [];
  for (let i = 0; i < 4; i++) assert.equal((await ask(18788)).status, 200);
  assert.deepEqual(attempts, ['Bearer key-a', 'Bearer key-b', 'Bearer key-a', 'Bearer key-b']);
  ok('round-robin rotates evenly across keys');

  failNextA = true;
  attempts = [];
  const retried = await ask(18788);
  assert.equal(retried.status, 200);
  assert.deepEqual(attempts, ['Bearer key-a', 'Bearer key-b']);
  ok('429 on key-a transparently retries key-b (client sees 200)');

  // No cooldown: rotation simply continues; key-a is next in line again.
  attempts = [];
  assert.equal((await ask(18788)).status, 200);
  assert.deepEqual(attempts, ['Bearer key-a']);
  ok('no cooldown/cap: rotation continues to key-a on the next request');

  const health2 = await (await fetch('http://127.0.0.1:18788/health')).json();
  assert.deepEqual(health2.keys, [
    { index: 0, requests: 4, key_suffix: 'ey-a' },
    { index: 1, requests: 3, key_suffix: 'ey-b' },
  ]);
  ok('health reports per-key distributed request counts (messy env list still parsed to 2 keys)');

  proxy1.child.kill();
  proxy1 = null;

  // Legacy cap env must be ignored: distribution continues past any former cap.
  proxy2 = startProxy(18789, { KEY_REQUESTS_PER_MINUTE: '2' });
  await waitForHealth(18789, proxy2.log);

  attempts = [];
  for (let i = 0; i < 6; i++) assert.equal((await ask(18789)).status, 200);
  assert.deepEqual(attempts, [
    'Bearer key-a', 'Bearer key-b', 'Bearer key-a',
    'Bearer key-b', 'Bearer key-a', 'Bearer key-b',
  ]);
  ok('no limits: 6 requests distribute evenly regardless of KEY_REQUESTS_PER_MINUTE');
} finally {
  if (proxy1) proxy1.child.kill();
  if (proxy2) proxy2.child.kill();
  mock.close();
}

console.log(`\nAll ${passed} round-robin checks passed.`);
