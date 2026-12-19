// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
/**
 * Google MCS / Android check-in messages, encoded and decoded with protobufjs from `gcm.proto`
 * (a subset of Chromium's mcs.proto + checkin.proto), plus MCS stream framing.
 */
import { fileURLToPath } from 'node:url';

import protobuf from 'protobufjs';

const root = protobuf.loadSync(
  fileURLToPath(new URL('gcm.proto', import.meta.url)),
);

/** protobufjs message types, by name (also used by tests to build fixtures). */
export const types = Object.freeze({
  HeartbeatPing: root.lookupType('gcm.HeartbeatPing'),
  HeartbeatAck: root.lookupType('gcm.HeartbeatAck'),
  LoginRequest: root.lookupType('gcm.LoginRequest'),
  LoginResponse: root.lookupType('gcm.LoginResponse'),
  StreamErrorStanza: root.lookupType('gcm.StreamErrorStanza'),
  DataMessageStanza: root.lookupType('gcm.DataMessageStanza'),
  AndroidCheckinRequest: root.lookupType('gcm.AndroidCheckinRequest'),
  AndroidCheckinResponse: root.lookupType('gcm.AndroidCheckinResponse'),
});

/** 64-bit integers come out as decimal strings, bytes as Buffer, unset fields are omitted. */
const TO_OBJECT = Object.freeze({ longs: String, enums: Number });

/**
 * @param {protobuf.Type} type
 * @param {Record<string, unknown>} obj
 * @returns {Buffer}
 */
export function encode(type, obj) {
  return Buffer.from(type.encode(type.fromObject(obj)).finish());
}

/**
 * @param {protobuf.Type} type
 * @param {Uint8Array} buf
 * @returns {Record<string, any>}
 */
export function decode(type, buf) {
  return type.toObject(type.decode(buf), TO_OBJECT);
}

// ───────────────────────────── MCS (mtalk) messages ─────────────────────────────

/** MCS frame tags (byte preceding each framed protobuf on the MCS socket). */
export const MCS_TAG = Object.freeze({
  HeartbeatPing: 0,
  HeartbeatAck: 1,
  LoginRequest: 2,
  LoginResponse: 3,
  Close: 4,
  IqStanza: 7,
  DataMessageStanza: 8,
  StreamErrorStanza: 10,
});

export const MCS_VERSION = 41;

/**
 * mcs_proto.LoginRequest.
 * @param {{ androidId: string, securityToken: string, persistentIds?: string[] }} p
 */
export function encodeLoginRequest({
  androidId,
  securityToken,
  persistentIds = [],
}) {
  return encode(types.LoginRequest, {
    id: 'chrome-63.0.3234.0',
    domain: 'mcs.android.com',
    user: androidId,
    resource: androidId,
    authToken: securityToken,
    deviceId: `android-${BigInt(androidId).toString(16)}`,
    setting: [{ name: 'new_vc', value: '1' }],
    receivedPersistentId: persistentIds,
    adaptiveHeartbeat: false,
    useRmq2: true,
    authService: 2, // ANDROID_ID
    networkType: 1,
  });
}

/** @param {Buffer} buf */
export function decodeLoginResponse(buf) {
  const r = decode(types.LoginResponse, buf);

  return {
    id: r.id,
    jid: r.jid,
    error: r.error && {
      code: r.error.code,
      message: r.error.message,
      type: r.error.type,
    },
    streamId: r.streamId,
    lastStreamIdReceived: r.lastStreamIdReceived,
  };
}

/** HeartbeatPing / HeartbeatAck share a layout. @param {{ streamId?: number, lastStreamIdReceived?: number }} [p] */
export function encodeHeartbeat(p = {}) {
  return encode(types.HeartbeatPing, p);
}

/** @param {Buffer} buf */
export function decodeHeartbeat(buf) {
  const r = decode(types.HeartbeatPing, buf);

  return { streamId: r.streamId, lastStreamIdReceived: r.lastStreamIdReceived };
}

/**
 * @typedef {object} DataMessage
 * @property {string} [id]
 * @property {string} [from]
 * @property {string} [to]
 * @property {string} [category]
 * @property {string} [token]
 * @property {{ key: string, value: string }[]} appData
 * @property {string} [persistentId]
 * @property {number} [streamId]
 * @property {number} [lastStreamIdReceived]
 * @property {number} [ttl]
 * @property {string} [sent]  epoch ms as decimal string
 * @property {Buffer} [rawData]
 */

/**
 * mcs_proto.DataMessageStanza (fields used by FCM data pushes).
 * @param {Buffer} buf
 * @returns {DataMessage}
 */
