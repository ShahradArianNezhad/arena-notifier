import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { encryptPayload, decryptPayload, rawPublicKey, publicKeyFromRaw } from '../lib/push.js';
import { parseProxy } from '../lib/proxy.js';
import { startSocks5Proxy, startTarget } from './helpers/proxy-fakes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

/* ------------------------------------------------------------------ helpers */

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function b64u(buf) {
  return Buffer.from(buf).toString('base64url');
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function readAll(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

/** A "browser" push subscription: P-256 keypair + 16-byte auth secret. */
function makeSubscription() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const auth = crypto.randomBytes(16);
  return {
    privateKey,
    p256dh: Buffer.from(rawPublicKey(publicKey)),
    auth,
    json: (endpoint) => ({
      endpoint,
      keys: { p256dh: b64u(rawPublicKey(publicKey)), auth: b64u(auth) },
    }),
  };
}

/* ------------------------------------------------- encryption (unit) tests */

test('push payload encrypts and decrypts back to the same JSON', () => {
  const sub = makeSubscription();
  const payload = Buffer.from(JSON.stringify({ title: 'Arena agent finished', body: 'done' }), 'utf8');
  const body = encryptPayload(payload, sub.p256dh, sub.auth);

  // aes128gcm framing: salt(16) | rs(4) | idlen(1) | keyid(65) | ciphertext
  assert.equal(body.length > 16 + 4 + 1 + 65, true);
  assert.equal(body.readUInt32BE(16), 4096);
  assert.equal(body[20], 65);
  assert.equal(body[21], 0x04, 'uncompressed P-256 point');

  const { plaintext, rs } = decryptPayload(body, sub.privateKey, sub.auth);
  assert.equal(rs, 4096);
  assert.deepEqual(JSON.parse(plaintext.toString('utf8')), {
    title: 'Arena agent finished',
    body: 'done',
  });
});

test('a different auth secret cannot decrypt the payload', () => {
  const sub = makeSubscription();
  const body = encryptPayload(Buffer.from('secret ping'), sub.p256dh, sub.auth);
  assert.throws(() => decryptPayload(body, sub.privateKey, crypto.randomBytes(16)));
});

test('raw public key round-trips through SPKI import', () => {
  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const raw = rawPublicKey(publicKey);
  assert.equal(raw.length, 65);
  const again = rawPublicKey(publicKeyFromRaw(Buffer.from(raw)));
  assert.deepEqual(again, Buffer.from(raw));
});

/* ------------------------------------------------------- server integration */

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ping-test-'));
const received = { push: [], webhook: [], telegram: null };
let appPort;
let base;
let key;
let pushServer;
let webhookServer;
let appProc;
let sub;
let ntfyProxyServer;
let ntfyTarget;

before(async () => {
  pushServer = await listen(async (req, res) => {
    const body = await readAll(req);
    received.push.push({ headers: req.headers, body });
    res.writeHead(201, { 'content-type': 'text/plain' });
    res.end('created');
  });
  webhookServer = await listen(async (req, res) => {
    const body = await readAll(req);
    received.webhook.push({ headers: req.headers, body: body.toString('utf8') });
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });

  appPort = await freePort();
  base = `http://127.0.0.1:${appPort}`;
  appProc = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(appPort), HOST: '127.0.0.1', AGENTPING_DATA: tmpData },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  appProc.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));

  // wait for the server to answer
  for (let i = 0; i < 100; i += 1) {
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) break;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 60));
  }

  const state = await (await fetch(`${base}/api/state`)).json();
  key = state.config.key;

  sub = makeSubscription();
});

after(async () => {
  appProc?.kill('SIGTERM');
  pushServer?.close();
  webhookServer?.close();
  await ntfyProxyServer?.close();
  await ntfyTarget?.close();
  await new Promise((r) => setTimeout(r, 150));
  fs.rmSync(tmpData, { recursive: true, force: true });
});

