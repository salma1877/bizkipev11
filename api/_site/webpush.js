// Minimal Web Push sender (RFC 8030 + VAPID RFC 8292 + aes128gcm encryption RFC 8188/8291) using only Node's crypto.
const crypto = require('crypto');

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s || ''), 'base64url');

// Only real browser push services may be called, so this can never be turned into a way to reach other sites.
const ALLOWED_HOSTS = [/(^|\.)googleapis\.com$/, /(^|\.)mozilla\.com$/, /(^|\.)mozaws\.net$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];
function validEndpoint(endpoint) {
  try {
    const u = new URL(String(endpoint));
    return u.protocol === 'https:' && !u.username && !u.password && ALLOWED_HOSTS.some((re) => re.test(u.hostname));
  } catch (e) { return false; }
}

function vapidKeys() {
  const pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
  if (!pub || !priv) return null;
  const pubBuf = fromB64u(pub), privBuf = fromB64u(priv);
  if (pubBuf.length !== 65 || pubBuf[0] !== 4 || privBuf.length !== 32) return null;
  return { pub, pubBuf, privBuf };
}

function vapidHeader(endpoint, keys, subject) {
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }));
  const data = head + '.' + claims;
  const key = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: b64u(keys.privBuf), x: b64u(keys.pubBuf.subarray(1, 33)), y: b64u(keys.pubBuf.subarray(33, 65)) }, format: 'jwk' });
  const sig = crypto.sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' });
  return 'vapid t=' + data + '.' + b64u(sig) + ', k=' + keys.pub;
}

function encrypt(payload, p256dh, authSecret) {
  const uaPublic = fromB64u(p256dh), auth = fromB64u(authSecret);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4 || auth.length < 8) throw new Error('Bad subscription keys');
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(uaPublic);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secret, auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32));
  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const plain = Buffer.concat([Buffer.from(payload), Buffer.from([2])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

// Returns { ok, status, gone } where gone=true means the phone unsubscribed and the row should be deleted.
async function sendPush(sub, payloadObj) {
  const keys = vapidKeys();
  if (!keys) throw new Error('VAPID keys are not configured');
  if (!validEndpoint(sub.endpoint)) return { ok: false, status: 0, gone: true };
  const subject = process.env.VAPID_SUBJECT || 'mailto:salmachieng123@gmail.com';
  const body = encrypt(JSON.stringify(payloadObj), sub.p256dh, sub.auth);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(sub.endpoint, {
      method: 'POST', signal: ctl.signal, body,
      headers: { Authorization: vapidHeader(sub.endpoint, keys, subject), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'normal' }
    });
    return { ok: r.status >= 200 && r.status < 300, status: r.status, gone: r.status === 404 || r.status === 410 };
  } catch (e) {
    return { ok: false, status: 0, gone: false };
  } finally { clearTimeout(timer); }
}

module.exports = { sendPush, encrypt, vapidHeader, vapidKeys, validEndpoint };
