// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
/**
 * Wire formats of inbound media frames and the per-stream media cipher.
 *
 * `CMD_VIDEO_FRAME` (1300) payload (after the 16-byte "XZYH" P2P data header):
 * ```
 * [0x00] u32 LE  payloadLength   bytes of video THIS frame carries (a split unit declares its share)
 * [0x04] u8      flags           bit0 = keyframe
 * [0x05] u8      streamType
 * [0x06] u16 LE  sequence        repeated on every frame of one access unit
 * [0x08] u16 LE  fps
 * [0x0a] s16 LE  width
 * [0x0c] s16 LE  height
 * [0x0e] u32 LE  timestamp       camera clock, ms
 * [0x12] 4 bytes (unused/zero)
 * --- plaintext (signCode 0): [0x16 : 0x16+len] Annex-B
 * --- encrypted (signCode > 0 and len >= 128):
 * [0x16:0x96] 128 B  RSA-1024 PKCS#1 v1.5 wrapped AES media key (wrapped for the `encryptkey` modulus
 *                    we sent in the live-start JSON)
 * [0x96]      1 B    (skipped)
 * [0x97 : 0x97+len]  video; the FIRST 128 bytes are AES-ECB (no padding) under the media key
 *                    (AES-128 for a 16-byte key, AES-256 for 32), the rest is cleartext.
 * ```
 * `CMD_AUDIO_FRAME` (1301) payload: 16-byte header `[0] u32 LE len · [5] u8 codec (0 aac-lc, 2 g711a,
 * 7 aac-eld) · …` then the audio (AAC-LC arrives as ADTS).
 *
 * @module media/frames
 */
import {
  constants,
  createDecipheriv,
  generateKeyPairSync,
  privateDecrypt,
} from 'node:crypto';

import { beginsWithStartCode, hasIdr, sniffCodec } from './annexb.js';

export const CMD_VIDEO_FRAME = 1300;
export const CMD_AUDIO_FRAME = 1301;
export const VIDEO_HEADER_LEN = 0x16;
export const AUDIO_HEADER_LEN = 0x10;
export const AUDIO_TYPE_OFFSET = 0x05;
export const AUDIO_CODECS = Object.freeze({
  0: 'aac-lc',
  2: 'g711a',
  7: 'aac-eld',
});
const RSA_BLOCK = 128;
const ENC_BODY_OFFSET = VIDEO_HEADER_LEN + RSA_BLOCK + 1; // 151

/** Size a camera fills a 1300 frame to before continuing an access unit in the next one. */
export const STATION_CHUNK_BYTES = 64000;
const SPLIT_UNIT_STAMP_SPREAD_MS = 100;

/**
 * @typedef {{ payloadLength: number, flags: number, keyframe: boolean, streamType: number, sequence: number,
 *   fps: number, width: number, height: number, timestamp: number }} VideoFrameHeader
 */

/** @param {Buffer|undefined} p @returns {VideoFrameHeader|undefined} */
export function parseVideoFrameHeader(p) {
  if (!p || p.length < VIDEO_HEADER_LEN) return undefined;
  const flags = p[4];

  return {
    payloadLength: p.readUInt32LE(0),
    flags,
    keyframe: (flags & 1) === 1,
    streamType: p[5],
    sequence: p.readUInt16LE(6),
    fps: p.readUInt16LE(8),
    width: p.readInt16LE(0x0a),
    height: p.readInt16LE(0x0c),
    timestamp: p.readUInt32LE(0x0e),
  };
}

/**
 * The per-session RSA-1024 key pair whose modulus goes into the live-start JSON as `encryptkey`; the
 * camera wraps each keyframe's AES media key for it.
 *
 * Unwrap uses RSA_NO_PADDING + a manual PKCS#1 v1.5 type-2 unpad: Node 20/22 refuse
 * `RSA_PKCS1_PADDING` private decryption (CVE-2023-46809 mitigation), which the reference worked
 * around by requiring Node >= 24.5.
 */