export function decodeDataMessageStanza(buf) {
  const r = decode(types.DataMessageStanza, buf);
  /** @type {{ key?: string, value?: string }[]} */
  const appData = r.appData ?? [];

  return {
    id: r.id,
    from: r.from,
    to: r.to,
    category: r.category,
    token: r.token,
    appData: appData.map((kv) => ({
      key: kv.key ?? '',
      value: kv.value ?? '',
    })),
    persistentId: r.persistentId,
    streamId: r.streamId,
    lastStreamIdReceived: r.lastStreamIdReceived,
    ttl: r.ttl,
    sent: r.sent,
    rawData: r.rawData ? Buffer.from(r.rawData) : undefined,
  };
}

/** @param {Buffer} buf */
export function decodeStreamError(buf) {
  const r = decode(types.StreamErrorStanza, buf);

  return { type: r.type, text: r.text };
}

/**
 * Frame an MCS message: `[version]? [tag] [varint len] [proto]`.
 * @param {number} tag @param {Buffer} body @param {boolean} [withVersion]
 */
export function frameMcs(tag, body, withVersion = false) {
  const head = withVersion
    ? Buffer.from([MCS_VERSION, tag])
    : Buffer.from([tag]);
  const size = protobuf.Writer.create().uint32(body.length).finish();

  return Buffer.concat([head, size, body]);
}

/** Longest varint a uint32 length can take. */
const MAX_VARINT32 = 5;

/**
 * Read the frame-size varint at `offset`. Returns null while the buffer ends inside it.
 * @param {Buffer} buf @param {number} offset
 * @returns {{ value: number, length: number } | null}
 */
function readSize(buf, offset) {
  const end = Math.min(buf.length, offset + MAX_VARINT32);
  let last = offset;

  while (last < end && (buf[last] & 0x80) !== 0) last++;

  if (last === end) {
    if (end - offset >= MAX_VARINT32) throw new Error('MCS: bad frame size');

    return null;
  }

  const reader = protobuf.Reader.create(buf.subarray(offset, last + 1));

  return { value: reader.uint32(), length: reader.pos };
}

/**
 * Incremental MCS stream parser. The server's first frame carries the version byte; afterwards each
 * frame is `[tag][varint size][bytes]`. Chunks may split anywhere.
 */
export class McsFrameParser {
  /** @param {(tag: number, body: Buffer) => void} onFrame */
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.reset();
  }
  reset() {
    this.buf = Buffer.alloc(0);
    this.needVersion = true;
    /** @type {number|undefined} */
    this.version = undefined;
  }
  /** @param {Buffer} chunk */
  push(chunk) {
    this.buf = this.buf.length > 0 ? Buffer.concat([this.buf, chunk]) : chunk;

    if (this.needVersion && !this.readVersion()) return;
    while (this.readFrame()) {
      /* keep going while whole frames are buffered */
    }
  }
  /** Consume the leading version byte. @returns {boolean} false while not yet received */
  readVersion() {
    if (this.buf.length === 0) return false;
    this.version = this.buf[0];

    if (this.version < 38)
      throw new Error(`MCS: wrong protocol version ${this.version}`);
    this.buf = this.buf.subarray(1);
    this.needVersion = false;

    return true;
  }
  /** Emit one buffered frame. @returns {boolean} false when no complete frame is buffered */
  readFrame() {
    if (this.buf.length < 2) return false;
    const tag = this.buf[0];
    const size = readSize(this.buf, 1);

    if (!size) return false;

    if (size.value > 4 * 1024 * 1024)
      throw new Error(`MCS: frame too large (${size.value})`);
    const start = 1 + size.length;

    if (this.buf.length < start + size.value) return false;
    const body = Buffer.from(this.buf.subarray(start, start + size.value));

    this.buf = this.buf.subarray(start + size.value);
    this.onFrame(tag, body);

    return true;
  }
}

// ───────────────────────────── Android check-in ─────────────────────────────

/**
 * CheckinRequest (fresh device: androidId 0, no security token). Mirrors the reference payload.
 * @param {{ androidId?: string|bigint, securityToken?: string|bigint }} [p]
 */
export function encodeCheckinRequest(p = {}) {
  return encode(types.AndroidCheckinRequest, {
    androidId: p.androidId ? String(p.androidId) : 0,
    checkin: {
      build: {
        fingerprint: 'google/razor/flo:5.0.1/LRX22C/1602158:user/release-keys',
        hardware: 'flo',
        brand: 'google',
        radio: 'FLO-04.04',
        clientId: 'android-google',
      },
      lastCheckinMsec: 0,
    },
    locale: 'en',
    loggingId: 1234567890,
    timeZone: 'GMT',
    securityToken: p.securityToken ? String(p.securityToken) : undefined,
    version: 3,
    fragment: 0,
    userSerialNumber: 0,
  });
}

/**
 * CheckinResponse → androidId / securityToken as decimal strings (both fixed64).
 * @param {Buffer} buf
 * @returns {{ statsOk: boolean, androidId?: string, securityToken?: string }}
 */
export function decodeCheckinResponse(buf) {
  const r = decode(types.AndroidCheckinResponse, buf);

  return {
    statsOk: r.statsOk === true,
    androidId: r.androidId,
    securityToken: r.securityToken,
  };
}
