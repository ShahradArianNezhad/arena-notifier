import net from 'node:net';
import tls from 'node:tls';

/**
 * Proxy support for the traffic that needs it (ntfy by default).
 *
 * Zero dependencies like the rest of Agent Ping: SOCKS5 (RFC 1928, including
 * username/password auth) and HTTP CONNECT over `node:net`, then a hand-written
 * HTTP/1.1 request on the tunnel. Node's global fetch can only reach a proxy
 * through an undici `ProxyAgent`, and undici is not exposed as a builtin module
 * — using it would cost a dependency.
 *
 * Hostnames are handed to the proxy unresolved (SOCKS5 address type 0x03,
 * CONNECT host:port), so DNS happens on the proxy side. That is usually the
 * whole point of running one.
 */

const DEFAULT_TIMEOUT_MS = 12000;
const HEAD_END = '\r\n\r\n';
const CHUNK_END = '\r\n0\r\n\r\n';
const OFF_WORDS = new Set(['', 'off', 'none', 'no', 'nope', 'direct', 'disable', 'disabled', 'false', '0']);

const SOCKS5_REPLIES = {
  0x01: 'general SOCKS server failure',
  0x02: 'connection not allowed by ruleset',
  0x03: 'network unreachable',
  0x04: 'host unreachable',
  0x05: 'connection refused by the destination',
  0x06: 'TTL expired',
  0x07: 'command not supported',
  0x08: 'address type not supported',
};

/** Thrown when the peer on the proxy port answers like an HTTP proxy. */
class LooksLikeHttpProxy extends Error {}

/** Thrown when a phase ran out of time; tagged so callers can react to it. */
class ProxyTimeout extends Error {}

// A SOCKS5 server answers the greeting immediately, so don't wait long before
// deciding the port probably speaks HTTP instead.
const GREETING_TIMEOUT_MS = 4000;

/**
 * Normalise a proxy setting.
 * `''`/`off`/`direct` → null (send directly), `host:port` → SOCKS5 (the 1080/10808
 * convention), `socks5://`, `socks5h://`, `http://user:pass@host:port` → that.
 */
export function parseProxy(value) {
  // Idempotent: callers may hand back what they already parsed.
  if (value && typeof value === 'object' && value.kind && value.host) return value;

  const raw = String(value ?? '').trim();
  if (OFF_WORDS.has(raw.toLowerCase())) return null;

  const withScheme = /^[a-z0-9+.-]+:\/\//i.test(raw) ? raw : `socks5://${raw}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error(`cannot read proxy "${raw}" — use socks5://host:port, http://host:port or "off"`);
  }

  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  const kind = scheme.startsWith('socks') ? 'socks5' : scheme === 'http' || scheme === 'https' ? 'http' : null;
  if (!kind) {
    throw new Error(`unsupported proxy scheme "${url.protocol}" in "${raw}" — use socks5:// or http://`);
  }
  if (!url.hostname) throw new Error(`proxy "${raw}" has no host`);

  const port = Number(url.port || (kind === 'http' ? (scheme === 'https' ? 443 : 80) : 1080));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`proxy "${raw}" has no usable port`);

  return {
    kind,
    tlsToProxy: scheme === 'https' || scheme === 'socks5s',
    host: url.hostname,
    port,
    username: url.username ? decodeURIComponent(url.username) : '',
    password: url.password ? decodeURIComponent(url.password) : '',
    label: `${kind === 'http' ? scheme : 'socks5'}://${url.hostname}:${port}`,
  };
}

/* -------------------------------------------------------------------- socket */

/**
 * A socket plus the bytes read from it, so a handshake can consume exactly what it
 * needs and leave the rest of the stream (the tunneled payload) in the buffer.
 */
class Tunnel {
  constructor(socket, label) {
    this.socket = socket;
    this.label = label;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.failure = null;
    this.waker = null;

    this.onData = (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.wake();
    };
    this.onClose = () => {
      this.closed = true;
      this.wake();
    };
    this.onError = (err) => {
      this.failure = err;
      this.closed = true;
      this.wake();
    };
    socket.on('data', this.onData);
    socket.on('end', this.onClose);
    socket.on('close', this.onClose);
    socket.on('error', this.onError);
  }