async function configure(patch) {
  const res = await fetch(`${base}/api/config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
  assert.equal(res.status, 200);
  return res.json();
}

async function ping(body, { keyOverride = key, headers = {} } = {}) {
  return fetch(`${base}/api/ping/${keyOverride}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('dashboard html and PWA files are served', async () => {
  const html = await fetch(`${base}/`).then((r) => r.text());
  assert.match(html, /Agent Ping/);
  assert.match(html, /manifest\.webmanifest/);

  const manifest = await fetch(`${base}/manifest.webmanifest`).then((r) => r.json());
  assert.equal(manifest.short_name, 'Agent Ping');
  assert.equal(manifest.icons.length >= 2, true);

  const sw = await fetch(`${base}/sw.js`).then((r) => r.text());
  assert.match(sw, /addEventListener\('push'/);

  const icon = await fetch(`${base}/icon-192.png`);
  assert.equal(icon.headers.get('content-type'), 'image/png');
});

test('userscript is served with this server’s ping URL baked in', async () => {
  const text = await fetch(`${base}/arena.user.js`).then((r) => r.text());
  assert.match(text, /==UserScript==/);
  assert.ok(text.includes(`${base}/api/ping/${key}`), 'ping URL injected');
  assert.ok(!text.includes("const PING_URL = '__PING_URL__';"), 'placeholder replaced');
});

test('unknown key is rejected', async () => {
  const res = await ping({ title: 'nope' }, { keyOverride: 'not-the-key' });
  assert.equal(res.status, 401);
});

test('CORS preflight is answered for the userscript origin', async () => {
  const res = await fetch(`${base}/api/ping/${key}`, {
    method: 'OPTIONS',
    headers: { origin: 'https://arena.ai', 'access-control-request-method': 'POST' },
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
});

test('a ping reaches the console channel and lands in the feed', async () => {
  await configure({ channels: { console: { enabled: true } } });
  const res = await ping({ title: 'Build finished', body: 'all tests green', source: 'ci' });
  assert.equal(res.status, 202);
  const { id } = await res.json();
  assert.ok(id);

  await new Promise((r) => setTimeout(r, 250));
  const state = await (await fetch(`${base}/api/state`)).json();
  const event = state.events.find((e) => e.id === id);
  assert.equal(event.title, 'Build finished');
  assert.equal(event.body, 'all tests green');
  assert.equal(event.source, 'ci');
  assert.ok(event.delivered.some((d) => d.channel === 'console' && d.ok));
});

test('plain-text bodies and query params work (the one-line curl case)', async () => {
  const res = await fetch(`${base}/api/ping/${key}?source=terminal&title=Deploy%20done`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'shipped to production',
  });
  assert.equal(res.status, 202);
  const state = await (await fetch(`${base}/api/state`)).json();
  const event = state.events[0];
  assert.equal(event.title, 'Deploy done');
  assert.equal(event.body, 'shipped to production');
  assert.equal(event.source, 'terminal');
});

test('identical pings inside the merge window are merged, not resent', async () => {
  const a = await (await ping({ title: 'Same thing', body: 'x', source: 'loop' })).json();
  const b = await (await ping({ title: 'Same thing', body: 'x', source: 'loop' })).json();
  assert.equal(b.deduped, true);
  assert.equal(a.id, b.id);
  const state = await (await fetch(`${base}/api/state`)).json();
  const event = state.events.find((e) => e.id === a.id);
  assert.equal(event.count, 2);
});

test('custom webhook channel receives the payload', async () => {
  await configure({
    channels: {
      webhook: { enabled: true, url: `http://127.0.0.1:${webhookServer.address().port}/hook` },
    },
  });
  received.webhook.length = 0;
  const res = await ping({ title: 'Hook me', body: 'payload please', source: 'hook-test', url: 'https://example.com/x' });
  assert.equal(res.status, 202);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(received.webhook.length, 1);
  const payload = JSON.parse(received.webhook[0].body);
  assert.equal(payload.title, 'Hook me');
  assert.equal(payload.body, 'payload please');
  assert.equal(payload.url, 'https://example.com/x');
  assert.equal(payload.source, 'hook-test');
  assert.ok(payload.ts);
});

test('push: subscribe, deliver, and decrypt what the push service received', async () => {
  const endpoint = `http://127.0.0.1:${pushServer.address().port}/push/abc123`;
  const res = await fetch(`${base}/api/push/subscribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ subscription: sub.json(endpoint), label: 'test-phone' }),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).count, 1);

  const vapid = await (await fetch(`${base}/api/push/public-key`)).json();
  assert.ok(vapid.publicKey.length > 80);

  received.push.length = 0;
  const testRes = await fetch(`${base}/api/test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'push' }),
  });
  const report = await testRes.json();
  assert.equal(report.ok, true, report.error);
  assert.equal(received.push.length, 1);

  const { headers, body } = received.push[0];
  assert.equal(headers['content-encoding'], 'aes128gcm');
  assert.equal(headers['content-type'], 'application/octet-stream');
  assert.match(headers.authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);

  // Verify the VAPID JWT audience + signature with the advertised public key.
  const jwt = headers.authorization.match(/t=([^,]+)/)[1];
  const [jwtHeader, jwtPayload, jwtSig] = jwt.split('.');
  const decodedHeader = JSON.parse(Buffer.from(jwtHeader, 'base64url').toString('utf8'));
  const decodedPayload = JSON.parse(Buffer.from(jwtPayload, 'base64url').toString('utf8'));
  assert.equal(decodedHeader.alg, 'ES256');
  assert.equal(decodedPayload.aud, `http://127.0.0.1:${pushServer.address().port}`);
  assert.ok(decodedPayload.exp * 1000 > Date.now());
  const verified = crypto.verify(
    'sha256',
    Buffer.from(`${jwtHeader}.${jwtPayload}`),
    { key: publicKeyFromRaw(Buffer.from(vapid.publicKey, 'base64url')), dsaEncoding: 'ieee-p1363' },
    Buffer.from(jwtSig, 'base64url')
  );
  assert.equal(verified, true, 'VAPID signature verifies');

  // Verify the encrypted payload decrypts to the notification we sent.
  const { plaintext } = decryptPayload(body, sub.privateKey, sub.auth);
  const notification = JSON.parse(plaintext.toString('utf8'));
  assert.equal(notification.title, 'Agent Ping test');
  assert.match(notification.body, /test from push/);
});

test('push: expired subscription (410) is dropped', async () => {
  const gone = await listen((req, res) => {
    req.resume();
    res.writeHead(410);
    res.end();
  });
  const endpoint = `http://127.0.0.1:${gone.address().port}/push/gone`;
  await fetch(`${base}/api/push/subscribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ subscription: sub.json(endpoint), label: 'gone' }),
  });
  const res = await fetch(`${base}/api/test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'push' }),
  });
  const report = await res.json();
  assert.equal(report.ok, true, 'the healthy subscription still delivered');
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.config.subscriptionCount, 1, 'expired endpoint removed');
  gone.close();
});

