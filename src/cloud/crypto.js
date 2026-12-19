// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
/**
 * eufy cloud v6 ("Mega") `algo_ecdh` crypto — pure helpers, no I/O.
 *
 *  A. Key exchange: client_public_key = base64(IV(16) || AES-128-CBC(localKey, pubkeyHex)),
 *     signed with HMAC-SHA256(localKeyHex as UTF-8, `${ts}+${once}+${encPubKey}`). The server answers
 *     its public key wrapped the same way; ECDH(P-256) → shareKey = first 32 hex chars of the secret.
 *  B. Body: base64(IV(16) || AES-128-CBC-PKCS7(shareKey[:16 bytes], plaintext)); responses alike.
 *  C. x-signature = HMAC-SHA256(shareKeyHex as UTF-8, [ts, once, encBody].join('+')) hex.
 *  D. Login password: one-shot ECDH against the server's static P-256 key, AES-256-CBC with
 *     key = 32-byte secret, IV = secret[:16].
 */
import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHash,
  createHmac,
  randomBytes,
} from 'node:crypto';

export const P256 = 'prime256v1';

/** eufy_mega app bootstrap AES-128 key for the *.eufy.com key exchange. */
export const EUFY_MEGA_LOCAL_KEY_HEX = '2500a7d5617812f9d52515b2c8f20a3d';

/** Separate bootstrap key for the security-app-*.eufylife.com gateway (`/v3/openapi/oauth/key/exchange`). */
export const EUFYLIFE_LOCAL_KEY_HEX = '118c12c81e211149304bd70a0c071d01';

/** Server static P-256 public key (uncompressed) used to encrypt the login password. */
export const SERVER_STATIC_PUBLIC_KEY_HEX =
  '04c5c00c4f8d1197cc7c3167c52bf7acb054d722f0ef08dcd7e0883236e0d72a3868d9750cb47fa4619248f3d83f0f662671dadc6e2d31c2f41db0161651c7c076';

/** 32-hex random id (X-Key-Ident / X-Request-Once). */
export function genId() {
  return randomBytes(16).toString('hex');
}

/** Unix seconds as a string (X-Request-Ts). */
export function nowSec() {
  return Math.floor(Date.now() / 1000).toString();
}

/** @param {string} s */
export function md5Hex(s) {
  return createHash('md5').update(s, 'utf8').digest('hex');
}

/** gtoken header = md5(user_id). @param {string} userId */
export function gtoken(userId) {
  return md5Hex(userId);
}

/** @param {string} shareKeyHex */
function aesKey(shareKeyHex) {
  return Buffer.from(shareKeyHex, 'hex').subarray(0, 16);
}

/**
 * @param {string|Buffer} plaintext
 * @param {string} shareKeyHex
 * @param {Buffer} [iv] fixed IV (tests only)
 * @returns {string} base64(IV || ciphertext)
 */
export function encryptBody(plaintext, shareKeyHex, iv = randomBytes(16)) {
  const c = createCipheriv('aes-128-cbc', aesKey(shareKeyHex), iv);
  const ct = Buffer.concat([
    c.update(
      Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, 'utf8'),
    ),
    c.final(),
  ]);

  return Buffer.concat([iv, ct]).toString('base64');
}

/**
 * @param {string} b64
 * @param {string} shareKeyHex
 * @returns {Buffer}
 */
export function decryptBody(b64, shareKeyHex) {
  const raw = Buffer.from(b64, 'base64');
  const d = createDecipheriv(
    'aes-128-cbc',
    aesKey(shareKeyHex),
    raw.subarray(0, 16),
  );

  return Buffer.concat([d.update(raw.subarray(16)), d.final()]);
}

/**
 * @param {string} shareKeyHex
 * @param {string} ts
 * @param {string} once
 * @param {string} [encBodyB64]
 */
export function signRequest(shareKeyHex, ts, once, encBodyB64) {
  const parts = [ts, once];

  if (encBodyB64) parts.push(encBodyB64);

  return createHmac('sha256', Buffer.from(shareKeyHex.slice(0, 32), 'utf8'))
    .update(parts.join('+'), 'utf8')
    .digest('hex');
}

/**
 * Headers marking `encBody` as algo_ecdh-encrypted under `entry` and signing it.
 * @param {{ keyIdent: string, shareKey: string }} entry
 * @param {string} encBody
 * @param {{ ts?: string, once?: string }} [fixed] (tests only)
 */
