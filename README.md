# HELM — voice link to a Hermes agent

Talk to a [Hermes agent](https://github.com/nousresearch/hermes-agent) running on a VPS, by voice, from a website. The voice agent can drive Hermes to do anything you could do by texting it — including creating and modifying live websites on Cloudflare Pages.

```
Browser mic ──WebRTC──▶ OpenAI Realtime (gpt-realtime-2.1)
   │  voice agent makes tool calls; browser JS executes them
   ▼
Cloudflare Worker   /              → mic UI (static assets)
                    /api/rt-token  → mints ephemeral Realtime key
                    /api/hermes/*  → proxies to VPS bridge (shared secret)
   ▼
VPS bridge (bridge/bridge.py, HTTP :8080) → hermes chat -q "…" -Q --resume <session>
   ▼
Hermes agent (+ wrangler + CLOUDFLARE_API_TOKEN) → deploys Cloudflare Pages sites
```

## Components

- **`worker/`** — Cloudflare Worker. Serves the mic UI, mints ephemeral OpenAI Realtime client secrets, and proxies Hermes calls so the bridge token never reaches the browser. The Realtime session is configured server-side with two tools: `hermes_send(message, new_session?)` and `hermes_check(job_id?)`.
- **`worker/public/`** — the HELM console UI. One push-to-talk button opens a WebRTC session to OpenAI Realtime; the data channel drives a live transcript. Function calls are executed against `/api/hermes/*` and results fed back. A background poller watches running Hermes jobs and injects a system update when one finishes, so the agent announces results proactively.
- **`bridge/`** — a ~170-line stdlib-only Python HTTP server on the VPS. `POST /send` starts `hermes chat -q <msg> -Q --pass-session-id [--resume <sid>]` in a background thread and returns a job id immediately (Hermes tasks can take minutes — the async job pattern keeps voice latency low). `GET /job/<id>` polls. Jobs are serialized with a lock so consecutive commands resume the same Hermes session, exactly like a Telegram thread.

## Deploy

### VPS (bridge + Hermes)

```bash
# hermes installed via https://hermes-agent.nousresearch.com/install.sh
scp bridge/bridge.py root@VPS:/opt/hermes-bridge/bridge.py
scp bridge/hermes-bridge.service root@VPS:/etc/systemd/system/
# /root/.hermes-bridge/bridge.env needs:
#   BRIDGE_TOKEN=<random secret>
#   BRIDGE_PORT=8080
#   CLOUDFLARE_API_TOKEN=<token with Pages:Edit>   # for Hermes to deploy Pages
#   CLOUDFLARE_ACCOUNT_ID=<account id>
systemctl enable --now hermes-bridge
npm i -g wrangler   # so Hermes can deploy Pages
```

### Worker

```bash
cd worker
npx wrangler deploy
npx wrangler secret put OPENAI_API_KEY   # key with Realtime access
npx wrangler secret put BRIDGE_URL      # e.g. http://<VPS-IP>.nip.io:8080
npx wrangler secret put BRIDGE_TOKEN    # same secret as bridge.env
```

## Gotchas learned the hard way

- Workers' outbound `fetch` only reaches [Cloudflare-supported ports](https://developers.cloudflare.com/fundamentals/reference/network-ports/) — 8080 works, 8788 does not.
- Workers' `fetch` refuses bare IPs (error 1003). Use a hostname; `<ip>.nip.io` is a zero-setup fix.
- `hermes chat -Q --pass-session-id` prints `session_id: <id>` on its own line before the reply — parse and strip it, pass back via `--resume` for conversation continuity.

## Security posture

The site is deliberately unauthenticated (personal tool, obscure URL). The Worker→bridge hop is protected by a bearer token that never reaches the browser, and the bridge only executes via the local `hermes` CLI. Anyone with the site URL can command Hermes — put Cloudflare Access in front of the Worker if that matters to you.
