#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomToken, clampText, hostOf, isPlainObject } from './lib/util.js';
import {
  addEvent,
  clearEvents,
  dataDir,
  getConfig,
  loadEvents,
  publicConfig,
  rotateKey,
  updateConfig,
  updateEvent,
} from './lib/store.js';
import { CHANNEL_HELP, CHANNEL_NAMES, deliver, ntfyProxy, testChannel } from './lib/channels.js';
import { parseProxy } from './lib/proxy.js';
import { ensureVapid, registerSubscription, unregisterSubscription } from './lib/push.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const DASHBOARD_TOKEN = process.env.AGENTPING_DASHBOARD_TOKEN || '';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const sseClients = new Set();

function log(...args) {
  console.log(`\x1b[90m${new Date().toLocaleTimeString()}\x1b[0m`, ...args);
}

function json(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, x-dashboard-token',
    'access-control-allow-methods': 'GET, POST, OPTIONS, PATCH, DELETE',
    ...extraHeaders,
  });
  res.end(payload);
}

function text(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(body);
}

async function readBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('Payload too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseBody(raw, contentType = '') {
  if (!raw) return {};
  if (contentType.includes('application/json') || /^\s*[{[]/.test(raw)) {
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : { text: String(parsed) };
    } catch {
      return { text: raw };
    }
  }
  if (contentType.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  return { text: raw };
}

function broadcast(kind, data) {
  const frame = `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(frame);
    } catch {
      sseClients.delete(client);
    }
  }
}

function inQuietHours(prefs) {
  const q = prefs?.quietHours;
  if (!q?.enabled) return false;
  const toMinutes = (value) => {
    const [h, m] = String(value || '0:0').split(':').map(Number);
    return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
  };
  const nowDate = new Date();
  const current = nowDate.getHours() * 60 + nowDate.getMinutes();
  const from = toMinutes(q.from);
  const to = toMinutes(q.to);
  if (from === to) return false;
  return from < to ? current >= from && current < to : current >= from || current < to;
}

function publicBaseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
  const proto = req?.headers?.['x-forwarded-proto'] || 'http';
  const host = req?.headers?.host || `localhost:${PORT}`;
  return `${String(proto).split(',')[0]}://${host}`;
}

function lanAddresses() {
  const nets = os.networkInterfaces();
  const found = [];
  for (const list of Object.values(nets)) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) found.push(net.address);
    }
  }
  return found;
}

/** Same-origin check + optional dashboard token for browser-facing API routes. */
function guardDashboard(req, res) {
  if (DASHBOARD_TOKEN) {
    const provided = req.headers['x-dashboard-token'];
    if (provided !== DASHBOARD_TOKEN) {
      json(res, 401, { ok: false, error: 'Dashboard token required', needToken: true });
      return false;
    }
  }
  const origin = req.headers.origin;
  if (!origin) return true;

  let originHost = '';
  try {
    originHost = new URL(origin).host;
  } catch {
    originHost = '';
  }
  if (!originHost) return true;

  const allowed = new Set([
    req.headers.host,
    req.headers['x-forwarded-host'],
    process.env.PUBLIC_URL ? hostOf(process.env.PUBLIC_URL) : '',
    ...String(process.env.AGENTPING_ALLOW_ORIGINS || '')
      .split(',')
      .map((value) => hostOf(value.trim()))
      .filter(Boolean),
  ]);
  for (const value of [...allowed]) {
    if (value && value.includes(':') && !allowed.has(value.split(':')[0])) allowed.add(value.split(':')[0]);
  }

  if (!allowed.has(originHost) && !allowed.has(originHost.split(':')[0])) {
    json(res, 403, { ok: false, error: 'Cross-origin dashboard request blocked' });
    return false;
  }
  return true;
}

function findRecentDuplicate(cfg, incoming) {
  const windowMs = Math.max(0, Number(cfg.prefs.mergeWindowSec) || 0) * 1000;
  if (!windowMs) return null;
  const cutoff = Date.now() - windowMs;
  return (
    loadEvents().find(
      (ev) =>
        ev.id !== incoming.id &&
        new Date(ev.ts).getTime() > cutoff &&
        ev.source === incoming.source &&
        ev.title === incoming.title &&
        (ev.body || '') === (incoming.body || '')
    ) || null
  );
}

