#!/usr/bin/env node
/**
 * Smoke test: spins up a mock OpenAI-compatible upstream + the real proxy,
 * then exercises health, auth, count_tokens, non-streaming (tools/images/
 * tool_result history) and streaming (thinking/text/tool_calls) translation.
 */
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const proxyDir = join(here, '..');
let lastUpstreamBody = null;
let passed = 0;
const ok = (name) => { passed++; console.log(`  PASS ${name}`); };

// ---------------------------------------------------------- mock upstream
const mock = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
  lastUpstreamBody = body;

  if (req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
  }
  if (req.url !== '/v1/chat/completions') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: 'not found' } }));
  }
  assert.equal(req.headers.authorization, 'Bearer upstream-secret');

  if (body.stream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    const base = { id: 'chatcmpl-mock', object: 'chat.completion.chunk', model: body.model, choices: [] };
    send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'thinking...' }, finish_reason: null }] });
    send({ ...base, choices: [{ index: 0, delta: { content: 'Hello ' }, finish_reason: null }] });
    send({ ...base, choices: [{ index: 0, delta: { content: 'world' }, finish_reason: null }] });
    send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_abc', type: 'function', function: { name: 'get_weather', arguments: '{"city":' } }] }, finish_reason: null }] });
    send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] }, finish_reason: null }] });
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    send({ ...base, choices: [], usage: { prompt_tokens: 42, completion_tokens: 17 } });
    res.write('data: [DONE]\n\n');
    return res.end();
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    id: 'chatcmpl-mock',
    model: body.model,
    choices: [{
      index: 0,
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        content: 'Let me check.',
        tool_calls: [{ id: 'call_xyz', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }],
      },
    }],
    usage: { prompt_tokens: 30, completion_tokens: 12 },
  }));
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

