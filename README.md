# claude-proxy

A lightweight, **zero-dependency** proxy that lets Claude Code (Anthropic
Messages API) run against any **OpenAI-compatible** endpoint — OpenAI,
DeepSeek, Groq, OpenRouter, Mistral, Ollama, or your own gateway.

```
Claude Code ──► claude-proxy ──► your OpenAI-compatible upstream
    (Anthropic      (this)          /chat/completions
     /v1/messages)
```

Single file (`server.mjs`), Node.js ≥ 18, no `npm install` needed.
Handles streaming (incl. tool calls and reasoning/thinking deltas),
images, tool results, `count_tokens`, and per-alias model mapping.

---

## 1. Configure

```bash
cp .env.example .env
```

Fill in at minimum:

| Variable | Meaning |
|---|---|
| `UPSTREAM_BASE_URL` | Your endpoint **without** `/chat/completions`, e.g. `https://api.deepseek.com/v1` |
| `UPSTREAM_API_KEY` | Your upstream API key (stays only on the server) |
| `UPSTREAM_API_KEYS` | Optional: comma-separated key pool for round-robin distribution (see below) |
| `DEFAULT_MODEL` | The upstream model id all Claude models map to, e.g. `deepseek-chat` |
| `PROXY_API_KEY` | Secret clients must send. Claude Code will use it as `ANTHROPIC_API_KEY` |

Optional: `SONNET_MODEL` / `OPUS_MODEL` / `HAIKU_MODEL` for per-alias
mapping, or `MODEL_MAP={"claude-sonnet-4-5":"<id>"}` for exact overrides.

**Multiple upstream keys (distribution + rate protection):** set numbered
keys `UPSTREAM_API_KEY1`, `UPSTREAM_API_KEY2`, … (or one comma-separated
`UPSTREAM_API_KEYS=key1,key2,key3` list) instead of a single
`UPSTREAM_API_KEY`. Requests rotate round-robin across the pool and are
paced to the aggregate budget — each key's per-minute cap
(`KEY_REQUESTS_PER_MINUTE`, default 40) times the key count, e.g. 3 keys ×
40 = **120 req/min = 2 req/sec** (one attempt every 500ms). Bursts queue on
the pacer instead of tripping upstream limits, and a `429`, `401`/`403`,
or `5xx` from one key retries the next key transparently.
On Render, add the numbered env vars in the dashboard and redeploy;
/health shows `upstream_key_count`, `rate_limit_per_key_per_minute`,
`rate_limit_interval_ms`, and per-key request counts/suffixes.
See `.env.example` for provider quirks (`USE_MAX_COMPLETION_TOKENS`,
`DISABLE_STREAM_USAGE`, `STRIP_SAMPLING_PARAMS`, `UPSTREAM_EXTRA_HEADERS`).

> Do not paste your real API key into chat/issues — put it only in `.env`
> on the VPS.

## 2. Run it

### Option A — Docker (recommended)

```bash
cd claude-proxy
docker compose up -d --build
curl http://127.0.0.1:8787/health
```

Compose binds the proxy to `127.0.0.1` only — it is not reachable from
the internet. Everything else (TLS, public exposure) is unnecessary when
Claude Code runs on the same VPS.

### Option B — Railway (free plan)

Runs the same code on Railway's free plan ($5/mo usage credits, no card
required). The proxy is tiny, so normal use costs cents of credit.

1. Railway → New Project → Deploy from GitHub repo → select this repo
   (this repo's root *is* the proxy folder, so no Root Directory setting
   is needed). Railway auto-detects the `Dockerfile`;
   `railway.toml` in this folder pins the same builder and sets the
   `/health` healthcheck.
2. **Variables** tab — set:
   - `UPSTREAM_BASE_URL`, `UPSTREAM_API_KEY`, `DEFAULT_MODEL`, `PROXY_API_KEY`
   - Do **not** set `PORT` (Railway injects it; the app listens on it)
     and do **not** set `HOST=127.0.0.1` (must stay `0.0.0.0`).
3. **Settings → Networking → Generate Domain** — you get
   `https://<service>.up.railway.app` (Free plan: no custom domains).
4. Point Claude Code at it (from any machine):
   `ANTHROPIC_BASE_URL=https://<service>.up.railway.app`,
   `ANTHROPIC_API_KEY=<PROXY_API_KEY>`, `ANTHROPIC_MODEL=<DEFAULT_MODEL>`.