export class MediaKeyPair {
  constructor() {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 1024,
    });

    this.privateKey = privateKey;
    const jwk = /** @type {{n:string}} */ (publicKey.export({ format: 'jwk' }));

    /** 256 lowercase hex chars (128-byte modulus). */
    this.modulusHex = Buffer.from(jwk.n, 'base64url').toString('hex');
    this.publicKey = publicKey;
    /** @type {Buffer|undefined} */ this._lastWrapped = undefined;
    /** @type {Buffer|undefined} */ this._lastKey = undefined;
  }

  /**
   * Unwrap a 128-byte RSA block into the AES media key (16 or 32 bytes), cached by the wrapped bytes.
   * @param {Buffer} wrapped @returns {Buffer|undefined}
   */
  unwrap(wrapped) {
    if (this._lastWrapped && this._lastWrapped.equals(wrapped))
      return this._lastKey;
    let em;

    try {
      em = privateDecrypt(
        { key: this.privateKey, padding: constants.RSA_NO_PADDING },
        wrapped,
      );
    } catch {
      return undefined;
    }

    const key = pkcs1v15Unpad(em);

    if (!key || (key.length !== 16 && key.length !== 32)) return undefined;
    this._lastWrapped = Buffer.from(wrapped);
    this._lastKey = key;

    return key;
  }
}

/** PKCS#1 v1.5 type 2: 00 02 PS(>=8 nonzero) 00 M. @param {Buffer} em */
export function pkcs1v15Unpad(em) {
  if (em.length < 11 || em[0] !== 0x00 || em[1] !== 0x02) return undefined;
  const sep = em.indexOf(0x00, 2);

  if (sep < 10) return undefined;

  return Buffer.from(em.subarray(sep + 1));
}

/**
 * Decode one 1300 payload into Annex-B bytes (header stripped, head decrypted when sealed).
 * `signCode` comes from the P2P data header; when unknown (`undefined`) the frame is treated as
 * plaintext if a start code follows the header, otherwise as sealed.
 * @param {Buffer|undefined} data @param {number|null|undefined} signCode @param {MediaKeyPair|undefined} keys
 * @returns {Buffer|undefined}
 */
export function decodeVideoPayload(data, signCode, keys) {
  if (!data || data.length < VIDEO_HEADER_LEN) return undefined;
  const len = data.readUInt32LE(0);
  const plainBody = data.subarray(VIDEO_HEADER_LEN, VIDEO_HEADER_LEN + len);
  const sealed =
    len >= RSA_BLOCK &&
    (signCode === undefined || signCode === null
      ? !beginsWithStartCode(plainBody)
      : signCode > 0);

  if (!sealed) return plainBody.length ? plainBody : undefined;
  const opened = openSealed(data, len, keys);

  // A frame flagged sealed whose body is in fact plain Annex-B (reference fallback).
  return opened ?? (beginsWithStartCode(plainBody) ? plainBody : undefined);
}

/** @param {Buffer} data @param {number} len @param {MediaKeyPair|undefined} keys */
function openSealed(data, len, keys) {
  if (!keys || data.length < ENC_BODY_OFFSET) return undefined;
  const aesKey = keys.unwrap(
    data.subarray(VIDEO_HEADER_LEN, VIDEO_HEADER_LEN + RSA_BLOCK),
  );

  if (!aesKey) return undefined;
  const head = data.subarray(ENC_BODY_OFFSET, ENC_BODY_OFFSET + RSA_BLOCK);
  const tail = data.subarray(
    ENC_BODY_OFFSET + RSA_BLOCK,
    ENC_BODY_OFFSET + len,
  );

  if (head.length < RSA_BLOCK) return undefined;
  try {
    const d = createDecipheriv(
      aesKey.length === 32 ? 'aes-256-ecb' : 'aes-128-ecb',
      aesKey,
      null,
    );

    d.setAutoPadding(false);

    return Buffer.concat([d.update(head), d.final(), tail]);
  } catch {
    return undefined;
  }
}

