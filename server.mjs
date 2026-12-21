#!/usr/bin/env node
/**
 * claude-proxy — Anthropic Messages API -> OpenAI-compatible Chat Completions.
 *
 * Zero dependencies. Requires Node.js >= 18 (global fetch).
 * Claude Code talks to this server via ANTHROPIC_BASE_URL; this server
 * forwards to any OpenAI-compatible upstream (OpenAI, DeepSeek, Groq,
 * OpenRouter, Mistral, Ollama, a gateway, ...).
 */
import http from 'node:http';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

// ---------------------------------------------------------------- env loading
const here = dirname(fileURLToPath(import.meta.url));

function loadDotEnv(path) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let [, key, val] = m;
    if (val.startsWith('#')) continue;
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    } else {
      const hash = val.indexOf(' #');
      if (hash >= 0) val = val.slice(0, hash).trim();
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
loadDotEnv(join(here, '.env'));

const env = process.env;
function parseJsonEnv(name, fallback) {
  const raw = env[name];
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}
function intEnv(name, fallback) {
  const n = parseInt(env[name] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
const truthy = (v) => ['1', 'true', 'yes'].includes(String(v ?? '').toLowerCase());

function parseKeyList(raw) {
  // Accept comma-, whitespace-, semicolon- or newline-separated lists, with
  // optional surrounding quotes/brackets (common paste mistakes in dashboards).
  const out = [];
  for (const part of String(raw || '').split(/[\s,;[\]]+/)) {
    const k = part.trim().replace(/^["']+|["']+$/g, '');
    if (k && !out.includes(k)) out.push(k);
  }
  return out;
}
const singleUpstreamKey = env.UPSTREAM_API_KEY || env.OPENAI_API_KEY || '';
const numberedUpstreamKeys = [];
for (let i = 1; ; i += 1) {
  const vals = parseKeyList(env[`UPSTREAM_API_KEY${i}`]);
  if (!vals.length) break;
  numberedUpstreamKeys.push(...vals);
}
// Precedence: numbered UPSTREAM_API_KEY1..N, then the UPSTREAM_API_KEYS
// list, then the single UPSTREAM_API_KEY. De-duplicated, order preserved.
const upstreamKeys = [...new Set([
  ...numberedUpstreamKeys,
  ...parseKeyList(env.UPSTREAM_API_KEYS),
])];
if (!upstreamKeys.length && singleUpstreamKey) upstreamKeys.push(singleUpstreamKey);
// Per-key budget (default 40/min, NVIDIA free tier). The aggregate pacing
// interval spreads attempts evenly: keys x per-key cap per minute, e.g.
// 3 keys x 40/min = 120/min = one attempt every 500ms (2 req/sec).
const keyRequestsPerMinute = intEnv('KEY_REQUESTS_PER_MINUTE', 40);
const rateLimitIntervalMs = env.RATE_LIMIT_MIN_INTERVAL_MS !== undefined
  ? Math.max(0, parseInt(env.RATE_LIMIT_MIN_INTERVAL_MS, 10) || 0)
  : (upstreamKeys.length ? Math.ceil(60000 / (upstreamKeys.length * keyRequestsPerMinute)) : 0);

const cfg = {
  port: intEnv('PORT', 8787),
  host: env.HOST || '0.0.0.0',
  upstreamBase: normalizeBase(env.UPSTREAM_BASE_URL || env.OPENAI_BASE_URL || ''),
  upstreamKey: singleUpstreamKey,
  // Multiple upstream keys are pooled round-robin so load spreads evenly
  // across keys, paced to the aggregate per-key rate budget (see above).
  // Single key works as before.
  upstreamKeys,
  keyRequestsPerMinute,
  rateLimitIntervalMs,
  proxyKey: env.PROXY_API_KEY || '',
  defaultModel: env.DEFAULT_MODEL || env.MODEL || env.UPSTREAM_MODEL || '',
  sonnetModel: env.SONNET_MODEL || '',
  opusModel: env.OPUS_MODEL || '',
  haikuModel: env.HAIKU_MODEL || '',
  modelMap: parseJsonEnv('MODEL_MAP', {}),
  extraHeaders: parseJsonEnv('UPSTREAM_EXTRA_HEADERS', {}),
  defaultMaxTokens: intEnv('MAX_TOKENS_DEFAULT', 4096),
  maxOutputCap: env.MAX_OUTPUT_TOKENS_CAP ? intEnv('MAX_OUTPUT_TOKENS_CAP', 0) : 0,
  useMaxCompletionTokens: truthy(env.USE_MAX_COMPLETION_TOKENS),
  includeStreamUsage: !truthy(env.DISABLE_STREAM_USAGE),
  stripSamplingParams: truthy(env.STRIP_SAMPLING_PARAMS),
  timeoutMs: intEnv('REQUEST_TIMEOUT_MS', 600_000),
  bodyLimit: intEnv('BODY_LIMIT_BYTES', 64 * 1024 * 1024),
  // The ONLY log output: one file, one startup line. Set LOG_FILE=none to disable.
  logFile: env.LOG_FILE === undefined ? 'proxy.log' : env.LOG_FILE,
};

function normalizeBase(raw) {
  let base = (raw || '').trim().replace(/\/+$/, '');
  if (base.endsWith('/chat/completions')) base = base.slice(0, -'/chat/completions'.length);
  return base.replace(/\/+$/, '');
}

// ------------------------------------------------------------------- helpers
const newId = (prefix) => prefix + randomUUID().replaceAll('-', '').slice(0, 24);
const estimateTokens = (text) => Math.max(0, Math.ceil(String(text ?? '').length / 4));

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function anthropicError(res, status, type, message) {
  sendJson(res, status, { type: 'error', error: { type, message } });
}
function errorTypeForStatus(status) {
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 413) return 'request_too_large';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return status === 529 ? 'overloaded_error' : 'api_error';
  return 'invalid_request_error';
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > limit) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function checkProxyAuth(req) {
  if (!cfg.proxyKey) return true;
  const presented =
    req.headers['x-api-key'] ||
    (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return presented === cfg.proxyKey;
}

// --------------------------------------------------------------- model mapping
function resolveModel(requested) {
  const reqModel = String(requested || '').trim();
  if (reqModel && cfg.modelMap[reqModel]) return cfg.modelMap[reqModel];
  const lower = reqModel.toLowerCase();
  if (lower.includes('sonnet') && cfg.sonnetModel) return cfg.sonnetModel;
  if (lower.includes('opus') && cfg.opusModel) return cfg.opusModel;
  if (lower.includes('haiku') && cfg.haikuModel) return cfg.haikuModel;
  const isClaudeAlias =
    !reqModel || reqModel === 'default' || lower === 'sonnet' || lower === 'haiku' ||
    lower === 'opus' || lower.startsWith('claude-');
  if (isClaudeAlias) return cfg.defaultModel || cfg.sonnetModel || cfg.opusModel || cfg.haikuModel || reqModel;
  return reqModel; // non-Claude model id passed through untouched
}
function configuredModelIds() {
  const ids = [cfg.defaultModel, cfg.sonnetModel, cfg.opusModel, cfg.haikuModel,
    ...Object.values(cfg.modelMap)];
  const unique = [...new Set(ids.filter(Boolean))];
  return unique.length ? unique : [
    'claude-sonnet-4-5', 'claude-haiku-4-5-20251001', 'claude-opus-4-1-20250805',
  ];
}

// ------------------------------------------- Anthropic -> OpenAI conversion
function textOfBlocks(blocks) {
  if (typeof blocks === 'string') return blocks;
  if (!Array.isArray(blocks)) return blocks == null ? '' : JSON.stringify(blocks);
  return blocks.map((b) => {
    if (typeof b === 'string') return b;
    if (b?.type === 'text') return b.text || '';
    if (b?.type === 'image') return '[image]';
    if (b?.type === 'document') return documentText(b);
    return b?.text || b?.content || '';
  }).join('\n');
}
function documentText(block) {
  const src = block.source || {};
  if (src.type === 'text') return String(src.data || '');
  return `[document: ${(block.title || src.media_type || 'file')}]`;
}
function imageToPart(block) {
  const src = block.source || {};
  if (src.type === 'url' && src.url) return { type: 'image_url', image_url: { url: src.url } };
  if (src.data) return { type: 'image_url', image_url: { url: `data:${src.media_type || 'image/jpeg'};base64,${src.data}` } };
  if (src.url) return { type: 'image_url', image_url: { url: src.url } };
  return null;
}
function toolResultContent(block) {
  const content = block.content;
  if (typeof content === 'string') return block.is_error ? `Error: ${content}` : content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const p of content) {
      if (p?.type === 'text') parts.push({ type: 'text', text: p.text || '' });
      else if (p?.type === 'image') { const part = imageToPart(p); if (part) parts.push(part); }
      else if (p?.type === 'document') parts.push({ type: 'text', text: documentText(p) });
      else if (p?.text) parts.push({ type: 'text', text: p.text });
    }
    if (parts.length === 0) return block.is_error ? 'Error' : '';
    if (parts.every((p) => p.type === 'text')) {
      const text = parts.map((p) => p.text).join('\n');
      return block.is_error ? `Error: ${text}` : text;
    }
    return parts;
  }
  if (content != null) return JSON.stringify(content);
  return block.is_error ? 'Error' : '';
}
function partsToContent(parts, { forToolCalls = false } = {}) {
  if (!parts.length) return forToolCalls ? null : '';
  if (parts.every((p) => p.type === 'text')) return parts.map((p) => p.text).join('\n');
  return parts;
}
function convertMessages(anthropicMessages) {
  const out = [];
  for (const msg of anthropicMessages || []) {
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    if (typeof msg.content === 'string') { out.push({ role, content: msg.content }); continue; }
    if (!Array.isArray(msg.content)) { out.push({ role, content: String(msg.content ?? '') }); continue; }

    let parts = [];
    let toolCalls = [];
    const flush = () => {
      if (parts.length || toolCalls.length) {
        const m = { role, content: partsToContent(parts, { forToolCalls: toolCalls.length > 0 }) };
        if (toolCalls.length) m.tool_calls = toolCalls;
        out.push(m);
      }
      parts = []; toolCalls = [];
    };
    for (const block of msg.content) {
      if (!block || typeof block !== 'object') continue;
      switch (block.type) {
        case 'text': parts.push({ type: 'text', text: block.text || '' }); break;
        case 'image': { const p = imageToPart(block); if (p) parts.push(p); break; }
        case 'document': parts.push({ type: 'text', text: documentText(block) }); break;
        case 'tool_use':
          toolCalls.push({
            id: block.id || newId('call_'),
            type: 'function',
            function: {
              name: block.name,
              arguments: typeof block.input === 'string' ? block.input : JSON.stringify(block.input ?? {}),
            },
          });
          break;
        case 'tool_result':
          flush();
          out.push({ role: 'tool', tool_call_id: block.tool_use_id, content: toolResultContent(block) });
          break;
        case 'thinking':
        case 'redacted_thinking':
          break; // OpenAI format has no carrier for Anthropic thinking history; drop it.
        default:
          if (block.text) parts.push({ type: 'text', text: block.text });
          break;
      }
    }
    flush();
  }
  return out;
}
function convertSystem(system) {
  if (!system) return '';
  return typeof system === 'string' ? system : textOfBlocks(system);
}
function convertTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return undefined;
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description || '',
      parameters: t.input_schema && Object.keys(t.input_schema).length ? t.input_schema : { type: 'object', properties: {} },
    },
  }));
}
function convertToolChoice(tc) {
  if (!tc) return undefined;
  if (typeof tc === 'string') return tc;
  switch (tc.type) {
    case 'auto': return 'auto';
    case 'none': return 'none';
    case 'any': return 'required';
    case 'tool': return { type: 'function', function: { name: tc.name } };
    default: return undefined;
  }
}
function mapStopReason(finishReason) {
  switch (finishReason) {
    case 'tool_calls':
    case 'function_call': return 'tool_use';
    case 'length': return 'max_tokens';
    case 'content_filter': return 'stop_sequence';
    default: return 'end_turn';
  }
}
function estimateInputTokens(openaiMessages, tools) {
  let chars = 0;
  for (const m of openaiMessages) {
    chars += 16;
    chars += typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content ?? '').length;
    if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  }
  if (tools) chars += JSON.stringify(tools).length;
  return Math.max(1, Math.ceil(chars / 4));
}