test('quiet hours suppress delivery but keep the event', async () => {
  await configure({ prefs: { quietHours: { enabled: true, from: '00:00', to: '23:59' } } });
  received.webhook.length = 0;
  const res = await ping({ title: 'During quiet hours', body: 'shh', source: 'quiet' });
  const data = await res.json();
  assert.equal(data.quiet, true);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(received.webhook.length, 0, 'nothing was delivered');
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.ok(state.events.some((e) => e.title === 'During quiet hours'));
  await configure({ prefs: { quietHours: { enabled: false } } });
});

test('cli: `ping` and `run` notify with exit status and duration', async () => {
  received.webhook.length = 0;
  const cli = path.join(ROOT, 'triggers', 'agentping-cli.js');

  await new Promise((resolve, reject) => {
    execFile(process.execPath, [cli, 'ping', 'cli says hi', '--source', 'cli-test', '--url', `${base}/api/ping/${key}`], (err, stdout) => {
      if (err) return reject(err);
      assert.match(stdout, /ping delivered/);
      resolve();
    });
  });

  await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [cli, 'run', '--name', 'unit tests', '--url', `${base}/api/ping/${key}`, '--', process.execPath, '-e', 'process.exit(3)'],
      (err, stdout) => {
        // exit code 3 is propagated on purpose
        assert.equal(err?.code, 3);
        assert.match(stdout, /exit 3/);
        resolve();
      }
    );
  });

  await new Promise((r) => setTimeout(r, 400));
  const titles = received.webhook.map((w) => JSON.parse(w.body).title);
  assert.ok(titles.includes('cli says hi'), `saw ${titles.join(' | ')}`);
  assert.ok(titles.some((t) => /unit tests failed \(exit 3\)/.test(t)), `saw ${titles.join(' | ')}`);
  const failed = received.webhook.map((w) => JSON.parse(w.body)).find((p) => /exit 3/.test(p.title));
  assert.equal(failed.status, 'error');
  assert.match(failed.body, /in \d+s/);
});

/* ------------------------------------------------------------- ntfy + proxy */

test('ntfy is set to use the local SOCKS5 proxy on 10808 by default', async () => {
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.config.channels.ntfy.proxy, 'socks5://127.0.0.1:10808');
});

test('every ntfy request goes through the configured proxy', async () => {
  ntfyProxyServer = await startSocks5Proxy();
  ntfyTarget = await startTarget();
  await configure({
    channels: {
      ntfy: {
        enabled: true,
        baseUrl: ntfyTarget.url(),
        topic: 'agent-ping-test',
        token: 'tk_test',
        proxy: `socks5://127.0.0.1:${ntfyProxyServer.port}`,
      },
    },
  });

  const res = await ping({
    title: 'Via proxy',
    body: 'ntfy through socks5',
    source: 'ntfy-test',
    url: 'https://example.com/run/1',
  });
  assert.equal(res.status, 202);
  const { id } = await res.json();
  await new Promise((r) => setTimeout(r, 400));

  // The fake ntfy server saw one publish…
  assert.equal(ntfyTarget.requests.length, 1);
  const sent = ntfyTarget.requests[0];
  const payload = JSON.parse(sent.body);
  assert.equal(payload.topic, 'agent-ping-test');
  assert.equal(payload.title, 'Via proxy');
  assert.match(payload.message, /ntfy through socks5/);
  assert.match(payload.message, /https:\/\/example\.com\/run\/1/);
  assert.equal(payload.priority, 4);
  assert.equal(sent.headers.authorization, 'Bearer tk_test');

  // …and it got there through the proxy, not around it.
  assert.deepEqual(ntfyProxyServer.connects.at(-1), { host: '127.0.0.1', port: ntfyTarget.port });

  const state = await (await fetch(`${base}/api/state`)).json();
  const report = state.events.find((e) => e.id === id).delivered.find((d) => d.channel === 'ntfy');
  assert.equal(report.ok, true, report.error);
  assert.match(report.detail, new RegExp(`via socks5://127\\.0\\.0\\.1:${ntfyProxyServer.port}`));
});