/**
 * Parse a 1301 payload. AAC-LC without an ADTS header is not expected (the camera sends ADTS) but is
 * returned with `adts: false` so the caller can wrap it.
 * @param {Buffer|undefined} data
 * @returns {{ codec: string|undefined, codecId: number, payload: Buffer }|undefined}
 */
export function parseAudioFrame(data) {
  if (!data || data.length <= AUDIO_HEADER_LEN) return undefined;
  const codecId = data[AUDIO_TYPE_OFFSET];
  const declared = data.readUInt32LE(0);
  const end =
    declared > 0 && AUDIO_HEADER_LEN + declared <= data.length
      ? AUDIO_HEADER_LEN + declared
      : data.length;

  return {
    codec: AUDIO_CODECS[codecId],
    codecId,
    payload: data.subarray(AUDIO_HEADER_LEN, end),
  };
}

/**
 * @typedef {{ timestamp: number, keyframe: boolean, width: number, height: number, fps: number, sequence: number, data: Buffer }} AccessUnit
 */

/**
 * Rebuilds an access unit the camera split over several 1300 frames: every frame of a split unit declares
 * exactly {@link STATION_CHUNK_BYTES}, repeats the unit's sequence, and (after the first) does not begin
 * with a start code; the last frame is shorter. A unit whose tail never arrives is dropped, not emitted short.
 */
export class AccessUnitAssembler {
  /** @param {(drop:{carried:number,chunks:number,count:number})=>void} [onDropped] @param {number} [chunkBytes] */
  constructor(onDropped, chunkBytes = STATION_CHUNK_BYTES) {
    this.onDropped = onDropped;
    this.chunkBytes = chunkBytes;
    /** @type {{header: VideoFrameHeader, chunks: Buffer[], carried: number}|undefined} */
    this.open = undefined;
    this.dropped = 0;
  }

  /**
   * @param {Buffer} payload raw 1300 payload
   * @param {(p: Buffer) => Buffer|undefined} decode
   * @returns {AccessUnit[]}
   */
  push(payload, decode) {
    const header = parseVideoFrameHeader(payload);
    const body = header && decode(payload);

    if (!header || !body || !body.length) {
      this.discard();

      return [];
    }

    const full = header.payloadLength === this.chunkBytes;
    const open = this.open;

    if (open && sameUnit(open.header, header) && !beginsWithStartCode(body)) {
      open.chunks.push(body);
      open.carried += body.length;

      if (full) return [];
      this.open = undefined;

      return [unitOf(open.header, Buffer.concat(open.chunks))];
    }

    this.discard();

    if (!beginsWithStartCode(body)) return [];

    if (full) {
      this.open = { header, chunks: [body], carried: body.length };

      return [];
    }

    return [unitOf(header, body)];
  }

  discard() {
    const open = this.open;

    if (!open) return;
    this.open = undefined;
    this.dropped++;
    this.onDropped?.({
      carried: open.carried,
      chunks: open.chunks.length,
      count: this.dropped,
    });
  }
}

function sameUnit(a, b) {
  return (
    b.sequence === a.sequence &&
    (b.timestamp - a.timestamp) >>> 0 <= SPLIT_UNIT_STAMP_SPREAD_MS
  );
}

/** @param {VideoFrameHeader} h @param {Buffer} data @returns {AccessUnit} */
function unitOf(h, data) {
  const codec = h.keyframe ? undefined : sniffCodec(data);

  return {
    timestamp: h.timestamp,
    keyframe: h.keyframe || (codec !== undefined && hasIdr(data, codec)),
    width: h.width,
    height: h.height,
    fps: h.fps,
    sequence: h.sequence,
    data,
  };
}
