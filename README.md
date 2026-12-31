# test

Scratch repo. The interesting bit is **[`agent-ping/`](agent-ping/README.md)** — a small self-hosted
notifier that buzzes your phone the moment an AI agent finishes its work:

- one `node server.js` (zero dependencies) → dashboard + personal webhook URL
- phone notifications through Web Push (installable PWA), ntfy, Telegram, Discord, Slack, Pushover
- triggers included for **Arena Agent Mode** (userscript, since Arena has no completion webhook),
  Claude Code hooks, `curl`, and a CLI wrapper for any command
- 37 tests, including an end-to-end Web Push test that decrypts what the server actually sends, and a
  fake-DOM suite that runs the Arena userscript to prove opening a chat never sends a notification

```bash
cd agent-ping
node server.js      # → http://localhost:8787
```