  wake() {
    const wake = this.waker;
    this.waker = null;
    if (wake) wake();
  }

  get empty() {
    return this.buffer.length === 0;
  }

  /** Hand the socket over to something else (TLS): stop listening, keep the bytes. */
  detach() {
    this.socket.removeListener('data', this.onData);
    this.socket.removeListener('end', this.onClose);
    this.socket.removeListener('close', this.onClose);
    this.socket.removeListener('error', this.onError);
    this.waker = null;
  }

  consume(length) {
    const head = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return head;
  }

  write(data) {
    return new Promise((resolve, reject) => {
      this.socket.write(data, (err) => (err ? reject(new Error(`${this.label}: write failed (${err.message})`)) : resolve()));
    });
  }

  /** Resolve with `true` once `predicate(buffer)` holds, `false` if the socket closed first. */
  waitUntil(predicate, { timeoutMs = DEFAULT_TIMEOUT_MS, what = 'a response' } = {}) {
    return new Promise((resolve, reject) => {
      let timer = null;
      const finish = (fn, arg) => {
        if (timer) clearTimeout(timer);
        this.waker = null;
        fn(arg);
      };
      const check = () => {
        if (this.failure) {
          return finish(reject, new Error(`${this.label}: ${this.failure.message || this.failure.code || 'connection failed'}`));
        }
        let hit = false;
        try {
          hit = predicate(this.buffer);
        } catch (err) {
          return finish(reject, err);
        }
        if (hit) return finish(resolve, true);
        if (this.closed) return finish(resolve, false);
        this.waker = check;
        return undefined;
      };
      timer = setTimeout(() => {
        this.destroy();
        reject(new ProxyTimeout(`${this.label}: timed out after ${timeoutMs}ms waiting for ${what}`));
      }, timeoutMs);
      check();
    });
  }

  /** Read exactly `length` bytes, or throw. */
  async take(length, { timeoutMs, what }) {
    const ok = await this.waitUntil((buffer) => buffer.length >= length, { timeoutMs, what });
    if (!ok) throw new Error(`${this.label}: connection closed while waiting for ${what}`);
    return this.consume(length);
  }

  destroy() {
    try {
      this.socket.destroy();
    } catch {
      /* already gone */
    }
  }
}

