import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import { connectThroughProxy, parseProxy, proxiedRequest } from '../lib/proxy.js';
import { selfSignedCert, startHttpProxy, startSilentServer, startSocks5Proxy, startTarget } from './helpers/proxy-fakes.js';

/* ------------------------------------------------------------- parseProxy */

test('parseProxy reads the shapes people actually type', () => {
  assert.equal(parseProxy('socks5://127.0.0.1:10808').kind, 'socks5');
  assert.equal(parseProxy('127.0.0.1:10808').label, 'socks5://127.0.0.1:10808', 'a bare host:port means SOCKS5');
  assert.equal(parseProxy('socks5h://proxy:1080').port, 1080);
  assert.equal(parseProxy('http://127.0.0.1:10809').kind, 'http');
  assert.deepEqual(
    (() => {
      const p = parseProxy('http://user:p%40ss@127.0.0.1:8080');
      return { username: p.username, password: p.password, port: p.port };
    })(),
    { username: 'user', password: 'p@ss', port: 8080 }
  );
  assert.equal(parseProxy('  SOCKS5://Host:1080 ').label, 'socks5://Host:1080', 'trimmed, scheme lowercased');
});

test('parseProxy treats the off words as "connect directly"', () => {
  for (const value of ['', '   ', 'off', 'OFF', 'none', 'direct', 'disabled', 'false', '0', null, undefined]) {
    assert.equal(parseProxy(value), null, `${JSON.stringify(value)} should mean no proxy`);
  }
});

test('parseProxy rejects what it cannot use', () => {
  assert.throws(() => parseProxy('ftp://127.0.0.1:1080'), /unsupported proxy scheme/);
  assert.throws(() => parseProxy('socks5://'), /no host|cannot read proxy/);
  assert.throws(() => parseProxy('socks5://127.0.0.1:99999'), /no usable port|cannot read proxy/);
  assert.throws(() => parseProxy('http://[oops'), /cannot read proxy/);
});

/* ------------------------------------------------------------ the tunnels */

const cleanup = [];
after(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

let socks;
let httpProxy;
let plain;
let chunkedTarget;
let secureTarget;
let forbidden;
let tlsAvailable = false;

before(async () => {
  socks = await startSocks5Proxy();
  httpProxy = await startHttpProxy();
  plain = await startTarget();
  chunkedTarget = await startTarget({ chunked: true });
  forbidden = await startTarget({ status: 403, body: '{"error":"nope"}' });
  cleanup.push(socks.close, httpProxy.close, plain.close, chunkedTarget.close, forbidden.close);

  tlsAvailable = Boolean(await selfSignedCert());
  if (tlsAvailable) {
    secureTarget = await startTarget({ tls: true });
    cleanup.push(secureTarget.close);
  }
});

test('a POST reaches an http target through a SOCKS5 proxy', async () => {
  const res = await proxiedRequest(plain.url('/publish'), {
    proxy: socks.label(),
    headers: { 'content-type': 'application/json', authorization: 'Bearer tk_abc' },
    body: JSON.stringify({ topic: 'agent-ping', message: 'done' }),
    timeoutMs: 5000,
  });

  assert.equal(res.status, 200);
  assert.equal(res.ok, true);
  assert.match(res.body, /"seen"/);

  assert.equal(socks.connects.length, 1, 'the proxy saw exactly one connect');
  assert.deepEqual(socks.connects[0], { host: '127.0.0.1', port: plain.port });

  const seen = plain.requests[0];
  assert.equal(seen.method, 'POST');
  assert.equal(seen.url, '/publish');
  assert.equal(seen.headers.authorization, 'Bearer tk_abc');
  assert.equal(JSON.parse(seen.body).topic, 'agent-ping');
});

test('the hostname is passed to the proxy unresolved (DNS happens there)', async () => {
  // Port 1 has nothing on it; the point is what the proxy was asked for.
  const err = await proxiedRequest('http://localhost:1/x', { proxy: socks.label(), timeoutMs: 5000 }).catch((e) => e);
  assert.ok(err instanceof Error, 'the destination is unreachable, but the handshake got that far');
  assert.equal(socks.connects.at(-1).host, 'localhost', 'the SOCKS5 request used the domain-name address type');
});

test('an https target is reached through SOCKS5 with TLS on top of the tunnel', async (t) => {
  if (!tlsAvailable) return t.skip('openssl is not available to mint a test certificate');

  const res = await proxiedRequest(secureTarget.url('/publish'), {
    proxy: socks.label(),
    headers: { 'content-type': 'application/json' },
    body: '{"topic":"tls"}',
    insecure: true,
    timeoutMs: 8000,
  });

  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).seen.body, '{"topic":"tls"}');
  assert.equal(socks.connects.at(-1).port, secureTarget.port);
});

test('an https target is reached through an HTTP CONNECT proxy', async (t) => {
  if (!tlsAvailable) return t.skip('openssl is not available to mint a test certificate');

  const res = await proxiedRequest(secureTarget.url('/publish'), {
    proxy: httpProxy.url(),
    body: '{"topic":"connect"}',
    insecure: true,
    timeoutMs: 8000,
  });

  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).seen.body, '{"topic":"connect"}');

  const connect = httpProxy.connects.at(-1);
  assert.equal(connect.host, '127.0.0.1');
  assert.equal(connect.port, secureTarget.port);
  assert.ok(connect.headers.some((h) => /^host: 127\.0\.0\.1:/i.test(h)), 'CONNECT carries a host header');
});

