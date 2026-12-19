// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
//
// Per-session RSA key for the live start's `encryptkey`, and 1300 video frame unwrapping.

import {
  constants,
  generateKeyPairSync,
  privateDecrypt,
  createDecipheriv,
} from 'node:crypto';

/** @typedef {{ privateKey: import('node:crypto').KeyObject, modulusHex: string }} SessionRsa */

/** @returns {SessionRsa} */
export function generateSessionRsa() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 1024,
  });
  const n = /** @type {{ n: string }} */ (publicKey.export({ format: 'jwk' }))
    .n;

  return {
    privateKey,
    modulusHex: Buffer.from(n, 'base64url').toString('hex'),
  };
}

/**
 * PKCS#1 v1.5 unwrap via RSA_NO_PADDING + manual unpad (Node 20.11+ refuses PKCS1 privateDecrypt).
 * @param {SessionRsa|undefined} rsa
 * @param {Buffer} wrapped
 */
export function rsaUnwrap(rsa, wrapped) {
  if (!rsa) return undefined;
  try {
    const block = privateDecrypt(
      { key: rsa.privateKey, padding: constants.RSA_NO_PADDING },
      wrapped,
    );

    if (block[0] !== 0x00 || block[1] !== 0x02) return undefined;
    const sep = block.indexOf(0x00, 2);

    if (sep < 10) return undefined;

    return block.subarray(sep + 1);
  } catch {
    return undefined;
  }
}

/**
 * Unwrap a 1300 video frame body: `[len u32 LE]…` 22-byte header; when signCode > 0 and len ≥ 128,
 * bytes 22..150 are the RSA-wrapped AES key and the first 128 bytes at 151 are AES-ECB.
 * @param {SessionRsa|undefined} rsa
 * @param {Buffer} data
 * @param {number} signCode
 * @returns {Buffer|undefined}
 */
export function decodeVideoFrame(rsa, data, signCode) {
  if (data.length < 22) return undefined;
  const len = data.readUInt32LE(0);

  if (!(signCode > 0 && len >= 128)) return data.subarray(22, 22 + len);

  if (!rsa || data.length < 151) return undefined;
  const key = rsaUnwrap(rsa, data.subarray(22, 150));

  if (!key || key.length < 16) return undefined;
  const start = 151;

  try {
    const use256 = key.length >= 32;
    const d = createDecipheriv(
      use256 ? 'aes-256-ecb' : 'aes-128-ecb',
      key.subarray(0, use256 ? 32 : 16),
      null,
    );

    d.setAutoPadding(false);

    return Buffer.concat([
      d.update(data.subarray(start, start + 128)),
      d.final(),
      data.subarray(start + 128, start + len),
    ]);
  } catch {
    return undefined;
  }
}