function connectTcp(host, port, label, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    // Keep a no-op listener so an error between `connect` and the Tunnel being
    // constructed can never become an uncaught exception.
    socket.on('error', () => {});
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`${label}: connecting to ${host}:${port} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      socket.destroy();
      reject(new Error(`${label}: cannot reach ${host}:${port} (${err.code || err.message})`));
    });
  });
}

/* --------------------------------------------------------------------- socks5 */

async function socks5Connect(tunnel, proxy, target, timeoutMs) {
  const methods = proxy.username ? [0x00, 0x02] : [0x00];
  await tunnel.write(Buffer.from([0x05, methods.length, ...methods]));

  let answered;
  try {
    answered = await tunnel.waitUntil((b) => b.length >= 2, {
      timeoutMs: Math.min(timeoutMs, GREETING_TIMEOUT_MS),
      what: 'the SOCKS5 greeting',
    });
  } catch (err) {
    // Silence is not proof either way, but it is worth one try as an HTTP proxy.
    if (err instanceof ProxyTimeout) throw new LooksLikeHttpProxy(`${proxy.label}: ${err.message} — is this an HTTP proxy port?`);
    throw err;
  }
  if (!answered) {
    // Not a SOCKS5 server: it hung up on our binary greeting.
    throw new LooksLikeHttpProxy(`${proxy.label}: no SOCKS5 greeting (is this an HTTP proxy port?)`);
  }
  const greeting = tunnel.consume(2);
  if (greeting[0] !== 0x05) {
    throw new LooksLikeHttpProxy(
      `${proxy.label}: not a SOCKS5 server (answered "${greeting.toString('latin1')}…", expected version 0x05)`
    );
  }

  if (greeting[1] === 0xff) throw new Error(`${proxy.label}: the proxy refused our auth methods`);
  if (greeting[1] === 0x02) {
    if (!proxy.username) throw new Error(`${proxy.label}: the proxy wants a username/password`);
    const user = Buffer.from(proxy.username, 'utf8');
    const pass = Buffer.from(proxy.password || '', 'utf8');
    await tunnel.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
    const auth = await tunnel.take(2, { timeoutMs, what: 'the SOCKS5 auth reply' });
    if (auth[1] !== 0x00) throw new Error(`${proxy.label}: SOCKS5 authentication failed`);
  } else if (greeting[1] !== 0x00) {
    throw new Error(`${proxy.label}: unsupported SOCKS5 auth method 0x${greeting[1].toString(16)}`);
  }

  // Address type 0x03 (domain name) so the proxy does the DNS lookup, not us.
  const host = Buffer.from(target.host, 'utf8');
  await tunnel.write(
    Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]),
      host,
      Buffer.from([(target.port >> 8) & 0xff, target.port & 0xff]),
    ])
  );

  const reply = await tunnel.take(4, { timeoutMs, what: 'the SOCKS5 connect reply' });
  if (reply[1] !== 0x00) {
    const reason = SOCKS5_REPLIES[reply[1]] || `code 0x${reply[1].toString(16)}`;
    throw new Error(`${proxy.label}: cannot reach ${target.host}:${target.port} through the proxy (${reason})`);
  }

  // Skip the bound address the proxy reports; anything after it is payload.
  const addressType = reply[3];
  if (addressType === 0x01) await tunnel.take(4, { timeoutMs, what: 'the bound IPv4 address' });
  else if (addressType === 0x04) await tunnel.take(16, { timeoutMs, what: 'the bound IPv6 address' });
  else if (addressType === 0x03) {
    const length = (await tunnel.take(1, { timeoutMs, what: 'the bound host length' }))[0];
    await tunnel.take(length, { timeoutMs, what: 'the bound host name' });
  } else {
    throw new Error(`${proxy.label}: unknown SOCKS5 address type 0x${addressType.toString(16)}`);
  }
  await tunnel.take(2, { timeoutMs, what: 'the bound port' });
}

/* ---------------------------------------------------------------- http tunnel */

async function httpConnect(tunnel, proxy, target, timeoutMs) {
  const authority = `${target.host}:${target.port}`;
  const lines = [`CONNECT ${authority} HTTP/1.1`, `host: ${authority}`];
  if (proxy.username) {
    const credentials = Buffer.from(`${proxy.username}:${proxy.password || ''}`, 'utf8').toString('base64');
    lines.push(`proxy-authorization: Basic ${credentials}`);
  }
  await tunnel.write(`${lines.join('\r\n')}\r\n\r\n`);

  const answered = await tunnel.waitUntil((b) => b.includes(HEAD_END), {
    timeoutMs,
    what: 'the CONNECT answer',
  });
  if (!answered) throw new Error(`${proxy.label}: connection closed during CONNECT ${authority}`);

  const headEnd = tunnel.buffer.indexOf(HEAD_END);
  const head = tunnel.consume(headEnd).toString('latin1');
  tunnel.consume(HEAD_END.length);
  const status = Number((head.match(/^HTTP\/1\.\d\s+(\d{3})/i) || [])[1] || 0);
  if (status < 200 || status > 299) {
    throw new Error(`${proxy.label}: CONNECT ${authority} failed (${head.split('\r\n')[0] || 'no status line'})`);
  }
}

/**
 * Open a tunnel to `host:port` through the proxy. The returned Tunnel still owns
 * the socket; `upgradeToTls` turns it into a TLS tunnel when the target is https.
 */
export async function connectThroughProxy(proxySpec, { host, port, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const proxy = typeof proxySpec === 'string' ? parseProxy(proxySpec) : proxySpec;
  if (!proxy) throw new Error('connectThroughProxy needs a proxy, got none');
  const target = { host, port: Number(port) };

  const open = async (spec) => {
    const socket = await connectTcp(spec.host, spec.port, spec.label, timeoutMs);
    const tunnel = new Tunnel(socket, spec.label);
    try {
      if (spec.kind === 'socks5') await socks5Connect(tunnel, spec, target, timeoutMs);
      else await httpConnect(tunnel, spec, target, timeoutMs);
    } catch (err) {
      tunnel.destroy();
      throw err;
    }
    return tunnel;
  };

  try {
    return await open(proxy);
  } catch (err) {
    // A proxy port that speaks HTTP instead of SOCKS5 (10808 vs 10809 mix-ups are
    // common) is worth one retry instead of a confusing handshake error.
    if (!(err instanceof LooksLikeHttpProxy) || proxy.kind !== 'socks5') throw err;
    const detected = { ...proxy, kind: 'http', label: `http://${proxy.host}:${proxy.port}` };
    try {
      return await open(detected);
    } catch (retryErr) {
      throw new Error(`${err.message}; also tried it as an HTTP proxy: ${retryErr.message}`);
    }
  }
}