export function signedHeaders(entry, encBody, fixed = {}) {
  const ts = fixed.ts ?? nowSec();
  const once = fixed.once ?? genId();

  return {
    'x-encryption-info': 'algo_ecdh',
    'x-key-ident': entry.keyIdent,
    'x-request-ts': ts,
    'x-request-once': once,
    'x-signature': signRequest(entry.shareKey, ts, once, encBody),
  };
}

/**
 * @typedef {{ keyIdent: string, shareKey: string, createdAt: number }} SessionKey
 * @typedef {{ ecdh: import('node:crypto').ECDH, localKey: Buffer, keyIdent: string,
 *   encryptedClientPublicKey: string, headers: Record<string,string> }} KeyExchangePrep
 */

/**
 * Build a key-exchange request.
 * @param {string} [localKeyHex]
 * @returns {KeyExchangePrep}
 */
export function prepareKeyExchange(localKeyHex = EUFY_MEGA_LOCAL_KEY_HEX) {
  const localKey = Buffer.from(localKeyHex, 'hex');
  const ecdh = createECDH(P256);

  ecdh.generateKeys();
  const pubHex = ecdh.getPublicKey('hex', 'uncompressed');
  const iv = randomBytes(16);
  const c = createCipheriv('aes-128-cbc', localKey, iv);
  const encryptedClientPublicKey = Buffer.concat([
    iv,
    c.update(pubHex, 'utf8'),
    c.final(),
  ]).toString('base64');
  const ts = nowSec();
  const once = genId();
  const keyIdent = genId();
  const sig = createHmac('sha256', Buffer.from(localKeyHex, 'utf8'))
    .update(`${ts}+${once}+${encryptedClientPublicKey}`, 'utf8')
    .digest('hex');

  return {
    ecdh,
    localKey,
    keyIdent,
    encryptedClientPublicKey,
    headers: {
      'x-encryption-info': 'algo_ecdh',
      'x-replay-info': 'replay',
      'x-key-ident': keyIdent,
      'x-request-ts': ts,
      'x-request-once': once,
      'x-signature': sig,
    },
  };
}

/**
 * Wrap a hex public key the way the key-exchange does (used by the server side in tests).
 * @param {string} pubHex
 * @param {string} localKeyHex
 */
export function wrapPublicKey(pubHex, localKeyHex = EUFY_MEGA_LOCAL_KEY_HEX) {
  const iv = randomBytes(16);
  const c = createCipheriv('aes-128-cbc', Buffer.from(localKeyHex, 'hex'), iv);

  return Buffer.concat([iv, c.update(pubHex, 'utf8'), c.final()]).toString(
    'base64',
  );
}

/**
 * Unwrap base64(IV || AES-128-CBC(localKey, hexString)).
 * @param {string} b64
 * @param {Buffer} localKey
 */
export function unwrapPublicKey(b64, localKey) {
  const blob = Buffer.from(b64, 'base64');
  const d = createDecipheriv('aes-128-cbc', localKey, blob.subarray(0, 16));

  return Buffer.concat([d.update(blob.subarray(16)), d.final()]).toString(
    'utf8',
  );
}

/**
 * @param {KeyExchangePrep} prep
 * @param {string} serverPublicKeyB64
 * @returns {SessionKey}
 */
export function finishKeyExchange(prep, serverPublicKeyB64) {
  const serverPubHex = unwrapPublicKey(serverPublicKeyB64, prep.localKey);
  const shared = prep.ecdh.computeSecret(Buffer.from(serverPubHex, 'hex'));

  return {
    keyIdent: prep.keyIdent,
    shareKey: shared.toString('hex').padStart(64, '0').slice(0, 32),
    createdAt: Date.now(),
  };
}

/**
 * Encrypt the login password against the server static key.
 * @param {string} password
 * @param {string} [serverPubHex]
 * @returns {{ clientPublicKeyHex: string, encryptedPassword: string }}
 */
export function encryptLoginPassword(
  password,
  serverPubHex = SERVER_STATIC_PUBLIC_KEY_HEX,
) {
  const ecdh = createECDH(P256);

  ecdh.generateKeys();
  const shared = ecdh.computeSecret(Buffer.from(serverPubHex, 'hex'));
  const c = createCipheriv('aes-256-cbc', shared, shared.subarray(0, 16));

  return {
    clientPublicKeyHex: ecdh.getPublicKey('hex', 'uncompressed'),
    encryptedPassword: Buffer.concat([
      c.update(password, 'utf8'),
      c.final(),
    ]).toString('base64'),
  };
}

/** Strip a token the gateway echoed back into an error message. @param {string} s */
export function withoutTokenEcho(s) {
  return String(s).replaceAll(
    /token\s*[=:]\s*"?[A-Za-z0-9._-]{8,}"?/gi,
    'token = <redacted>',
  );
}