// --------------------------------------------------------------- the proxy
const proxyPort = 18787;
const proxy = spawn(process.execPath, ['server.mjs'], {
  cwd: proxyDir,
  env: {
    ...process.env,
    PORT: String(proxyPort), HOST: '127.0.0.1',
    UPSTREAM_BASE_URL: `http://127.0.0.1:${mockPort}/v1/chat/completions`,
    UPSTREAM_API_KEY: 'upstream-secret',
    DEFAULT_MODEL: 'mock-model',
    PROXY_API_KEY: 'proxy-secret',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let proxyLog = '';
proxy.stdout.on('data', (d) => { proxyLog += d; });
proxy.stderr.on('data', (d) => { proxyLog += d; });

const base = `http://127.0.0.1:${proxyPort}`;
const auth = { 'Content-Type': 'application/json', 'x-api-key': 'proxy-secret', 'anthropic-version': '2023-06-01' };

async function waitForHealth() {
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${base}/health`)).ok) return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`proxy did not start:\n${proxyLog}`);
}

try {
  await waitForHealth();
  ok('health endpoint');

  const logLines = readFileSync(join(proxyDir, 'proxy.log'), 'utf8').trim().split('\n');
  assert.equal(logLines.length, 1, `proxy.log must have exactly one line: ${JSON.stringify(logLines)}`);
  assert.ok(logLines[0].includes('proxy active:'), logLines[0]);
  assert.ok(logLines[0].includes(`http://127.0.0.1:${proxyPort} -> http://127.0.0.1:${mockPort}/v1`), logLines[0]);
  assert.ok(logLines[0].includes('model=mock-model'), logLines[0]);
  ok('single startup log file proxy.log (listen URL -> upstream URL, model)');

  const models = await (await fetch(`${base}/v1/models`, { headers: auth })).json();
  assert.ok(models.data.some((m) => m.id === 'mock-model'), JSON.stringify(models));
  ok('GET /v1/models lists configured model');

  const unauth = await fetch(`${base}/v1/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(unauth.status, 401);
  ok('rejects requests without proxy key (401)');

  const count = await (await fetch(`${base}/v1/messages/count_tokens`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ model: 'claude-sonnet-4-5', system: 'be brief', messages: [{ role: 'user', content: 'hello world, this is a test' }] }),
  })).json();
  assert.ok(count.input_tokens >= 1, JSON.stringify(count));
  ok('POST /v1/messages/count_tokens');

  // ---- non-streaming, with tool_use/tool_result history + image + tools
  const history = [
    { role: 'user', content: [
      { type: 'text', text: 'What is in this image?' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
    ]},
    { role: 'assistant', content: [
      { type: 'text', text: 'Checking the weather tool.' },
      { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Paris' } },
    ]},
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_1', content: 'sunny, 22C' },
    ]},
  ];
  const tools = [{ name: 'get_weather', description: 'Get weather', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }];
  const res = await fetch(`${base}/v1/messages?beta=true`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({
      model: 'claude-sonnet-4-5', max_tokens: 512, system: [{ type: 'text', text: 'You are helpful.' }],
      messages: history, tools, tool_choice: { type: 'tool', name: 'get_weather' },
    }),
  });
  assert.equal(res.status, 200);
  const msg = await res.json();

  // What the upstream actually received:
  assert.equal(lastUpstreamBody.model, 'mock-model');
  assert.deepEqual(lastUpstreamBody.messages[0], { role: 'system', content: 'You are helpful.' });
  const firstUser = lastUpstreamBody.messages[1];
  assert.equal(firstUser.role, 'user');
  assert.ok(Array.isArray(firstUser.content), 'image+text must stay in ONE user message');
  assert.equal(firstUser.content[0].text, 'What is in this image?');
  assert.equal(firstUser.content[1].image_url.url, 'data:image/png;base64,aGVsbG8=');
  const assistant = lastUpstreamBody.messages[2];
  assert.equal(assistant.tool_calls[0].function.name, 'get_weather');
  assert.equal(assistant.tool_calls[0].function.arguments, '{"city":"Paris"}');
  const toolMsg = lastUpstreamBody.messages[3];
  assert.deepEqual(toolMsg, { role: 'tool', tool_call_id: 'toolu_1', content: 'sunny, 22C' });
  assert.equal(lastUpstreamBody.tools[0].function.parameters.properties.city.type, 'string');
  assert.deepEqual(lastUpstreamBody.tool_choice, { type: 'function', function: { name: 'get_weather' } });
  ok('Anthropic -> OpenAI request translation (system/image/tool_use/tool_result/tools)');

  // What Claude Code receives back:
  assert.equal(msg.type, 'message');
  assert.equal(msg.stop_reason, 'tool_use');
  assert.equal(msg.content[0].text, 'Let me check.');
  assert.deepEqual(msg.content[1], { type: 'tool_use', id: 'call_xyz', name: 'get_weather', input: { city: 'Paris' } });
  assert.equal(msg.usage.input_tokens, 30);
  assert.equal(msg.usage.output_tokens, 12);
  ok('non-streaming OpenAI -> Anthropic response translation');

  // ---- streaming
  const streamRes = await fetch(`${base}/v1/messages`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 256, stream: true, messages: [{ role: 'user', content: 'weather?' }], tools }),
  });
  assert.equal(streamRes.status, 200);
  assert.ok((streamRes.headers.get('content-type') || '').includes('text/event-stream'));
  const sse = await streamRes.text();
  const events = [...sse.matchAll(/^event: (\S+)\ndata: (.+)$/gm)].map((m) => ({ event: m[1], data: JSON.parse(m[2]) }));
  const types = events.map((e) => e.event);
  assert.equal(types[0], 'message_start');
  assert.equal(types.at(-1), 'message_stop');
  for (const required of ['content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta']) {
    assert.ok(types.includes(required), `missing ${required} in: ${types.join(',')}`);
  }
  assert.ok(!sse.includes('[DONE]'), 'OpenAI [DONE] sentinel must not leak');
  const blockTypes = events.filter((e) => e.event === 'content_block_start').map((e) => e.data.content_block.type);
  assert.deepEqual(blockTypes, ['thinking', 'text', 'tool_use']);
  const textDeltas = events.filter((e) => e.data.delta?.type === 'text_delta').map((e) => e.data.delta.text).join('');
  assert.equal(textDeltas, 'Hello world');
  const jsonDeltas = events.filter((e) => e.data.delta?.type === 'input_json_delta').map((e) => e.data.delta.partial_json).join('');
  assert.equal(jsonDeltas, '{"city":"Paris"}');
  const messageDelta = events.find((e) => e.event === 'message_delta');
  assert.equal(messageDelta.data.delta.stop_reason, 'tool_use');
  assert.equal(messageDelta.data.usage.output_tokens, 17);
  const toolStart = events.find((e) => e.event === 'content_block_start' && e.data.content_block.type === 'tool_use');
  assert.equal(toolStart.data.content_block.name, 'get_weather');
  assert.equal(toolStart.data.content_block.id, 'call_abc');
  ok('streaming OpenAI SSE -> Anthropic SSE (thinking/text/tool_use/usage)');
} finally {
  proxy.kill();
  mock.close();
}

console.log(`\nAll ${passed} smoke checks passed.`);
