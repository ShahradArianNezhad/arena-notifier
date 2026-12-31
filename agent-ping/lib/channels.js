import { clampText, escapeHtml, truncateMiddle } from './util.js';
import { getConfig } from './store.js';
import { sendWebPush } from './push.js';
import { parseProxy, proxiedRequest } from './proxy.js';

const TIMEOUT_MS = 12000;

export const CHANNEL_NAMES = ['push', 'ntfy', 'telegram', 'discord', 'slack', 'pushover', 'webhook', 'console'];

export const CHANNEL_HELP = {
  push: {
    name: 'Phone (this app)',
    hint: 'Install this page to your home screen, then tap “Enable notifications”. Works on Android, iPhone (iOS 16.4+, added to home screen) and desktop.',
    fields: [],
  },
  ntfy: {
    name: 'ntfy',
    hint: 'Free push without installing this app. Install the “ntfy” app on your phone, subscribe to your topic, and notifications arrive through it. All ntfy traffic is sent through the proxy below — set it to “off” to connect directly.',
    fields: ['baseUrl', 'topic', 'token', 'proxy'],
  },
  telegram: {
    name: 'Telegram',
    hint: 'Create a bot with @BotFather, message your bot once, then paste the token and your chat id (@userinfobot gives you the id).',
    fields: ['botToken', 'chatId'],
  },
  discord: {
    name: 'Discord',
    hint: 'Server settings → Integrations → Webhooks → New webhook → Copy webhook URL.',
    fields: ['webhookUrl'],
  },
  slack: {
    name: 'Slack',
    hint: 'api.slack.com/apps → Incoming Webhooks → Add new webhook to workspace.',
    fields: ['webhookUrl'],
  },
  pushover: {
    name: 'Pushover',
    hint: 'One-time $5 app, very reliable iOS/Android push. Grab your user key and create an application token.',
    fields: ['token', 'user'],
  },
  webhook: {
    name: 'Custom webhook',
    hint: 'POSTs a small JSON body to your own endpoint (Home Assistant, n8n, your own bot, …).',
    fields: ['url'],
  },
  console: {
    name: 'Terminal',
    hint: 'Prints the notification in the terminal running the server. Handy while testing.',
    fields: [],
  },
};

function textOf(notification) {
  const title = notification.title || 'Agent finished';
  const body = clampText(notification.body || '', 900);
  const url = notification.url || '';
  return { title, body, url };
}

function fullText(notification) {
  const { title, body, url } = textOf(notification);
  return [title, body, url && `→ ${url}`].filter(Boolean).join('\n');
}

/**
 * POST somewhere and report `{ ok, status, body }`.
 * With a `proxy` the request goes through lib/proxy.js instead of `fetch`, because
 * Node's fetch cannot use a proxy without an undici dependency.
 */
async function post(url, { headers = {}, body, method = 'POST', proxy = '', timeoutMs = TIMEOUT_MS } = {}) {
  const via = parseProxy(proxy);
  if (!via) {
    const res = await fetch(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text().catch(() => '');
    return { ok: res.ok, status: res.status, body: raw };
  }

  const res = await proxiedRequest(url, { method, headers, body, proxy: via, timeoutMs });
  return { ok: res.ok, status: res.status, body: res.body };
}

/**
 * Which proxy ntfy traffic uses. `AGENTPING_NTFY_PROXY` wins over the dashboard
 * value, so a deployment can force it (or force a direct connection with
 * `AGENTPING_NTFY_PROXY=off`). Empty/`off` means: connect directly.
 */
export function ntfyProxy(channelConfig = {}) {
  const fromEnv = process.env.AGENTPING_NTFY_PROXY;
  return String(fromEnv !== undefined ? fromEnv : channelConfig?.proxy ?? '').trim();
}

async function sendNtfy(cfg, notification) {
  if (!cfg.topic) throw new Error('No ntfy topic configured');
  const { title, body, url } = textOf(notification);
  const base = (cfg.baseUrl || 'https://ntfy.sh').replace(/\/+$/, '');
  const headers = { 'content-type': 'application/json' };
  if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;
  const payload = {
    topic: cfg.topic,
    title: clampText(title, 120),
    message: clampText([body, url].filter(Boolean).join('\n\n'), 3800),
    priority: Number(cfg.priority) || 4,
    tags: String(cfg.tags || 'bell')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean),
  };
  if (url) payload.click = url;
  const proxy = ntfyProxy(cfg);
  const res = await post(base, { headers, body: JSON.stringify(payload), proxy });
  if (!res.ok) throw new Error(`ntfy ${res.status}: ${clampText(res.body, 200)}`);
  const via = parseProxy(proxy);
  return via ? `topic ${cfg.topic} via ${via.label}` : `topic ${cfg.topic}`;
}