async function handlePing(req, res, url, keyFromPath) {
  const cfg = getConfig();
  if (keyFromPath !== cfg.key) {
    json(res, 401, { ok: false, error: 'Unknown ping key' });
    return;
  }

  let raw = '';
  if (req.method === 'POST' || req.method === 'PUT') {
    raw = await readBody(req);
  }
  const body = parseBody(raw, req.headers['content-type'] || '');
  const q = url.searchParams;

  const source = clampText(q.get('source') || body.source || 'agent', 40) || 'agent';
  const rawText = body.body ?? body.message ?? body.text ?? '';
  const title =
    clampText(q.get('title') || body.title || '', 90) ||
    (body.status === 'error' || q.get('status') === 'error'
      ? `${source} hit an error`
      : `${source} finished`);
  const bodyText = clampText(q.get('body') || rawText, 900);
  const target = clampText(q.get('url') || body.url || '', 500);
  const status = clampText(q.get('status') || body.status || 'done', 20);

  const event = {
    id: randomToken(8),
    ts: new Date().toISOString(),
    source,
    title,
    body: bodyText,
    url: target,
    status,
    count: 1,
    delivered: [],
    deduped: false,
    quiet: false,
  };

  const duplicate = findRecentDuplicate(cfg, event);
  if (duplicate) {
    const bumped = updateEvent(duplicate.id, { count: (duplicate.count || 1) + 1, lastTs: event.ts });
    broadcast('event', { ...bumped, notice: 'duplicate merged' });
    log(`merged duplicate from ${source}`);
    json(res, 200, { ok: true, id: duplicate.id, deduped: true });
    return;
  }

  addEvent(event);

  if (inQuietHours(cfg.prefs)) {
    event.quiet = true;
    updateEvent(event.id, { quiet: true });
    broadcast('event', { ...event, notice: 'quiet hours — not delivered' });
    json(res, 200, { ok: true, id: event.id, quiet: true });
    return;
  }

  broadcast('event', event);
  json(res, 202, { ok: true, id: event.id, delivering: true });

  const report = await deliver(event);
  const patched = updateEvent(event.id, { delivered: report });
  const anyOk = report.some((r) => r.ok);
  log(
    `${anyOk ? '\x1b[32m✓' : '\x1b[31m✗'} ${source}: ${event.title}\x1b[0m → ${report
      .map((r) => `${r.channel}${r.ok ? '' : `(${r.error})`}`)
      .join(', ')}`
  );
  if (patched) broadcast('update', patched);
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.replace(/^\/+/, ''));
  const target = path.resolve(PUBLIC_DIR, rel);
  if (!target.startsWith(PUBLIC_DIR)) {
    text(res, 403, 'Forbidden');
    return;
  }
  fs.stat(target, (err, stat) => {
    if (err || !stat.isFile()) {
      if (!path.extname(rel)) return serveStatic(req, res, '/index.html');
      text(res, 404, 'Not found');
      return;
    }
    const headers = {
      'content-type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'service-worker-allowed': '/',
    };
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(target).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname.replace(/\/{2,}/g, '/');

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type, x-dashboard-token',
      'access-control-allow-methods': 'GET, POST, OPTIONS, PATCH, DELETE',
      'access-control-max-age': '86400',
    });
    return res.end();
  }

  try {
    // ---- webhook -------------------------------------------------------
    const pingMatch = pathname.match(/^\/api\/ping\/([^/]+)$/) || pathname.match(/^\/ping\/([^/]+)$/);
    if (pingMatch) {
      if (!['POST', 'PUT', 'GET'].includes(req.method)) return json(res, 405, { ok: false, error: 'Use POST' });
      await handlePing(req, res, url, pingMatch[1]);
      return;
    }

    // ---- live feed -----------------------------------------------------
    if (pathname === '/api/stream') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'access-control-allow-origin': '*',
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
      sseClients.add(res);
      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          /* ignore */
        }
      }, 25000);
      req.on('close', () => {
        clearInterval(keepAlive);
        sseClients.delete(res);
      });
      return;
    }

    if (pathname === '/healthz') return json(res, 200, { ok: true, uptime: process.uptime() });

    // ---- dashboard API (same-origin guarded) ---------------------------
    if (pathname.startsWith('/api/')) {
      if (!guardDashboard(req, res)) return;

      if (pathname === '/api/state' && req.method === 'GET') {
        return json(res, 200, {
          ok: true,
          config: publicConfig(),
          events: loadEvents().slice(0, 60),
          channels: CHANNEL_NAMES,
          help: CHANNEL_HELP,
          dataDir: dataDir(),
          requiresToken: Boolean(DASHBOARD_TOKEN),
        });
      }

      if (pathname === '/api/config' && (req.method === 'POST' || req.method === 'PATCH')) {
        const raw = await readBody(req);
        const body = parseBody(raw, req.headers['content-type'] || '');
        const next = updateConfig(body);
        return json(res, 200, { ok: true, config: publicConfig() });
      }

      if (pathname === '/api/key/rotate' && req.method === 'POST') {
        const key = rotateKey();
        return json(res, 200, { ok: true, key });
      }

      if (pathname === '/api/test' && req.method === 'POST') {
        const raw = await readBody(req);
        const body = parseBody(raw, req.headers['content-type'] || '');
        const channel = body.channel;
        if (!CHANNEL_NAMES.includes(channel)) return json(res, 400, { ok: false, error: 'Unknown channel' });
        const report = await testChannel(channel);
        return json(res, report.ok ? 200 : 502, report);
      }

      if (pathname === '/api/ping-test' && req.method === 'POST') {
        // Sends through every enabled channel, exactly like a real ping.
        const event = {
          id: randomToken(8),
          ts: new Date().toISOString(),
          source: 'test',
          title: 'Test notification',
          body: 'Sent from the Agent Ping dashboard.',
          url: '',
          status: 'done',
          count: 1,
          delivered: [],
          deduped: false,
          quiet: false,
        };
        addEvent(event);
        broadcast('event', event);
        const report = await deliver(event);
        const patched = updateEvent(event.id, { delivered: report });
        if (patched) broadcast('update', patched);
        return json(res, 200, { ok: true, report });
      }

      if (pathname === '/api/events/clear' && req.method === 'POST') {
        clearEvents();
        broadcast('cleared', { ts: Date.now() });
        return json(res, 200, { ok: true });
      }

      if (pathname === '/api/push/public-key' && req.method === 'GET') {
        const vapid = ensureVapid();
        return json(res, 200, { ok: true, publicKey: vapid.publicKey });
      }

      if (pathname === '/api/push/subscribe' && req.method === 'POST') {
        const raw = await readBody(req);
        const body = parseBody(raw, req.headers['content-type'] || '');
        try {
          const subs = registerSubscription(body.subscription || body, body.label);
          log(`push subscription registered (${subs.length} total)`);
          return json(res, 200, { ok: true, count: subs.length });
        } catch (err) {
          return json(res, 400, { ok: false, error: err.message });
        }
      }

      if (pathname === '/api/push/unsubscribe' && req.method === 'POST') {
        const raw = await readBody(req);
        const body = parseBody(raw, req.headers['content-type'] || '');
        const endpoint = body.endpoint || body.subscription?.endpoint;
        const subs = unregisterSubscription(endpoint);
        return json(res, 200, { ok: true, count: subs.length });
      }

      return json(res, 404, { ok: false, error: 'Unknown endpoint' });
    }

    // ---- userscript, with this server's ping URL baked in -----------------
    if (req.method === 'GET' && (pathname === '/arena.user.js' || pathname === '/triggers/arena.user.js')) {
      const template = fs.readFileSync(path.join(__dirname, 'triggers', 'arena.user.js'), 'utf8');
      const liveUrl = `${publicBaseUrl(req)}/api/ping/${getConfig().key}`;
      const body = template.replace("const PING_URL = '__PING_URL__';", `const PING_URL = '${liveUrl}';`);
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      });
      return res.end(body);
    }

    if (req.method === 'GET' && pathname.startsWith('/triggers/')) {
      const rel = pathname.replace(/^\/triggers\//, '');
      const target = path.resolve(__dirname, 'triggers', rel);
      if (!target.startsWith(path.join(__dirname, 'triggers')) || !fs.existsSync(target)) {
        return text(res, 404, 'Not found');
      }
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-cache',
        'content-disposition': `inline; filename="${path.basename(target)}"`,
      });
      return fs.createReadStream(target).pipe(res);
    }

    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, pathname);
    return json(res, 405, { ok: false, error: 'Method not allowed' });
  } catch (err) {
    log(`\x1b[31merror\x1b[0m ${err?.stack || err}`);
    if (!res.headersSent) json(res, 500, { ok: false, error: String(err?.message || err) });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  const cfg = getConfig();
  const displayHost = process.env.PUBLIC_URL || `http://localhost:${PORT}`;
  console.log('');
  console.log('  \x1b[1m\x1b[35mAgent Ping\x1b[0m — phone notifications when an agent finishes');
  console.log(`  \x1b[90mdashboard\x1b[0m  ${displayHost}`);
  console.log(`  \x1b[90mwebhook  \x1b[0m  ${displayHost}/api/ping/${cfg.key}`);
  console.log(`  \x1b[90mdata     \x1b[0m  ${dataDir()}`);
  console.log(`  \x1b[90mlisten   \x1b[0m  ${HOST}:${PORT}`);
  const enabled = Object.entries(cfg.channels)
    .filter(([, c]) => c.enabled)
    .map(([name]) => name);
  console.log(`  \x1b[90mchannels \x1b[0m  ${enabled.join(', ') || 'none enabled yet — open the dashboard'}`);
  const ntfyVia = parseProxy(ntfyProxy(cfg.channels?.ntfy));
  if (ntfyVia) console.log(`  \x1b[90mntfy via \x1b[0m  ${ntfyVia.label}${enabled.includes('ntfy') ? '' : ' (ntfy not enabled yet)'}`);
  console.log('');
  if (hostOf(displayHost) === 'localhost' || hostOf(displayHost) === '127.0.0.1') {
    const lans = lanAddresses();
    if (lans.length) {
      console.log('  \x1b[90mOn your phone, use the LAN address of this machine:\x1b[0m');
      for (const ip of lans) console.log(`    \x1b[36mhttp://${ip}:${PORT}\x1b[0m`);
    } else {
      console.log('  \x1b[90mNo LAN address found — open localhost on this machine only.\x1b[0m');
    }
    console.log('');
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log('shutting down');
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        /* ignore */
      }
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