// ------------------------------------------- OpenAI -> Anthropic conversion
function messageText(message) {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('');
  }
  return '';
}
function convertNonStreamResponse(data, requestedModel, fallbackInputTokens) {
  const choice = data.choices?.[0];
  const message = choice?.message || {};
  const content = [];
  const reasoning = message.reasoning_content || message.reasoning || message.thinking || '';
  if (reasoning) content.push({ type: 'thinking', thinking: String(reasoning) });
  const text = messageText(message);
  if (text) content.push({ type: 'text', text });
  for (const tc of message.tool_calls || []) {
    let input = {};
    const args = tc.function?.arguments ?? '{}';
    try { input = typeof args === 'string' ? JSON.parse(args || '{}') : args; }
    catch { input = { raw: args }; }
    content.push({ type: 'tool_use', id: tc.id || newId('toolu_'), name: tc.function?.name || 'unknown_tool', input });
  }
  if (!content.length) content.push({ type: 'text', text: '' });
  const usage = data.usage || {};
  const anthropicUsage = {
    input_tokens: usage.prompt_tokens ?? fallbackInputTokens,
    output_tokens: usage.completion_tokens ?? Math.max(1, estimateTokens(text + reasoning)),
  };
  const cached = usage.prompt_tokens_details?.cached_tokens;
  if (cached != null) anthropicUsage.cache_read_input_tokens = cached;
  return {
    id: data.id && !String(data.id).startsWith('chatcmpl-') ? data.id : newId('msg_'),
    type: 'message', role: 'assistant', content,
    model: requestedModel || data.model || '',
    stop_reason: mapStopReason(choice?.finish_reason),
    stop_sequence: null,
    usage: anthropicUsage,
  };
}

