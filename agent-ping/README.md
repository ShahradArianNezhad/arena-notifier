# 🔔 Agent Ping

**Know the moment your agent is done — on your phone, without sitting in front of the tab.**

Agent Ping is a tiny self-hosted notifier: an agent (or anything else) sends one HTTP POST when it
finishes, and your phone buzzes with a title, a summary and a link back. No accounts, no cloud
service, no npm dependencies — one Node file and a browser dashboard.

```
agent finishes ──POST──▶ Agent Ping ──▶ 📱 push / ntfy / Telegram / Slack / Discord / webhook
                            │
                            └── live dashboard feed (Server-Sent Events)
```

---

## The honest part first: does this work with arena.ai?

**Arena Agent Mode has no public "agent finished" webhook or API event.** Nothing on your machine can
be *told* by Arena that a run ended. So Agent Ping ships the three things that actually work:

| Trigger | How it works | Reliability |
| --- | --- | --- |
| **Arena userscript** (recommended) | A ~520-line userscript runs in the browser tab where you use arena.ai. It watches the page, notices when the agent stops working (streaming stopped, Stop button gone, page quiet for 5 s) and pings your server. Rendering a chat doesn't count: the watcher only arms once the page has settled after a load or a chat switch. | Works today. Detection is heuristic, so it can double-ping if a run goes silent for a long time mid-way — tune `quietSec`. |
| **Local agent hooks** | Claude Code / Codex / any CLI agent fires a shell hook when it stops; the hook is one `curl`. | Rock solid, since the agent itself tells you. |
| **Anything you control** | CI, cron, `npm run build`, a Python script, an iPhone Shortcut, Home Assistant. | Rock solid. |

For Arena there is no cleaner path until Arena ships webhooks — the userscript is the closest thing
to "notify me when the agent finishes", and it also gives you a manual ping hotkey (`Ctrl/Cmd+Shift+P`)
and a floating "working / idle / sent" badge on the page.

---

## Quickstart (60 seconds)

```bash
./start.sh              # from the repo root — no install step, no dependencies
```

or directly:

```bash
cd agent-ping
node server.js
```

Open <http://localhost:8787>. The dashboard shows your personal ping URL:

```
http://localhost:8787/api/ping/<your-key>
```

1. **Pick a channel** (below). Tap **Test** on the card — the notification should land on your phone.
2. **Wire up a trigger** (userscript / curl / CLI).
3. Done. The live feed shows every ping, which channel got it, and what failed.

Data lives in `agent-ping/data/config.json` and `events.json`. Delete them to start over.

---

## Channels (pick one, or several)

| Channel | Setup | Phone push | Needs HTTPS |
| --- | --- | --- | --- |
| **Phone (this app)** — Web Push PWA | Tap *Enable* | ✅ native, no extra app | ✅ yes (see below) |
| **ntfy** | Install the free *ntfy* app → subscribe to a topic → paste topic here | ✅ native app | no |
| **Telegram** | @BotFather → token, message your bot, @userinfobot → chat id | ✅ Telegram push | no |
| **Discord / Slack** | Paste an incoming webhook URL | ✅ via their apps | no |
| **Pushover** | One-time $5 app, token + user key | ✅ very reliable | no |
| **Custom webhook** | Any URL — posts a small JSON body | — | no |
| **Terminal** | Toggle on | — | no |

### About Web Push on a phone