/** Wrap an established tunnel in TLS (the https target case). */
export function upgradeToTls(tunnel, servername, { insecure = false, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!tunnel.empty) {
    tunnel.destroy();
    throw new Error(`${tunnel.label}: the proxy sent ${tunnel.buffer.length} unexpected bytes before TLS`);
  }
  tunnel.detach();

  return new Promise((resolve, reject) => {
    let secure;
    let settled = false;
    const fail = (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        secure.destroy();
      } catch {
        /* already gone */
      }
      reject(new Error(message));
    };
    const timer = setTimeout(
      () => fail(`${tunnel.label}: TLS handshake with ${servername} timed out after ${timeoutMs}ms`),
      timeoutMs
    );
    secure = tls.connect({ socket: tunnel.socket, servername, rejectUnauthorized: !insecure }, () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(new Tunnel(secure, `${tunnel.label} → tls:${servername}`));
    });
    secure.on('error', (err) => fail(`${tunnel.label}: TLS to ${servername} failed (${err.code || err.message})`));
  });
}

/* -------------------------------------------------------------------- http/1.1 */

function buildRequest({ method, target, headers, body, absolute }) {
  const payload = body == null ? '' : String(body);
  const requestTarget = absolute ? target.href : `${target.pathname || '/'}${target.search || ''}`;
  const skip = new Set(['host', 'content-length', 'connection', 'accept-encoding', 'proxy-connection']);
  const seen = new Set();
  const lines = [`${String(method).toUpperCase()} ${requestTarget} HTTP/1.1`, `host: ${target.host}`];

  for (const [name, value] of Object.entries(headers || {})) {
    const key = String(name).toLowerCase().trim();
    if (!key || skip.has(key) || value == null) continue;
    seen.add(key);
    lines.push(`${key}: ${String(value).replace(/[\r\n]+/g, ' ')}`);
  }
  if (payload) lines.push(`content-length: ${Buffer.byteLength(payload)}`);
  if (!seen.has('accept')) lines.push('accept: */*');
  if (!seen.has('user-agent')) lines.push('user-agent: agent-ping/1.0');
  lines.push('connection: close');

  return `${lines.join('\r\n')}\r\n\r\n${payload}`;
}

function dechunk(buffer) {
  const parts = [];
  let at = 0;
  for (;;) {
    const lineEnd = buffer.indexOf('\r\n', at);
    if (lineEnd < 0) break;
    const size = Number.parseInt(buffer.toString('latin1', at, lineEnd).split(';')[0].trim(), 16);
    if (!Number.isFinite(size) || size < 0) break;
    at = lineEnd + 2;
    if (size === 0) break;
    parts.push(buffer.subarray(at, at + size));
    at += size + 2;
  }
  return Buffer.concat(parts);
}