// ------------------------------------------------------- streaming translator
class AnthropicStream {
  constructor(res, model, inputTokens) {
    this.res = res; this.model = model; this.inputTokens = inputTokens;
    this.nextIndex = 0; this.open = null; // {kind:'text'|'thinking', index}
    this.tools = new Map(); // upstream tc index -> entry
    this.stopReason = 'end_turn';
    this.outputChars = 0; this.actualOutputTokens = null;
    this.emittedAny = false; this.finished = false;
  }
  send(event, data) {
    if (this.finished || this.res.writableEnded) return;
    this.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
  start() {
    this.send('message_start', {
      type: 'message_start',
      message: {
        id: newId('msg_'), type: 'message', role: 'assistant', content: [],
        model: this.model, stop_reason: null, stop_sequence: null,
        usage: { input_tokens: this.inputTokens, output_tokens: 0 },
      },
    });
    this.send('ping', { type: 'ping' });
  }
  closeOpen() {
    if (!this.open) return;
    this.send('content_block_stop', { type: 'content_block_stop', index: this.open.index });
    this.open = null;
  }
  openBlock(kind) {
    this.closeOpen();
    const index = this.nextIndex++;
    const content_block = kind === 'thinking' ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' };
    this.send('content_block_start', { type: 'content_block_start', index, content_block });
    this.open = { kind, index };
    this.emittedAny = true;
    return this.open;
  }
  delta(kind, value) {
    if (!value) return;
    if (!this.open || this.open.kind !== kind) this.openBlock(kind);
    this.outputChars += String(value).length;
    this.send('content_block_delta', {
      type: 'content_block_delta', index: this.open.index,
      delta: kind === 'thinking' ? { type: 'thinking_delta', thinking: value } : { type: 'text_delta', text: value },
    });
  }
  toolDelta(tc) {
    const tcIndex = tc.index ?? 0;
    let entry = this.tools.get(tcIndex);
    if (!entry) {
      entry = { blockIndex: null, id: tc.id || null, name: tc.function?.name || '', buffered: [], closed: false };
      this.tools.set(tcIndex, entry);
    }
    if (tc.id && !entry.id) entry.id = tc.id;
    if (tc.function?.name && !entry.name) entry.name = tc.function.name;
    const args = tc.function?.arguments || '';
    // Anthropic needs tool name at block start; buffer args until the name arrives.
    if (!entry.name) { if (args) entry.buffered.push(args); return; }
    if (entry.blockIndex == null) {
      this.closeOpen();
      for (const other of this.tools.values()) {
        if (other.blockIndex != null && !other.closed) this.closeTool(other);
      }
      entry.blockIndex = this.nextIndex++;
      entry.id = entry.id || newId('toolu_');
      this.send('content_block_start', {
        type: 'content_block_start', index: entry.blockIndex,
        content_block: { type: 'tool_use', id: entry.id, name: entry.name, input: {} },
      });
      this.emittedAny = true;
      for (const b of entry.buffered) this.sendToolArgs(entry, b);
      entry.buffered = [];
    }
    if (args) this.sendToolArgs(entry, args);
  }
  sendToolArgs(entry, args) {
    this.outputChars += args.length;
    this.send('content_block_delta', {
      type: 'content_block_delta', index: entry.blockIndex,
      delta: { type: 'input_json_delta', partial_json: args },
    });
  }
  closeTool(entry) {
    if (entry.blockIndex == null || entry.closed) return;
    entry.closed = true;
    this.send('content_block_stop', { type: 'content_block_stop', index: entry.blockIndex });
  }
  handleChunk(chunk) {
    if (chunk.usage?.completion_tokens != null) this.actualOutputTokens = chunk.usage.completion_tokens;
    const choice = chunk.choices?.[0];
    if (!choice) return;
    const delta = choice.delta || {};
    const reasoning = delta.reasoning_content || delta.reasoning || delta.thinking || '';
    if (reasoning) this.delta('thinking', String(reasoning));
    const text = typeof delta.content === 'string' ? delta.content : messageText({ content: delta.content });
    if (text) this.delta('text', text);
    if (Array.isArray(delta.tool_calls)) for (const tc of delta.tool_calls) this.toolDelta(tc);
    if (choice.finish_reason) this.stopReason = mapStopReason(choice.finish_reason);
  }
  finish() {
    // Tool blocks whose name never arrived: emit them now with a placeholder name.
    for (const entry of this.tools.values()) {
      if (entry.blockIndex == null) {
        entry.name = entry.name || 'unknown_tool';
        this.closeOpen();
        entry.blockIndex = this.nextIndex++;
        entry.id = entry.id || newId('toolu_');
        this.send('content_block_start', {
          type: 'content_block_start', index: entry.blockIndex,
          content_block: { type: 'tool_use', id: entry.id, name: entry.name, input: {} },
        });
        this.emittedAny = true;
        for (const b of entry.buffered) this.sendToolArgs(entry, b);
        entry.buffered = [];
      }
    }
    if (!this.emittedAny) {
      const index = this.nextIndex++;
      this.send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
    }
    this.closeOpen();
    for (const entry of this.tools.values()) this.closeTool(entry);
    this.send('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: this.stopReason, stop_sequence: null },
      usage: { output_tokens: this.actualOutputTokens ?? Math.max(1, Math.ceil(this.outputChars / 4)) },
    });
    this.send('message_stop', { type: 'message_stop' });
    this.finished = true;
  }
  fail(message) {
    this.send('error', { type: 'error', error: { type: 'api_error', message } });
    this.finished = true;
  }
}