async function sendTelegram(cfg, notification) {
  if (!cfg.botToken || !cfg.chatId) throw new Error('Telegram bot token + chat id required');
  const { title, body, url } = textOf(notification);
  const text = `<b>${escapeHtml(title)}</b>${body ? `\n\n${escapeHtml(body)}` : ''}${
    url ? `\n\n<a href="${escapeHtml(url)}">Open</a>` : ''
  }`;
  const res = await post(`https://api.telegram.org/bot${cfg.botToken}/sendMessage`, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: cfg.chatId,
      text: clampText(text, 3800),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }),
  });
  if (!res.ok) throw new Error(`telegram ${res.status}: ${clampText(res.body, 200)}`);
  return `chat ${cfg.chatId}`;
}

async function sendDiscord(cfg, notification) {
  if (!cfg.webhookUrl) throw new Error('Discord webhook URL required');
  const { title, body, url } = textOf(notification);
  const res = await post(cfg.webhookUrl, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      content: clampText([`**${title}**`, body, url].filter(Boolean).join('\n'), 1900),
      allowed_mentions: { parse: [] },
    }),
  });
  if (!res.ok) throw new Error(`discord ${res.status}: ${clampText(res.body, 200)}`);
  return 'webhook accepted';
}

async function sendSlack(cfg, notification) {
  if (!cfg.webhookUrl) throw new Error('Slack webhook URL required');
  const { title, body, url } = textOf(notification);
  const res = await post(cfg.webhookUrl, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: clampText([`*${title}*`, body, url && `<${url}|Open>`].filter(Boolean).join('\n'), 2900),
    }),
  });
  if (!res.ok) throw new Error(`slack ${res.status}: ${clampText(res.body, 200)}`);
  return 'webhook accepted';
}

async function sendPushover(cfg, notification) {
  if (!cfg.token || !cfg.user) throw new Error('Pushover token + user key required');
  const { title, body, url } = textOf(notification);
  const form = new URLSearchParams({
    token: cfg.token,
    user: cfg.user,
    title: clampText(title, 200),
    message: clampText(body || title, 1000),
  });
  if (url) form.set('url', url);
  if (url) form.set('url_title', 'Open');
  const res = await post('https://api.pushover.net/1/messages.json', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  if (!res.ok) throw new Error(`pushover ${res.status}: ${clampText(res.body, 200)}`);
  return 'sent';
}

async function sendCustomWebhook(cfg, notification) {
  if (!cfg.url) throw new Error('Webhook URL required');
  const { title, body, url } = textOf(notification);
  const res = await post(cfg.url, {
    method: cfg.method || 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'agent-ping/1.0' },
    body: JSON.stringify({
      title,
      body,
      url,
      source: notification.source || 'agent',
      status: notification.status || 'done',
      eventId: notification.eventId || null,
      ts: new Date().toISOString(),
    }),
  });
  if (!res.ok) throw new Error(`webhook ${res.status}: ${clampText(res.body, 200)}`);
  return `POST ${truncateMiddle(cfg.url, 60)}`;
}

async function sendConsole(cfg, notification) {
  const stamp = new Date().toLocaleTimeString();
  console.log(
    `\x1b[90m${stamp}\x1b[0m \x1b[35m[agent-ping]\x1b[0m ${notification.title || 'Agent finished'}${
      notification.body ? ` — ${clampText(notification.body, 160)}` : ''
    }`
  );
  return 'printed';
}

const SENDERS = {
  ntfy: sendNtfy,
  telegram: sendTelegram,
  discord: sendDiscord,
  slack: sendSlack,
  pushover: sendPushover,
  webhook: sendCustomWebhook,
  console: sendConsole,
};

/**
 * Deliver one notification to every enabled channel.
 * Never throws: returns a per-channel report so the dashboard can show what worked.
 */
export async function deliver(notification) {
  const cfg = getConfig();
  const jobs = [];

  for (const name of CHANNEL_NAMES) {
    const channel = cfg.channels[name];
    if (!channel?.enabled) continue;
    jobs.push(dispatch(name, channel, notification));
  }

  if (!jobs.length) {
    return [{ channel: 'none', ok: false, error: 'No channels enabled yet' }];
  }
  return Promise.all(jobs);
}

async function dispatch(name, channel, notification) {
  const started = Date.now();
  try {
    const detail = name === 'push' ? await sendWebPush(notification) : await SENDERS[name](channel, notification);
    return { channel: name, ok: true, detail, ms: Date.now() - started };
  } catch (err) {
    return { channel: name, ok: false, error: clampText(err?.message || String(err), 300), ms: Date.now() - started };
  }
}

/** Used by the dashboard "Test" buttons: delivers to one specific channel. */
export async function testChannel(name) {
  const cfg = getConfig();
  const channel = cfg.channels[name];
  if (!channel) return { channel: name, ok: false, error: 'Unknown channel' };
  return dispatch(name, { ...channel, enabled: true }, {
    title: 'Agent Ping test',
    body: `This is a test from ${name}. If you can read this on your phone, you are done.`,
    source: 'test',
    status: 'done',
  });
}