Notes: on the Free plan the service sleeps after 5–10 minutes without
outbound traffic and wakes on the next request (a few seconds' delay);
Hobby ($5/mo) runs always-on. If the deploy fails with the app not
starting, check the deploy logs — the usual cause is a missing/wrong
variable from step 2 (the app exits immediately and says which one).

### Option C — Render (free plan)

1. Render Dashboard → **New → Blueprint** → select this repo. Render
   reads `render.yaml`, prompts for `UPSTREAM_BASE_URL`,
   `UPSTREAM_API_KEY` and `DEFAULT_MODEL`, generates `PROXY_API_KEY`,
   then provisions a **Free** Docker web service with `/health` checks.
   (Manual alternative: New → Web Service → connect repo → Docker →
   Free plan → same env vars.)
2. When the deploy goes live you get `https://<service>.onrender.com`.
   Pick a region close to your upstream provider for lowest latency.
3. Point Claude Code at it:
   `ANTHROPIC_BASE_URL=https://<service>.onrender.com`,
   `ANTHROPIC_API_KEY=<generated PROXY_API_KEY>`,
   `ANTHROPIC_MODEL=<DEFAULT_MODEL>`, `API_TIMEOUT_MS=600000`.

Free-plan behavior to expect (from Render's docs): the service spins
down after 15 minutes without inbound traffic and takes **~1 minute**
to spin back up — the first Claude Code prompt after a break hangs
about a minute (the high `API_TIMEOUT_MS` above covers this). Keeping
it awake 24/7 with an external pinger (e.g. UptimeRobot hitting
`/health` every 5–10 min) is possible: always-on uses ~730 of the 750
free instance-hours/month. Also note the 5GB/mo bandwidth included on
the Hobby workspace — heavy Claude Code context traffic can exceed
it, after which Render bills overage (with a card on file) or suspends
free services for the rest of the month (without one).

### Option D — Plain Node + systemd

Requires Node ≥ 18 (`node -v`). On older Ubuntu images install Node 22
via NodeSource, or just use Docker above.

```bash
sudo cp -r claude-proxy /opt/claude-proxy
cd /opt/claude-proxy && cp .env.example .env   # then edit .env
sudo tee /etc/systemd/system/claude-proxy.service >/dev/null <<'EOF'
[Unit]
Description=Claude Code Anthropic<->OpenAI proxy
After=network.target

[Service]
WorkingDirectory=/opt/claude-proxy
ExecStart=/usr/bin/node server.mjs
Restart=always
RestartSec=3
Environment=HOST=127.0.0.1

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now claude-proxy
curl http://127.0.0.1:8787/health
```

(If `node` lives elsewhere, adjust `ExecStart` — find it with `which node`.)

## 3. Point Claude Code at it

On the same VPS (your shell profile, e.g. `~/.bashrc`, or the environment
you launch `claude` from):

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
export ANTHROPIC_API_KEY=<your PROXY_API_KEY>     # from .env, not the upstream key
export ANTHROPIC_MODEL=<DEFAULT_MODEL>            # e.g. deepseek-chat
export ANTHROPIC_SMALL_FAST_MODEL=<DEFAULT_MODEL> # background/small requests
export API_TIMEOUT_MS=600000
```

Then just run `claude` as usual. (Setting `ANTHROPIC_MODEL` to a non-Claude
id is also fine — the proxy passes non-`claude-*` ids through, and maps
any `claude-*` id to `DEFAULT_MODEL`.)

## 4. Verify

```bash
# Health
curl http://127.0.0.1:8787/health

# Non-streaming message
curl http://127.0.0.1:8787/v1/messages \
  -H "x-api-key: $ANTHROPIC_API_KEY" -H 'anthropic-version: 2023-06-01' \
  -H 'content-type: application/json' \
  -d '{"model":"claude-sonnet-4-5","max_tokens":64,
       "messages":[{"role":"user","content":"Say hi in one word"}]}'

# Streaming (what Claude Code actually uses)
curl -N http://127.0.0.1:8787/v1/messages \
  -H "x-api-key: $ANTHROPIC_API_KEY" -H 'anthropic-version: 2023-06-01' \
  -H 'content-type: application/json' \
  -d '{"model":"claude-sonnet-4-5","max_tokens":64,"stream":true,
       "messages":[{"role":"user","content":"Say hi in one word"}]}'
```

Local smoke test (mock upstream, no real key needed): `npm test`

## 5. Security notes

- Same-VPS setup: loopback bind (`127.0.0.1`) + `PROXY_API_KEY` is enough.
  Do **not** open port 8787 in the Oracle security list / firewall.
- If you intentionally expose it remotely: set a strong `PROXY_API_KEY`
  and put HTTPS in front (e.g. Caddy/nginx reverse proxy). Anyone with
  the key can spend your upstream quota.
- `.env` is git-ignored and docker-ignored; the key is never logged.

## 6. Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| `401 authentication_error` from proxy | `ANTHROPIC_API_KEY` ≠ `PROXY_API_KEY` in `.env` |
| `401` text mentions upstream | `UPSTREAM_API_KEY` wrong for that endpoint |
| `404` model not found | `DEFAULT_MODEL` typo — use the exact id from your provider's `/v1/models` |
| `400 invalid_request_error` mentioning `stream_options` | Set `DISABLE_STREAM_USAGE=1` |
| `400` mentioning `max_tokens` (newer OpenAI models) | Set `USE_MAX_COMPLETION_TOKENS=1` |
| `400` mentioning `temperature`/`top_p` | Reasoning model: set `STRIP_SAMPLING_PARAMS=1` |
| Empty/truncated replies, timeouts | Raise `API_TIMEOUT_MS`. The proxy writes a single one-line log file `proxy.log` at startup (`proxy active: <listen-url> -> <upstream-url> model=<model>`) and logs nothing per-request — errors are returned to Claude Code directly |
| Claude Code says requests use `claude-*` with unknown model | Set `ANTHROPIC_MODEL` + `ANTHROPIC_SMALL_FAST_MODEL` (section 3) |

## 7. Limitations

- Anthropic *thinking history* blocks are dropped when forwarding to
  OpenAI (no carrier exists); reasoning *output* from the upstream is
  mapped back to Anthropic `thinking` blocks.
- PDF/`document` blocks are reduced to their text (or a placeholder).
- `count_tokens` is an estimate (chars/4), since OpenAI-compatible APIs
  have no equivalent endpoint.
- Upstream `usage` is used when provided; otherwise token counts are
  estimated.