async function readResponse(tunnel, origin, timeoutMs) {
  const gotHead = await tunnel.waitUntil((b) => b.includes(HEAD_END), {
    timeoutMs,
    what: `the response headers from ${origin}`,
  });
  if (!gotHead) throw new Error(`${tunnel.label}: ${origin} closed the connection without answering`);

  const headEnd = tunnel.buffer.indexOf(HEAD_END);
  const headText = tunnel.consume(headEnd).toString('latin1');
  tunnel.consume(HEAD_END.length);

  const lines = headText.split('\r\n');
  const match = (lines[0] || '').match(/^HTTP\/1\.\d\s+(\d{3})(?:\s+(.*))?$/i);
  if (!match) throw new Error(`${tunnel.label}: ${origin} answered "${(lines[0] || '').slice(0, 60)}", which is not HTTP`);
  const status = Number(match[1]);
  const headers = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }

  let body;
  if (/chunked/i.test(headers['transfer-encoding'] || '')) {
    const gotEnd = await tunnel.waitUntil((b) => b.includes(CHUNK_END), {
      timeoutMs,
      what: `the chunked body from ${origin}`,
    });
    if (!gotEnd) throw new Error(`${tunnel.label}: ${origin} closed the connection mid-body`);
    body = dechunk(tunnel.consume(tunnel.buffer.indexOf(CHUNK_END) + CHUNK_END.length));
  } else if (headers['content-length'] !== undefined) {
    const length = Number(headers['content-length']) || 0;
    const gotBody = await tunnel.waitUntil((b) => b.length >= length, {
      timeoutMs,
      what: `the response body from ${origin}`,
    });
    if (!gotBody) throw new Error(`${tunnel.label}: ${origin} closed the connection mid-body`);
    body = tunnel.consume(length);
  } else {
    // No framing: read until the socket closes (we asked for `connection: close`).
    await tunnel.waitUntil(() => false, { timeoutMs, what: `${origin} to close the connection` });
    body = tunnel.consume(tunnel.buffer.length);
  }

  return { ok: status >= 200 && status < 300, status, statusText: match[2] || '', headers, body: body.toString('utf8') };
}

/**
 * One HTTP request through a proxy. Returns `{ ok, status, statusText, headers, body }`
 * — the bits the channels use, shaped like the `fetch` wrapper in channels.js.
 */
export async function proxiedRequest(url, options = {}) {
  const { method = 'POST', headers = {}, body = '', proxy, timeoutMs = DEFAULT_TIMEOUT_MS, insecure = false } = options;
  const spec = parseProxy(proxy);
  if (!spec) throw new Error(`proxiedRequest needs a proxy, got "${proxy ?? ''}"`);

  const target = new URL(url);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error(`${spec.label}: cannot send to a "${target.protocol || 'unknown'}" URL`);
  }
  const host = target.hostname;
  const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
  const origin = `${host}:${port}`;
  const deadline = Date.now() + timeoutMs;
  const left = () => Math.max(250, deadline - Date.now());

  // A plain http:// target through an http:// proxy is forwarded in absolute form
  // (no tunnel); everything else is SOCKS5/CONNECT, plus TLS when the target is https.
  const absoluteForm = spec.kind === 'http' && target.protocol === 'http:';

  let tunnel = null;
  try {
    if (absoluteForm) {
      const socket = await connectTcp(spec.host, spec.port, spec.label, left());
      tunnel = new Tunnel(socket, `${spec.label} → ${origin}`);
    } else {
      tunnel = await connectThroughProxy(spec, { host, port, timeoutMs: left() });
      if (target.protocol === 'https:') tunnel = await upgradeToTls(tunnel, host, { insecure, timeoutMs: left() });
    }
    await tunnel.write(buildRequest({ method, target, headers, body, absolute: absoluteForm }));
    return await readResponse(tunnel, origin, left());
  } catch (err) {
    const message = String(err?.message || err);
    throw new Error(message.includes(spec.label) ? message : `${spec.label}: ${message}`);
  } finally {
    if (tunnel) tunnel.destroy();
  }
}
