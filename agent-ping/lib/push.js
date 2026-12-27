import crypto from 'node:crypto';
import { base64url, fromBase64url, clampText, originOf } from './util.js';
import { getConfig, updateConfig, saveSubscription, removeSubscription } from './store.js';

/*
 * Web Push (RFC 8030 / 8188 aes128gcm content coding / 8291 payload encryption)
 * implemented with node:crypto only, so there is no dependency to install.
 */

const CURVE = 'prime256v1';
const RECORD_SIZE = 4096;
const SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');

export function rawPublicKey(keyObject) {
  const der = keyObject.export({ type: 'spki', format: 'der' });
  return der.subarray(der.length - 65);
}

export function publicKeyFromRaw(raw) {
  if (raw.length !== 65 || raw[0] !== 0x04) throw new Error('Invalid P-256 public key');
  return crypto.createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}

/** Create (once) and return the VAPID keypair used to sign push messages. */
export function ensureVapid() {
  const cfg = getConfig();
  if (cfg.push.vapid.publicKey && cfg.push.vapid.privateKey) return cfg.push.vapid;
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: CURVE });
  const vapid = {
    publicKey: base64url(rawPublicKey(publicKey)),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  };
  updateConfig({ push: { vapid } });
  return getConfig().push.vapid;
}

function vapidAuthorization(endpoint) {
  const cfg = getConfig();
  const { publicKey, privateKey } = ensureVapid();
  const header = base64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = base64url(
    JSON.stringify({
      aud: originOf(endpoint),
      exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
      sub: cfg.push.subject || 'mailto:agent-ping@example.com',
    })
  );
  const signingInput = `${header}.${payload}`;
  const key = crypto.createPrivateKey({ key: fromBase64url(privateKey), format: 'der', type: 'pkcs8' });
  const signature = crypto.sign('sha256', Buffer.from(signingInput), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${signingInput}.${base64url(signature)}, k=${publicKey}`;
}

/** RFC 8291 payload encryption, returned as the full aes128gcm body. */
export function encryptPayload(payloadBuffer, uaPublicRaw, authSecret, salt = crypto.randomBytes(16)) {
  if (payloadBuffer.length > RECORD_SIZE - 103) throw new Error('Push payload too large');

  const eph = crypto.generateKeyPairSync('ec', { namedCurve: CURVE });
  const asPublic = rawPublicKey(eph.publicKey);
  const ecdhSecret = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: publicKeyFromRaw(uaPublicRaw) });

  const ikm = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      ecdhSecret,
      authSecret,
      Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublicRaw, asPublic]),
      32
    )
  );
  const cek = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      ikm,
      salt,
      Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), Buffer.from([0x01])]),
      16
    )
  );
  const nonce = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      ikm,
      salt,
      Buffer.concat([Buffer.from('Content-Encoding: nonce\0', 'utf8'), Buffer.from([0x01])]),
      12
    )
  );

  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.concat([payloadBuffer, Buffer.from([0x02])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(RECORD_SIZE, 0);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, ciphertext]);
}

/** Inverse of encryptPayload — used by the test suite to prove the crypto round-trips. */
export function decryptPayload(body, uaPrivateKey, authSecret) {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);

  const ecdhSecret = crypto.diffieHellman({
    privateKey: uaPrivateKey,
    publicKey: publicKeyFromRaw(Buffer.from(asPublic)),
  });
  const uaPublicRaw = rawPublicKey(crypto.createPublicKey(uaPrivateKey));
  const ikm = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      ecdhSecret,
      Buffer.from(authSecret),
      Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), Buffer.from(uaPublicRaw), Buffer.from(asPublic)]),
      32
    )
  );
  const cek = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      ikm,
      salt,
      Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), Buffer.from([0x01])]),
      16
    )
  );
  const nonce = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      ikm,
      salt,
      Buffer.concat([Buffer.from('Content-Encoding: nonce\0', 'utf8'), Buffer.from([0x01])]),
      12
    )
  );
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plaintext = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);
  // strip trailing record delimiter / padding
  let end = plaintext.length;
  while (end > 0 && plaintext[end - 1] === 0x00) end--;
  if (end > 0 && (plaintext[end - 1] === 0x01 || plaintext[end - 1] === 0x02)) end--;
  return { rs, asPublic: Buffer.from(asPublic), plaintext: plaintext.subarray(0, end) };
}

export function registerSubscription(subscription, label) {
  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
    throw new Error('Invalid push subscription');
  }
  return saveSubscription({
    endpoint: subscription.endpoint,
    keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth },
    label: clampText(label || new URL(subscription.endpoint).hostname, 60),
    created: new Date().toISOString(),
    lastError: null,
  });
}

export function unregisterSubscription(endpoint) {
  return removeSubscription(endpoint);
}

export function subscriptionCount() {
  return (getConfig().subscriptions || []).length;
}

/** Push to every registered phone/browser. Never throws. */
export async function sendWebPush(notification) {
  const subs = getConfig().subscriptions || [];
  if (!subs.length) throw new Error('No phone subscribed yet — open this app on your phone and enable notifications');

  const payload = Buffer.from(
    JSON.stringify({
      title: clampText(notification.title || 'Agent finished', 120),
      body: clampText(notification.body || '', 500),
      url: notification.url || '/',
      source: notification.source || 'agent',
      ts: Date.now(),
      tag: notification.eventId || 'agent-ping',
    }),
    'utf8'
  );

  let ok = 0;
  const errors = [];

  for (const sub of subs) {
    try {
      const res = await fetch(sub.endpoint, {
        method: 'POST',
        headers: {
          authorization: vapidAuthorization(sub.endpoint),
          'content-encoding': 'aes128gcm',
          'content-type': 'application/octet-stream',
          ttl: '86400',
          urgency: 'high',
        },
        body: encryptPayload(payload, fromBase64url(sub.keys.p256dh), fromBase64url(sub.keys.auth)),
        signal: AbortSignal.timeout(12000),
      });
      if (res.ok) {
        ok += 1;
      } else if (res.status === 404 || res.status === 410) {
        unregisterSubscription(sub.endpoint);
        errors.push(`subscription expired (${res.status}) — removed`);
      } else {
        const text = await res.text().catch(() => '');
        errors.push(`${res.status} ${clampText(text, 120)}`);
      }
    } catch (err) {
      const message = err?.message || String(err);
      errors.push(
        /fetch failed|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|certificate/i.test(message)
          ? 'cannot reach the push service (no outbound HTTPS?)'
          : clampText(message, 120)
      );
    }
  }

  if (!ok) throw new Error(`Push failed: ${errors.join('; ') || 'unknown error'}`);
  return `${ok} device${ok === 1 ? '' : 's'}`;
}
