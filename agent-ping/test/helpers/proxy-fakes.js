import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

/*
 * Fake proxies and targets for the proxy tests. These speak just enough of the
 * real protocols to prove lib/proxy.js does the right thing: a SOCKS5 server
 * (RFC 1928 greeting, optional user/pass auth, CONNECT with a domain address),
 * an HTTP proxy (CONNECT tunnels + absolute-form forwarding), and plain/HTTPS
 * targets that record what arrived.
 */

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function closer(server, sockets) {
  return async () => {
    for (const socket of sockets) {
      try {
        socket.destroy();
      } catch {
        /* already gone */
      }
    }
    await new Promise((resolve) => server.close(resolve));
  };
}

/** A SOCKS5 proxy. Records every CONNECT it is asked for. */
export async function startSocks5Proxy({ username = '', password = '' } = {}) {
  const connects = [];
  const sockets = [];
  const requiresAuth = Boolean(username);

  const server = net.createServer((client) => {
    sockets.push(client);
    let stage = 'greeting';
    let pending = Buffer.alloc(0);
    let upstream = null;
    const reply = (bytes) => {
      try {
        client.write(Buffer.from(bytes));
      } catch {
        /* client is gone */
      }
    };

    client.on('error', () => {});
    client.on('close', () => {
      if (upstream) upstream.destroy();
    });

    client.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);

      if (stage === 'greeting') {
        if (pending.length < 2) return;
        if (pending.length < 2 + pending[1]) return;
        const methods = [...pending.subarray(2, 2 + pending[1])];
        pending = pending.subarray(2 + pending[1]);
        if (requiresAuth) {
          if (!methods.includes(0x02)) {
            reply([0x05, 0xff]);
            return client.end();
          }
          reply([0x05, 0x02]);
          stage = 'auth';
        } else {
          reply([0x05, 0x00]);
          stage = 'connect';
        }
      }

      if (stage === 'auth') {
        if (pending.length < 2) return;
        const userLength = pending[1];
        if (pending.length < 3 + userLength) return;
        const user = pending.subarray(2, 2 + userLength).toString('utf8');
        const passLength = pending[2 + userLength];
        if (pending.length < 3 + userLength + passLength) return;
        const pass = pending.subarray(3 + userLength, 3 + userLength + passLength).toString('utf8');
        pending = pending.subarray(3 + userLength + passLength);
        if (user !== username || pass !== password) {
          reply([0x01, 0x01]);
          return client.end();
        }
        reply([0x01, 0x00]);
        stage = 'connect';
      }

      if (stage !== 'connect') return;
      if (pending.length < 5) return;

      const addressType = pending[3];
      let host;
      let tail;
      if (addressType === 0x01) {
        host = pending.subarray(4, 8).join('.');
        tail = pending.subarray(8);
      } else if (addressType === 0x03) {
        const length = pending[4];
        if (pending.length < 7 + length) return;
        host = pending.subarray(5, 5 + length).toString('utf8');
        tail = pending.subarray(5 + length);
      } else if (addressType === 0x04) {
        host = `ipv6:${pending.subarray(4, 20).toString('hex')}`;
        tail = pending.subarray(20);
      } else {
        reply([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
        return client.end();
      }
      if (tail.length < 2) return;

      const port = tail.readUInt16BE(0);
      pending = tail.subarray(2);
      stage = 'done';
      connects.push({ host, port });

      upstream = net.connect({ host, port }, () => {
        reply([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, (port >> 8) & 0xff, port & 0xff]);
        if (pending.length) upstream.write(pending);
        pending = Buffer.alloc(0);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on('error', () => {
        reply([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
        client.end();
      });
    });
  });

  await listen(server);
  return {
    port: server.address().port,
    label: () => `socks5://127.0.0.1:${server.address().port}`,
    connects,
    close: closer(server, sockets),
  };
}

/** An HTTP proxy: CONNECT for tunnels, absolute-form forwarding for plain http. */
export async function startHttpProxy() {
  const connects = [];
  const forwards = [];
  const sockets = [];

  const server = net.createServer((client) => {
    sockets.push(client);
    let pending = Buffer.alloc(0);
    let handled = false;
    let upstream = null;

    client.on('error', () => {});
    client.on('close', () => {
      if (upstream) upstream.destroy();
    });
    client.on('data', (chunk) => {
      if (handled) return;
      pending = Buffer.concat([pending, chunk]);

      // A real proxy answers a binary SOCKS5 greeting with 400 instead of waiting.
      if (!/^[a-z]/i.test(pending.toString('latin1', 0, 1))) {
        handled = true;
        try {
          client.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          client.end();
        } catch {
          /* client is gone */
        }
        return;
      }

      const end = pending.indexOf('\r\n\r\n');
      if (end < 0) return;

      const head = pending.subarray(0, end).toString('latin1');
      const rest = pending.subarray(end + 4);
      handled = true;
      const [requestLine, ...headerLines] = head.split('\r\n');
      const [method, target] = requestLine.split(' ');

      const bridge = (host, port, onOpen) => {
        upstream = net.connect({ host, port }, () => {
          onOpen();
          if (rest.length) upstream.write(rest);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on('error', () => {
          try {
            client.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
            client.end();
          } catch {
            /* client is gone */
          }
        });
      };

      if (method === 'CONNECT') {
        const [host, portText] = target.split(':');
        const port = Number(portText);
        connects.push({ host, port, headers: headerLines });
        return bridge(host, port, () => client.write('HTTP/1.1 200 Connection established\r\n\r\n'));
      }

      const url = new URL(target);
      forwards.push({ method, host: url.host, path: `${url.pathname}${url.search}`, headers: headerLines });
      return bridge(url.hostname, Number(url.port || 80), () => {
        const lines = [`${method} ${url.pathname}${url.search} HTTP/1.1`];
        for (const line of headerLines) if (!/^host:/i.test(line)) lines.push(line);
        lines.push(`host: ${url.host}`);
        upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      });
    });
  });

  await listen(server);
  return {
    port: server.address().port,
    url: () => `http://127.0.0.1:${server.address().port}`,
    connects,
    forwards,
    close: closer(server, sockets),
  };
}

/** An HTTP (or HTTPS) target that records what arrived and answers with JSON. */
export async function startTarget({ tls: useTls = false, status = 200, chunked = false, body: fixedBody } = {}) {
  const requests = [];
  let credentials = null;

  const handler = (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const payload = fixedBody ?? JSON.stringify({ seen: { method: req.method, url: req.url, body } });
      const headers = { 'content-type': 'application/json' };
      if (!chunked) headers['content-length'] = String(Buffer.byteLength(payload));
      res.writeHead(status, headers);
      if (chunked) {
        res.write(payload.slice(0, Math.max(1, payload.length >> 1)));
        res.end(payload.slice(Math.max(1, payload.length >> 1)));
      } else {
        res.end(payload);
      }
    });
  };

  let server;
  if (useTls) {
    credentials = await selfSignedCert();
    server = https.createServer({ key: credentials.key, cert: credentials.cert }, handler);
  } else {
    server = http.createServer(handler);
  }

  await listen(server);
  const port = server.address().port;
  return {
    port,
    url: (target = '/') => `${useTls ? 'https' : 'http'}://127.0.0.1:${port}${target}`,
    requests,
    close: closer(server, []),
  };
}

/** A throwaway self-signed certificate for 127.0.0.1, or null without openssl. */
let certCache;
export async function selfSignedCert() {
  if (certCache !== undefined) return certCache;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ping-cert-'));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  try {
    await new Promise((resolve, reject) => {
      execFile(
        'openssl',
        [
          'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
          '-keyout', key, '-out', cert, '-days', '1',
          '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
        ],
        (err) => (err ? reject(err) : resolve())
      );
    });
    certCache = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  } catch {
    certCache = null; // no openssl: the TLS tests skip themselves
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return certCache;
}

/** A TCP server that accepts connections and then says nothing. */
export async function startSilentServer() {
  const sockets = [];
  const server = net.createServer((client) => {
    sockets.push(client);
    client.on('error', () => {});
  });
  await listen(server);
  return {
    port: server.address().port,
    url: () => `socks5://127.0.0.1:${server.address().port}`,
    close: closer(server, sockets),
  };
}