test('ntfy connects directly when the proxy is turned off', async () => {
  await configure({ channels: { ntfy: { enabled: true, proxy: 'off' } } });
  const connectsBefore = ntfyProxyServer.connects.length;

  const res = await ping({ title: 'Direct', source: 'ntfy-test' });
  assert.equal(res.status, 202);
  const { id } = await res.json();
  await new Promise((r) => setTimeout(r, 400));

  assert.equal(ntfyTarget.requests.length, 2, 'the publish reached ntfy');
  assert.equal(JSON.parse(ntfyTarget.requests[1].body).title, 'Direct');
  assert.equal(ntfyProxyServer.connects.length, connectsBefore, 'the proxy was never touched');

  const state = await (await fetch(`${base}/api/state`)).json();
  const report = state.events.find((e) => e.id === id).delivered.find((d) => d.channel === 'ntfy');
  assert.equal(report.ok, true, report.error);
  assert.equal(report.detail, 'topic agent-ping-test');
});

test('an unreachable ntfy proxy is reported in the feed, not hung on', async () => {
  const dead = await startSocks5Proxy();
  const deadPort = dead.port;
  await dead.close();
  await configure({ channels: { ntfy: { enabled: true, proxy: `socks5://127.0.0.1:${deadPort}` } } });

  const res = await ping({ title: 'Proxy down', source: 'ntfy-test' });
  assert.equal(res.status, 202, 'the ping is still accepted and recorded');
  const { id } = await res.json();
  await new Promise((r) => setTimeout(r, 500));

  const state = await (await fetch(`${base}/api/state`)).json();
  const report = state.events.find((e) => e.id === id).delivered.find((d) => d.channel === 'ntfy');
  assert.equal(report.ok, false);
  assert.match(report.error, new RegExp(`socks5://127\\.0\\.0\\.1:${deadPort}`));
  assert.match(report.error, /cannot reach|ECONNREFUSED/);
  assert.equal(ntfyTarget.requests.length, 2, 'nothing reached ntfy');

  await configure({ channels: { ntfy: { enabled: false } } });
});

test('AGENTPING_NTFY_PROXY overrides the dashboard setting', async () => {
  const { ntfyProxy } = await import('../lib/channels.js');
  assert.equal(ntfyProxy({ proxy: 'socks5://127.0.0.1:10808' }), 'socks5://127.0.0.1:10808');
  assert.equal(ntfyProxy({}), '');

  process.env.AGENTPING_NTFY_PROXY = 'off';
  assert.equal(parseProxy(ntfyProxy({ proxy: 'socks5://127.0.0.1:10808' })), null, 'the env can force a direct connection');

  process.env.AGENTPING_NTFY_PROXY = 'http://127.0.0.1:10809';
  assert.equal(ntfyProxy({ proxy: 'socks5://127.0.0.1:10808' }), 'http://127.0.0.1:10809');

  delete process.env.AGENTPING_NTFY_PROXY;
  assert.equal(ntfyProxy({ proxy: 'socks5://127.0.0.1:10808' }), 'socks5://127.0.0.1:10808');
});

test('rotating the key invalidates old ping URLs', async () => {
  const rotated = await fetch(`${base}/api/key/rotate`, { method: 'POST' }).then((r) => r.json());
  assert.ok(rotated.key && rotated.key !== key);
  const oldRes = await ping({ title: 'old key' }, { keyOverride: key });
  assert.equal(oldRes.status, 401);
  const newRes = await ping({ title: 'new key' }, { keyOverride: rotated.key });
  assert.equal(newRes.status, 202);
  key = rotated.key;
});

test('cross-origin dashboard requests are blocked', async () => {
  const res = await fetch(`${base}/api/state`, { headers: { origin: 'https://evil.example' } });
  assert.equal(res.status, 403);
});

test('events can be cleared', async () => {
  const res = await fetch(`${base}/api/events/clear`, { method: 'POST' });
  assert.equal(res.status, 200);
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.events.length, 0);
});