// ------------------------------------------------------------- key pool (round-robin)
// Requests rotate evenly across upstream keys. If an attempt fails with a
// retryable error, the next key in rotation is tried transparently.
const RETRYABLE_UPSTREAM_STATUS = new Set([401, 403, 429, 500, 502, 503, 504, 529]);
const keyPool = cfg.upstreamKeys.map((key) => ({ key, requests: 0 }));
let rrIndex = 0;

function pickUpstreamKey(tried) {
  for (let i = 0; i < keyPool.length; i++) {
    const pos = (rrIndex + i) % keyPool.length;
    const state = keyPool[pos];
    if (tried.has(state.key)) continue;
    state.requests += 1;
    rrIndex = (pos + 1) % keyPool.length;
    return state;
  }
  return null;
}
// Leaky-bucket pacer: reserves the next dispatch slot and sleeps until it.
// Concurrent handlers reserve slots synchronously in call order (FIFO).
let nextPacingSlotAt = 0;
async function acquirePacingSlot() {
  if (!cfg.rateLimitIntervalMs || cfg.rateLimitIntervalMs <= 0) return;
  const now = Date.now();
  const slot = Math.max(now, nextPacingSlotAt);
  nextPacingSlotAt = slot + cfg.rateLimitIntervalMs;
  const wait = slot - now;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

function keyPoolStatus() {
  // key_suffix (last 4 chars) lets the owner verify which keys the server
  // actually loaded from env without exposing any secret material.
  return keyPool.map((state, index) => ({
    index,
    requests: state.requests,
    key_suffix: state.key.slice(-4),
  }));
}

// ------------------------------------------------------------------- upstream
function upstreamUrl(suffix) { return `${cfg.upstreamBase}/${suffix}`; }
function upstreamHeaders(key = cfg.upstreamKeys[0] || '') {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${key}`,
    ...(typeof cfg.extraHeaders === 'object' && cfg.extraHeaders ? cfg.extraHeaders : {}),
  };
}
async function upstreamErrorMessage(resp) {
  try {
    const data = await resp.json();
    return data?.error?.message || data?.message || data?.detail || JSON.stringify(data).slice(0, 500);
  } catch { return `Upstream returned HTTP ${resp.status}`; }
}
function buildOpenAIRequest(payload, resolvedModel, openaiMessages, openaiTools) {
  let maxTokens = payload.max_tokens ?? cfg.defaultMaxTokens;
  if (cfg.maxOutputCap > 0) maxTokens = Math.min(maxTokens, cfg.maxOutputCap);
  const body = {
    model: resolvedModel,
    messages: openaiMessages,
    stream: Boolean(payload.stream),
  };
  body[cfg.useMaxCompletionTokens ? 'max_completion_tokens' : 'max_tokens'] = maxTokens;
  if (openaiTools) body.tools = openaiTools;
  const toolChoice = convertToolChoice(payload.tool_choice);
  if (toolChoice !== undefined) body.tool_choice = toolChoice;
  if (!cfg.stripSamplingParams) {
    if (typeof payload.temperature === 'number') body.temperature = payload.temperature;
    if (typeof payload.top_p === 'number') body.top_p = payload.top_p;
  }
  if (payload.stop_sequences?.length) body.stop = payload.stop_sequences.length === 1 ? payload.stop_sequences[0] : payload.stop_sequences;
  if (payload.stream && cfg.includeStreamUsage) body.stream_options = { include_usage: true };
  return body;
}

// -------------------------------------------------------------------- routes
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Api-Key, Anthropic-Version, Anthropic-Beta',
};

async function handleMessages(req, res) {
  const started = Date.now();
  let raw;
  try { raw = await readBody(req, cfg.bodyLimit); }
  catch (e) { anthropicError(res, e.status || 413, errorTypeForStatus(e.status || 413), e.message); return; }

  let payload;
  try { payload = JSON.parse(raw || '{}'); }
  catch { anthropicError(res, 400, 'invalid_request_error', 'Request body is not valid JSON'); return; }
  if (!Array.isArray(payload.messages)) {
    anthropicError(res, 400, 'invalid_request_error', '`messages` must be an array');
    return;
  }

  const resolvedModel = resolveModel(payload.model);
  if (!resolvedModel) {
    anthropicError(res, 400, 'invalid_request_error',
      'No model configured: set DEFAULT_MODEL (or SONNET_MODEL/HAIKU_MODEL/OPUS_MODEL) in .env');
    return;
  }
  const requestedModel = payload.model || resolvedModel;

  const openaiMessages = [];
  const systemText = convertSystem(payload.system);
  if (systemText.trim()) openaiMessages.push({ role: 'system', content: systemText });
  openaiMessages.push(...convertMessages(payload.messages));
  const openaiTools = convertTools(payload.tools);
  const inputTokens = estimateInputTokens(openaiMessages, openaiTools);
  const upstreamBody = buildOpenAIRequest(payload, resolvedModel, openaiMessages, openaiTools);
  const isStream = Boolean(payload.stream);

  const controller = new AbortController();
  let clientGone = false;
  res.on('close', () => { if (!res.writableEnded) { clientGone = true; controller.abort(); } });
  const timer = isStream ? null : setTimeout(() => controller.abort(), cfg.timeoutMs);

  // Round-robin across upstream keys. Retryable failures (429/401/403/5xx,
  // network errors) retry on the next eligible key — nothing has been sent
  // to the client yet at this point, for both streaming and non-streaming.
  let upstream = null;
  let lastFailure = null; // { status, message }
  const triedKeys = new Set();
  const maxAttempts = Math.max(1, keyPool.length);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const picked = pickUpstreamKey(triedKeys);
    if (!picked) break;
    triedKeys.add(picked.key);
    await acquirePacingSlot();
    if (clientGone) { if (timer) clearTimeout(timer); return; }
    let resp;
    try {
      resp = await fetch(upstreamUrl('chat/completions'), {
        method: 'POST', headers: upstreamHeaders(picked.key),
        body: JSON.stringify(upstreamBody), signal: controller.signal,
      });
    } catch (e) {
      if (clientGone) { if (timer) clearTimeout(timer); return; }
      lastFailure = {
        status: e.name === 'AbortError' ? 504 : 502,
        message: e.name === 'AbortError' ? 'Upstream request timed out' : `Cannot reach upstream: ${e.message}`,
      };
      if (e.name === 'AbortError') break;
      continue;
    }
    if (resp.ok) {
      upstream = resp;
      break;
    }
    const message = await upstreamErrorMessage(resp);
    lastFailure = { status: resp.status, message };
    if (!RETRYABLE_UPSTREAM_STATUS.has(resp.status)) break;
  }
  if (timer) clearTimeout(timer);
  if (clientGone) return;

  if (!upstream) {
    const failure = lastFailure || { status: 502, message: 'No upstream API key available' };
    anthropicError(res, failure.status, errorTypeForStatus(failure.status), failure.message);
    return;
  }

  if (!isStream) {
    const data = await upstream.json().catch(() => ({}));
    sendJson(res, 200, convertNonStreamResponse(data, requestedModel, inputTokens));
    return;
  }

  // Streaming: translate OpenAI SSE -> Anthropic SSE.
  res.writeHead(200, {
    ...corsHeaders,
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const writer = new AnthropicStream(res, requestedModel, inputTokens);
  writer.start();
  const pingTimer = setInterval(() => writer.send('ping', { type: 'ping' }), 15_000);
  pingTimer.unref();
  try {
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        try { writer.handleChunk(JSON.parse(data)); } catch { /* ignore partial/keepalive lines */ }
      }
    }
    writer.finish();
  } catch (e) {
    if (!clientGone) writer.fail(`Upstream stream interrupted: ${e.message}`);
  } finally {
    clearInterval(pingTimer);
    if (!res.writableEnded) res.end();
  }
}

function handleCountTokens(res, payload) {
  const openaiMessages = [];
  const systemText = convertSystem(payload?.system);
  if (systemText.trim()) openaiMessages.push({ role: 'system', content: systemText });
  openaiMessages.push(...convertMessages(payload?.messages || []));
  sendJson(res, 200, { input_tokens: estimateInputTokens(openaiMessages, convertTools(payload?.tools)) });
}

const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(corsHeaders)) res.setHeader(k, v);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  let pathname = new URL(req.url || '/', 'http://localhost').pathname;
  while (pathname.startsWith('/v1/v1/')) pathname = pathname.slice(3);
  pathname = pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'HEAD' && pathname === '/') { res.writeHead(200); res.end(); return; }
  if (pathname === '/health' || pathname === '/') {
    if (req.method !== 'GET') { anthropicError(res, 405, 'invalid_request_error', 'Method not allowed'); return; }
    sendJson(res, 200, {
      ok: true, upstream_base: cfg.upstreamBase, default_model: cfg.defaultModel || null,
      upstream_key_count: cfg.upstreamKeys.length, keys: keyPoolStatus(),
      rate_limit_per_key_per_minute: cfg.keyRequestsPerMinute,
      rate_limit_interval_ms: cfg.rateLimitIntervalMs,
    });
    return;
  }

  // Everything below requires the proxy key when one is configured.
  if (!checkProxyAuth(req)) {
    anthropicError(res, 401, 'authentication_error', 'Invalid proxy API key');
    return;
  }

  if (pathname === '/v1/models' && req.method === 'GET') {
    const ids = configuredModelIds();
    sendJson(res, 200, {
      data: ids.map((id) => ({ id, type: 'model', display_name: id, created_at: '2024-01-01T00:00:00Z' })),
      has_more: false, first_id: ids[0], last_id: ids[ids.length - 1],
    });
    return;
  }

  if (pathname === '/v1/messages/count_tokens' && req.method === 'POST') {
    try { handleCountTokens(res, JSON.parse(await readBody(req, cfg.bodyLimit) || '{}')); }
    catch { sendJson(res, 200, { input_tokens: 1 }); }
    return;
  }

  if ((pathname === '/v1/messages' || pathname === '/messages') && req.method === 'POST') {
    await handleMessages(req, res);
    return;
  }

  anthropicError(res, 404, 'not_found_error', `Not found: ${req.method} ${pathname}`);
});

// ---------------------------------------------------------------------- boot
const missing = [];
if (!cfg.upstreamBase) missing.push('UPSTREAM_BASE_URL');
if (!cfg.upstreamKeys.length) missing.push('UPSTREAM_API_KEY (or UPSTREAM_API_KEYS)');
if (missing.length) {
  console.error(`[proxy] Missing required env: ${missing.join(', ')}. Copy .env.example to .env and fill it in.`);
  process.exit(1);
}

// Single log file, single line, rewritten on every start:
//   <timestamp> proxy active: http://<host>:<port> -> <upstream base> model=<model>
// No other logging anywhere (no per-request logs, no console output).
function writeActiveLog() {
  const name = (cfg.logFile || '').trim();
  if (!name || ['none', 'off', '-'].includes(name.toLowerCase())) return;
  const models = [...new Set([
    cfg.defaultModel, cfg.sonnetModel, cfg.opusModel, cfg.haikuModel,
    ...Object.values(cfg.modelMap),
  ].filter(Boolean))];
  const line =
    `${new Date().toISOString()} proxy active: ` +
    `http://${cfg.host}:${cfg.port} -> ${cfg.upstreamBase} ` +
    `model=${models.length ? models.join(',') : '(passthrough)'} keys=${cfg.upstreamKeys.length}\n`;
  try {
    writeFileSync(isAbsolute(name) ? name : join(here, name), line);
  } catch (e) {
    console.error(`[proxy] could not write log file "${name}": ${e.message}`);
  }
}

server.listen(cfg.port, cfg.host, writeActiveLog);
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