test('a SOCKS5 port that speaks HTTP is retried as a CONNECT proxy', async (t) => {
  if (!tlsAvailable) return t.skip('openssl is not available to mint a test certificate');

  // 10808 vs 10809 mix-ups are common: the setting says SOCKS5, the port is HTTP.
  const connectsBefore = httpProxy.connects.length;
  const res = await proxiedRequest(secureTarget.url('/auto'), {
    proxy: `socks5://127.0.0.1:${httpProxy.port}`,
    body: '{"topic":"detected"}',
    insecure: true,
    timeoutMs: 8000,
  });

  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).seen.body, '{"topic":"detected"}');
  assert.equal(httpProxy.connects.length, connectsBefore + 1, 'the retry landed on the CONNECT path');
});

test('a proxy that stays silent is retried as HTTP, then reported honestly', async () => {
  const silent = await startSilentServer();
  cleanup.push(silent.close);

  await assert.rejects(
    proxiedRequest(plain.url('/'), { proxy: silent.url(), body: '{}', timeoutMs: 600 }),
    (err) => {
      assert.match(err.message, /timed out/, 'the SOCKS5 attempt timed out');
      assert.match(err.message, /also tried it as an HTTP proxy/, 'and the retry is mentioned');
      return true;
    }
  );
});

test('a plain http target through an HTTP proxy is forwarded in absolute form', async () => {
  const connectsBefore = httpProxy.connects.length;
  const res = await proxiedRequest(plain.url('/absolute'), { proxy: httpProxy.url(), body: 'x=1', timeoutMs: 5000 });

  assert.equal(res.status, 200);
  const forward = httpProxy.forwards.at(-1);
  assert.equal(forward.method, 'POST');
  assert.equal(forward.host, `127.0.0.1:${plain.port}`);
  assert.equal(forward.path, '/absolute');
  assert.equal(plain.requests.at(-1).url, '/absolute', 'the target got an origin-form request');
  assert.equal(httpProxy.connects.length, connectsBefore, 'no tunnel was needed');
});

test('SOCKS5 username/password auth is used when the proxy asks for it', async () => {
  const authProxy = await startSocks5Proxy({ username: 'user', password: 'secret' });
  cleanup.push(authProxy.close);

  const withCredentials = await proxiedRequest(plain.url('/auth'), {
    proxy: `socks5://user:secret@127.0.0.1:${authProxy.port}`,
    body: '{}',
    timeoutMs: 5000,
  });
  assert.equal(withCredentials.status, 200);
  assert.deepEqual(authProxy.connects.at(-1), { host: '127.0.0.1', port: plain.port });

  await assert.rejects(
    proxiedRequest(plain.url('/auth'), { proxy: `socks5://user:wrong@127.0.0.1:${authProxy.port}`, timeoutMs: 5000 }),
    /authentication failed/i
  );
  await assert.rejects(
    proxiedRequest(plain.url('/auth'), { proxy: `socks5://127.0.0.1:${authProxy.port}`, timeoutMs: 5000 }),
    /refused our auth methods|wants a username\/password/i
  );
});

test('a non-2xx answer is reported, not thrown', async () => {
  const res = await proxiedRequest(forbidden.url('/'), { proxy: socks.label(), body: '{}', timeoutMs: 5000 });
  assert.equal(res.status, 403);
  assert.equal(res.ok, false);
  assert.equal(res.body, '{"error":"nope"}');
});

test('a chunked response body is decoded', async () => {
  const res = await proxiedRequest(chunkedTarget.url('/chunked'), { proxy: socks.label(), body: '{}', timeoutMs: 5000 });
  assert.equal(res.status, 200);
  assert.equal(res.headers['transfer-encoding'], 'chunked');
  assert.deepEqual(JSON.parse(res.body).seen.url, '/chunked', 'the whole body arrived, de-chunked');
});

test('a proxy that is not listening gives an actionable error', async () => {
  const dead = await startSocks5Proxy();
  const deadPort = dead.port;
  await dead.close();

  await assert.rejects(
    proxiedRequest(plain.url('/'), { proxy: `socks5://127.0.0.1:${deadPort}`, body: '{}', timeoutMs: 3000 }),
    (err) => {
      assert.match(err.message, new RegExp(`socks5://127\\.0\\.0\\.1:${deadPort}`), 'the error names the proxy');
      assert.match(err.message, /cannot reach|ECONNREFUSED|timed out/);
      return true;
    }
  );
});

test('a destination the proxy refuses is reported with the SOCKS5 reason', async () => {
  // Port 1 on localhost: nothing listens there, so the proxy answers "refused".
  await assert.rejects(
    proxiedRequest('http://127.0.0.1:1/', { proxy: socks.label(), body: '{}', timeoutMs: 5000 }),
    /refused|unreachable|closed|timed out/i
  );
});

test('connectThroughProxy hands back a usable tunnel', async () => {
  const tunnel = await connectThroughProxy(socks.label(), { host: '127.0.0.1', port: plain.port, timeoutMs: 5000 });
  assert.equal(tunnel.empty, true, 'no bytes before we ask for anything');

  await tunnel.write(`GET /raw HTTP/1.1\r\nhost: 127.0.0.1:${plain.port}\r\nconnection: close\r\n\r\n`);
  const answered = await tunnel.waitUntil((b) => b.includes('\r\n\r\n'), { timeoutMs: 5000, what: 'a response' });
  assert.equal(answered, true);
  assert.match(tunnel.buffer.toString('latin1'), /^HTTP\/1\.1 200/);
  assert.equal(plain.requests.at(-1).url, '/raw');
  tunnel.destroy();
});

test('proxiedRequest refuses a proxy-less call and a non-http URL', async () => {
  await assert.rejects(proxiedRequest(plain.url('/'), { proxy: 'off' }), /needs a proxy/);
  await assert.rejects(proxiedRequest('ftp://example.com/x', { proxy: socks.label() }), /cannot send to/);
});
