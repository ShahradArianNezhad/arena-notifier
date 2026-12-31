# test

Scratch repo. The interesting bit is **[`agent-ping/`](agent-ping/README.md)** — a small self-hosted
notifier that buzzes your phone the moment an AI agent finishes its work:

- one `./start.sh` (zero dependencies) → dashboard + personal webhook URL
- phone notifications through Web Push (installable PWA), ntfy, Telegram, Discord, Slack, Pushover
- ntfy traffic is tunnelled through a local proxy (`socks5://127.0.0.1:10808` by default, SOCKS5 or
  HTTP CONNECT, `AGENTPING_NTFY_PROXY=off` to go direct) — implemented on `node:net`/`node:tls`, so it
  still has no dependencies
- triggers included for **Arena Agent Mode** (userscript, since Arena has no completion webhook),
  Claude Code hooks, `curl`, and a CLI wrapper for any command
- 59 tests, including an end-to-end Web Push test that decrypts what the server actually sends, proxy
  tests against fake SOCKS5/CONNECT proxies, and a fake-DOM suite that runs the Arena userscript to
  prove opening a chat never sends a notification

```bash
./start.sh          # → http://localhost:8787
```

or, if you'd rather be explicit:

```bash
cd agent-ping
node server.js      # → http://localhost:8787
```