Browsers only allow service workers and push on **HTTPS** (`localhost` is the exception — and that
means *the phone itself*, not your laptop's LAN IP). So:

- **Same Wi-Fi, no HTTPS:** use **ntfy** or **Telegram**. Both take 30 seconds and need no tunnel.
- **Want the installed-app experience with no third-party app:** expose the server over HTTPS, e.g.
  ```bash
  cloudflared tunnel --url http://localhost:8787   # free quick tunnel → https://…trycloudflare.com
  ```
  then open that HTTPS URL on your phone, *Add to Home Screen*, tap **Enable**. iOS 16.4+ only allows
  push for apps added to the home screen — Agent Ping detects this and tells you.
- `Dockerfile` is included if you'd rather run it on a small VPS/Fly/Render with a real domain.

### ntfy goes through a proxy

Every ntfy request — publishing a notification and the dashboard's **Test** button — is sent through a
proxy, by default `socks5://127.0.0.1:10808` (where a local v2ray/Clash-style client usually listens).
Change it on the ntfy card in the dashboard, or with `AGENTPING_NTFY_PROXY`:

| Value | Meaning |
| --- | --- |
| `socks5://127.0.0.1:10808` | default. SOCKS5, with DNS resolved by the proxy, not by you |
| `http://127.0.0.1:10809` | HTTP proxy: `CONNECT` for https targets, absolute-form for http |
| `socks5://user:pass@host:port` | SOCKS5 with username/password auth |
| `off` (or empty) | connect directly |

A bare `host:port` means SOCKS5. If that port turns out to speak HTTP instead (the 10808/10809 mix-up),
Agent Ping notices the failed handshake and retries it as a CONNECT proxy.

Only ntfy is proxied; the other channels connect directly. A proxy that is down is never silent: the
dashboard feed shows the ntfy delivery error with the proxy named in it
(`socks5://127.0.0.1:10808: cannot reach …`), and the notification is still recorded.

---

## Wire up a trigger

### 1. Arena (userscript)

1. Install [Tampermonkey](https://www.tampermonkey.net/) (or Violentmonkey) in the browser you use for arena.ai.
2. In the dashboard → **Connect an agent → Arena**, press **Open userscript**. Your ping URL is already
   baked in — press *Install*.
3. Reload the arena.ai tab. A small badge appears bottom-right: `loading` → `arena` → `working` → `sent`.

Badge behaviour: **click** = ping now, **alt-click / right-click** = settings (ping URL, seconds of
silence that count as "finished", minimum work time, seconds to ignore after a chat loads, on/off).
Hotkey: `Ctrl/Cmd + Shift + P`.

The notification body is a preview of the agent's last answer (best-effort DOM scraping), and the
notification links back to that exact Arena session.

#### What counts as "the agent finished"

Rendering a conversation changes the DOM for seconds on end, exactly like an agent streaming an answer.
So the watcher stays **unarmed** until the page has been silent for `settleSec` (default 3 s) after a
load, and it disarms again on every URL change — opening or switching chats never pings. Once armed, a
ping needs both of:

- at least `minBusySec` (3 s) of work, then `quietSec` (5 s) of silence;
- either a Stop/Cancel/streaming marker on screen, or — when there was none — at least 8 DOM changes,
  so a caret blink, a tooltip or a hover style doesn't count as work.

Two cases where the settle window is overridden, because waiting for silence would miss a real run:

- **You send before the page settles** (a suggested prompt, a restored draft). Enter in the composer, a
  form submit, or a click on a Send button arms the watcher and opens the run immediately.
- **The chat you opened is still working.** A real Stop/streaming marker on screen during the settle
  window starts a run straight away, so you get the ping when it ends. (If Arena exposes no such marker
  in the DOM, that run is skipped — the script cannot tell it apart from the chat rendering.)

Sending the *first* message of a new chat usually rewrites the URL; a run in flight survives that
navigation instead of being written off as a page load.

Still getting a ping on load because your tab renders slowly? Raise `settleSec` to 8–10 (alt-click the
badge). Manual pings — badge click or `Ctrl/Cmd + Shift + P` — always work, armed or not.

### 2. One-liner

```bash
curl -s -X POST "http://localhost:8787/api/ping/<key>" \
  -H 'content-type: application/json' \
  -d '{"title":"Build finished","body":"all 412 tests green","source":"ci","url":"https://example.com/run/9"}'
```

Short form (body becomes the message):

```bash
curl -s -d "deploy is done" "http://localhost:8787/api/ping/<key>"
```

Query params also work: `?title=…&body=…&source=…&status=error&url=…`

### 3. Local agents / CLI

```bash
# ping once
node triggers/agentping-cli.js ping "refactor finished" --source cursor

# run anything, get a ping with exit code + duration when it ends
node triggers/agentping-cli.js run --name "nightly build" -- npm test
```

It finds the ping URL automatically from `data/config.json`; override with `--url` or
`AGENTPING_URL`. `AGENTPING_SOURCE` labels your machine.

**Claude Code hook** (`~/.claude/settings.json`) — fires when the agent stops:

```json
{
  "hooks": {
    "Stop": [{
      "hooks": [{
        "type": "command",
        "command": "curl -s -o /dev/null -X POST 'http://localhost:8787/api/ping/<key>' -H 'content-type: application/json' -d '{\"title\":\"Claude Code finished\",\"source\":\"claude-code\"}'"
      }]
    }]
  }
}
```

### 4. Anything else

Any language, one request:

```python
import requests
requests.post("http://localhost:8787/api/ping/<key>", json={"title": "Agent done", "source": "python"})
```

iPhone Shortcut → *Get Contents of URL* (POST, JSON body) → run it from Siri or an automation.
Home Assistant / n8n / Zapier → generic HTTP request action.

---

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/ping/<key>` | Send a notification. JSON or plain text. `202` = accepted. |
| `GET` | `/api/state` | Config + recent events (dashboard only) |
| `POST` | `/api/config` | Patch channels/prefs (dashboard only) |
| `POST` | `/api/test` | `{"channel":"ntfy"}` → test one channel |
| `POST` | `/api/ping-test` | Send through every enabled channel |
| `GET` | `/api/stream` | SSE: `event`, `update`, `cleared` |
| `GET` | `/api/push/public-key` | VAPID public key for `pushManager.subscribe` |
| `POST` | `/api/push/subscribe` | Register a browser/phone subscription |
| `POST` | `/api/key/rotate` | New ping key (old URLs stop working) |
| `GET` | `/arena.user.js` | Userscript with your ping URL injected |

Payload fields: `title`, `body` (or `text`/`message`), `source`, `status` (`done`/`error`), `url`.

### Behaviour worth knowing

- **Merge window** (default 12 s): an identical `source`+`title`+`body` ping is counted (`×2`) instead of
  buzzing twice.
- **Quiet hours** (`prefs.quietHours.enabled`): pings are recorded in the feed but not delivered.
- **Delivery report**: every event stores per-channel success/error, visible in the dashboard and on hover.
- **Expired push subscriptions** (404/410 from the push service) are pruned automatically.
- **ntfy via proxy**: ntfy requests are tunnelled through `channels.ntfy.proxy`
  (`AGENTPING_NTFY_PROXY` overrides it, `off` disables it). Implemented in `lib/proxy.js`, so no
  dependency is needed for proxy support.

---

## Configuration

Environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8787` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `AGENTPING_DATA` | `./data` | Where config + events live |
| `AGENTPING_DASHBOARD_TOKEN` | – | Require a token for the dashboard (nice if you expose it) |
| `PUBLIC_URL` | derived from the request | Base URL used in the userscript/CLI |
| `AGENTPING_NTFY_PROXY` | `socks5://127.0.0.1:10808` | Proxy for all ntfy traffic; overrides the dashboard value. `off` = direct |
| `AGENTPING_ALLOW_ORIGINS` | – | Extra allowed origins for the dashboard |

Keep `AGENTPING_DASHBOARD_TOKEN` set if you put this behind a public URL, and prefer a tunnel with its
own access control. The webhook key is a secret in the URL — anyone who has it can buzz your phone.

---

## Tests

```bash
npm test        # 59 tests: crypto, API, channels, proxy, CLI, dedupe, quiet hours, userscript detection
```

The push test spins up a fake push service, then **decrypts the body the server sent** using the
"phone's" private key and verifies the VAPID JWT signature — so the Web Push implementation is
exercised end to end, not just called.

`test/arena-userscript.mjs` runs the userscript itself in a `node:vm` context against a fake DOM and a
virtual clock (no jsdom, so still zero dependencies), which makes the detection rules testable — and
makes a 20-second chat load take microseconds. Must **not** ping: opening a chat, opening a long chat,
switching chats, DOM noise, one-second blips, typing without sending. Must ping: a real run, a run that
was already going when you opened the chat, a run whose Stop marker outlives the streaming, a send
fired before the page settled, the first message of a new chat (which rewrites the URL), a second run
after the cooldown, and the manual ping/hotkey.

`test/proxy.mjs` starts real (fake) proxies — a SOCKS5 server, an HTTP CONNECT proxy, a proxy that
answers garbage with 400, one that stays silent — and pushes requests through them, including TLS on
top of a tunnel against a self-signed certificate minted with `openssl` at test time. Then
`test/test.mjs` points the whole app at them and checks that an ntfy notification really arrives
*through* the proxy, that `off` really connects directly, and that a dead proxy shows up as a delivery
error instead of a hang.

What is *not* tested here: a real FCM/APNs/Mozilla delivery to a physical device (needs outbound
internet and a live subscription), real Telegram/ntfy credentials, and a real SOCKS5 server such as
v2ray or Clash. Those are covered by the dashboard's **Test** buttons.

---

## How it's built

- `server.js` — one file: routing, SSE, static files, same-origin guard, webhook, fan-out.
- `lib/push.js` — Web Push in pure `node:crypto`: VAPID (ES256 JWT) + RFC 8291 `aes128gcm` encryption.
- `lib/channels.js` — ntfy, Telegram, Discord, Slack, Pushover, generic webhook, console.
- `lib/proxy.js` — SOCKS5 + HTTP CONNECT over `node:net`/`node:tls`, and a hand-written HTTP/1.1
  request on the tunnel: proxy support for ntfy without taking a dependency on undici.
- `lib/store.js` — JSON-file persistence with atomic writes.
- `public/` — dashboard, PWA manifest, service worker, icons (generated by `npm run icons`).
- `triggers/` — Arena userscript and the CLI wrapper.
- `test/` — server + Web Push integration tests, proxy tests against fake SOCKS5/HTTP proxies, and a
  fake-DOM harness that runs the userscript.
