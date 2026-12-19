// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
//
// PPCS ("CS2 P2P") wire codec for eufy stations/cameras: UDP message framing, lookup/handshake
// payload builders, the "XZYH" command framing used inside DRW (DATA) packets, the level-1
// AES-128-ECB command cipher, and small parsers. Pure functions only — no sockets, no state.

import { createCipheriv, createDecipheriv } from 'node:crypto';

/** @typedef {{ host: string, port: number }} Address */
/**
 * @typedef {object} DataFrameHeader
 * @property {number} commandId
 * @property {number} bytesToRead
 * @property {number} version   header byte 10 (low byte of the "magic" word, 0x01 for level-1)
 * @property {number} channel
 * @property {number} signCode  0 = clear, 1 = level-1 ECB, 2/8 = level-2
 * @property {number} type      header byte 14 (stream id / frame type)
 */

export const MAGIC_WORD = 'XZYH';
export const DATA_HEADER_BYTES = 16;
export const LOCAL_LOOKUP_PORT = 32108;
export const CLOUD_LOOKUP_PORT = 32100;
export const STATION_CHANNEL = 255;

/** Outbound UDP message types. */
export const Req = Object.freeze({
  LOCAL_LOOKUP: 0xf130,
  LOOKUP_WITH_KEY: 0xf126,
  LOOKUP_WITH_KEY2: 0xf16a,
  RLY_HELLO: 0xf170,
  RLY_PORT: 0xf172,
  RLY_REQ: 0xf180,
  RLY_PKT: 0xf183,
  CHECK_CAM: 0xf141,
  PING: 0xf1e0,
  PONG: 0xf1e1,
  DATA: 0xf1d0,
  ACK: 0xf1d1,
  END: 0xf1f0,
});

/** Inbound UDP message types. */
export const Res = Object.freeze({
  P2P_REQ_ACK: 0xf121,
  LOOKUP_ADDR: 0xf140,
  LOCAL_LOOKUP_RESP: 0xf141,
  CAM_ID: 0xf142,
  CAM_ADDR: 0xf143,
  LIST_REQ_ACK: 0xf169,
  RLY_HELLO_ACK: 0xf171,
  RLY_PORT_ACK: 0xf173,
  RLY_REQ_ACK: 0xf181,
  RLY_TO: 0xf182,
  RLY_RDY: 0xf184,
  PING: 0xf1e0,
  PONG: 0xf1e1,
  DATA: 0xf1d0,
  ACK: 0xf1d1,
  END: 0xf1f0,
});

/** DRW data-type (byte after 0xd1 in DATA/ACK packets). */
export const DataType = Object.freeze({
  DATA: 0,
  VIDEO: 1,
  CONTROL: 2,
  BINARY: 3,
});

/** Command ids this module knows about. */
export const Cmd = Object.freeze({
  START_LIVE: 1000,
  START_SPEAK: 1001,
  END_SPEAK: 1002,
  START_REALTIME_MEDIA: 1003,
  STOP_REALTIME_MEDIA: 1004,
  GATEWAYINFO: 1100,
  STREAM_KEEPALIVE: 1139,
  VIDEO_FRAME: 1300,
  AUDIO_FRAME: 1301,
  SET_PAYLOAD: 1350,
  NOTIFY_PAYLOAD: 1351,
  CONTROL_PAYLOAD: 1700,
});

/**
 * `[type:2 BE][len:2 BE][payload]`.
 * @param {number} type
 * @param {Buffer} [payload]
 */
export function frameMessage(type, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(4);

  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(payload.length, 2);

  return Buffer.concat([head, payload]);
}

/** @param {Buffer} msg */
export function messageType(msg) {
  return msg.length >= 2 ? msg.readUInt16BE(0) : -1;
}

/**
 * Zero-padded copy of `input`, at least `chunk` bytes, rounded up to a multiple of `chunk`.
 * @param {string} input
 * @param {number} [chunk]
 */
export function stringWithLength(input, chunk = 128) {
  const b = Buffer.from(input);
  const size = b.length < chunk ? chunk : Math.ceil(b.length / chunk) * chunk;
  const out = Buffer.alloc(size);

  b.copy(out);

  return out;
}

/**
 * "PREFIX-123456-SUFFIX" → 20 bytes: prefix (8, zero-padded), number (u32 BE), suffix (8).
 * @param {string} did
 */
export function p2pDidToBuffer(did) {
  const parts = did.split('-');
  const [a, n] = parts;
  const c = parts.length > 2 ? parts[2] : '';
  const num = Buffer.alloc(4);

  num.writeUInt32BE(Number.parseInt(n, 10) >>> 0, 0);

  return Buffer.concat(
    [stringWithLength(a, 8), num, stringWithLength(c, 8)],
    20,
  );
}

const CLOUD_IP_TABLE = Buffer.from(
  '4959433db5bf6da347534f6165e371e9677f02030badb3892b2f35c16b8b959711e5a70deff1050783fb9d3bc5c713171d1f2529d3df',
  'hex',
);

/**
 * Decode a station's `app_conn` / `p2p_conn` string into its PPCS lookup servers (UDP 32100).
 * @param {string} data
 * @returns {Address[]}
 */
export function decodeP2PCloudIPs(data) {
  const [encoded] = String(data).split(':');
  const n = Math.floor(encoded.length / 2);
  const out = Buffer.alloc(n);

  for (let i = 0; i < n; i++) {
    let z = 0x39;

    for (let j = 0; j < i; j++) z ^= out[j];
    const x = encoded.charCodeAt(i * 2 + 1) - 65;
    const y = (encoded.charCodeAt(i * 2) - 65) * 0x10;

    out[i] = (z ^ CLOUD_IP_TABLE[i % CLOUD_IP_TABLE.length] ^ (x + y)) & 0xff;
  }

  /** @type {Address[]} */
  const result = [];

  for (const ip of out.toString('latin1').split(',')) {
    const host = ip.replace(/\0+$/, '').trim();

    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host))
      result.push({ host, port: CLOUD_LOOKUP_PORT });
  }

  return result;
}

/** @param {string} s */
export function isPrivateIpv4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(s));

  if (!m) return false;
  const o = m.slice(1).map(Number);

  if (o.some((v) => v > 255)) return false;

  return (
    o[0] === 10 ||
    (o[0] === 172 && o[1] >= 16 && o[1] <= 31) ||
    (o[0] === 192 && o[1] === 168)
  );
}

/**
 * Freshest LAN IPv4 from a raw cloud record: newest private-IP param value, then local_ip / ip_addr.
 * @param {any} raw
 * @returns {string|undefined}
 */
export function freshestLanIp(raw) {
  const fromParams = newestParamLanIp(raw);

  if (fromParams) return fromParams;
  for (const c of [raw?.local_ip, raw?.ip_addr, raw?.ip])
    if (typeof c === 'string' && isPrivateIpv4(c)) return c;

  return undefined;
}

/**
 * Newest private-IP param value of a raw cloud record.
 * @param {any} raw
 * @returns {string|undefined}
 */
function newestParamLanIp(raw) {
  /** @type {{ip: string, ts: number}|undefined} */
  let best;
  const params = Array.isArray(raw?.params) ? raw.params : [];

  for (const p of params) {
    const v = typeof p?.param_value === 'string' ? p.param_value : undefined;

    if (!v || !isPrivateIpv4(v)) continue;
    const ts = typeof p.update_time === 'number' ? p.update_time : 0;

    if (!best || ts > best.ts) best = { ip: v, ts };
  }

  return best?.ip;
}

// ── lookup / handshake payloads ────────────────────────────────────────────────────────────────

export function buildLocalLookupPayload() {
  return Buffer.from([0x00, 0x00]);
}

/** @param {string} did */
export function buildCheckCamPayload(did) {
  return Buffer.concat([p2pDidToBuffer(did), Buffer.from([0, 0, 0])]);
}

/**
 * 16-byte address record `[00 02][port LE][ip reversed][8 zero]`.
 * @param {string} host
 * @param {number} port
 */
export function encodeAddress(host, port) {
  const out = Buffer.alloc(16);

  out.writeUInt16BE(0x0002, 0);
  out.writeUInt16LE(port, 2);
  const o = host.split('.').map(Number);

  out[4] = o[3];
  out[5] = o[2];
  out[6] = o[1];
  out[7] = o[0];

  return out;
}

/**
 * @param {Buffer} buf
 * @param {number} offset
 * @returns {Address}
 */
export function readAddress(buf, offset) {
  return {
    host: `${buf[offset + 7]}.${buf[offset + 6]}.${buf[offset + 5]}.${buf[offset + 4]}`,
    port: buf.readUInt16LE(offset + 2),
  };
}

/** @param {string} did @param {string} selfHost @param {number} selfPort @param {string} dskKey */
export function buildLookupWithKeyPayload(did, selfHost, selfPort, dskKey) {
  return Buffer.concat([
    p2pDidToBuffer(did),
    encodeAddress(selfHost, selfPort),
    Buffer.from([0x02, 0x05, 0x01, 0x05]),
    Buffer.from(dskKey),
    Buffer.alloc(4),
  ]);
}

/** @param {string} did @param {string} dskKey */
export function buildLookupWithKey2Payload(did, dskKey) {
  return Buffer.concat([
    p2pDidToBuffer(did),
    Buffer.from(dskKey),
    Buffer.alloc(4),
  ]);
}

/** @param {string} did @param {Address} relay @param {number} mark */
export function buildRelayRequestPayload(did, relay, mark) {
  const tail = Buffer.alloc(4);

  tail.writeUInt32BE(mark >>> 0, 0);

  return Buffer.concat([
    p2pDidToBuffer(did),
    encodeAddress(relay.host, relay.port),
    tail,
  ]);
}

/** @param {number} handle @param {string} did */
export function buildRelayPacketPayload(handle, did) {
  const head = Buffer.alloc(4);

  head.writeUInt32BE(handle >>> 0, 0);

  return Buffer.concat([head, p2pDidToBuffer(did), Buffer.alloc(4)]);
}

/** @param {Buffer} msg */
export function parseLookupAddr(msg) {
  return msg.length >= 12 ? readAddress(msg, 4) : undefined;
}

/** @param {Buffer} msg @returns {Address[]} */
export function parseRelayList(msg) {
  /** @type {Address[]} */
  const out = [];
  const count = msg.length > 4 ? msg[4] : 0;

  for (let i = 0; i < count && 8 + 16 * (i + 1) <= msg.length; i++) {
    const a = readAddress(msg, 8 + 16 * i);

    if (a.host !== '0.0.0.0') out.push(a);
  }

  return out;
}

/** @param {Buffer} msg */
export function parseRelayPortAck(msg) {
  return msg.length >= 10
    ? { mark: msg.readUInt32BE(4), port: msg.readUInt16BE(8) }
    : undefined;
}

/** @param {Buffer} msg */
export function parseRelayTo(msg) {
  return msg.length >= 24
    ? { address: readAddress(msg, 4), handle: msg.readUInt32BE(20) }
    : undefined;
}

// ── DRW / XZYH command framing ─────────────────────────────────────────────────────────────────

/**
 * DRW packet body prefix + XZYH command id: `[d1 dataType][seq u16 BE]["XZYH"][cmd u16 LE]`.
 * @param {number} seq
 * @param {number} commandId
 * @param {number} [dataType]
 */
export function buildCommandHeader(seq, commandId, dataType = DataType.DATA) {
  const b = Buffer.alloc(10);

  b[0] = 0xd1;
  b[1] = dataType;
  b.writeUInt16BE(seq & 0xffff, 2);
  b.write(MAGIC_WORD, 4, 'latin1');
  b.writeUInt16LE(commandId & 0xffff, 8);

  return b;
}

/**
 * Body that follows the command id: `[len u16 LE][00 00][magic 2][channel][signCode][type][00][data]`.
 * Together with the command header this is exactly a 16-byte inbound-style XZYH frame header.
 * @param {Buffer} data
 * @param {number} [channel]
 * @param {number} [signCode]
 * @param {[number, number]} [magic]
 * @param {number} [type]
 */
export function buildRawCommandPayload(
  data,
  channel = 0,
  signCode = 0,
  magic = [0x01, 0x00],
  type = 0,
) {
  const h = Buffer.alloc(10);

  h.writeUInt16LE(data.length & 0xffff, 0);
  h[4] = magic[0] & 0xff;
  h[5] = magic[1] & 0xff;
  h[6] = channel & 0xff;
  h[7] = signCode & 0xff;
  h[8] = type & 0xff;

  return Buffer.concat([h, data]);
}

/** Void (no-arg) payload: `00 00 00 00 01 00 ch 00 00 00`. @param {number} [channel] */
export function buildVoidCommandPayload(channel = STATION_CHANNEL) {
  return buildRawCommandPayload(Buffer.alloc(0), channel, 0);
}

/**
 * ACK for one received DRW packet: `[d1 dataType][count u16 BE = 1][seq u16 BE]`.
 * @param {number} dataType
 * @param {number} seq
 */
export function buildAckPayload(dataType, seq) {
  const b = Buffer.alloc(6);

  b[0] = 0xd1;
  b[1] = dataType & 0xff;
  b.writeUInt16BE(1, 2);
  b.writeUInt16BE(seq & 0xffff, 4);

  return b;
}

/**
 * Parse an inbound ACK message (whole UDP datagram incl. the f1d1 header).
 * @param {Buffer} msg
 * @returns {{ dataType: number, seqs: number[] }|undefined}
 */
export function parseAck(msg) {
  if (msg.length < 8 || msg[4] !== 0xd1) return undefined;
  const count = msg.readUInt16BE(6);
  /** @type {number[]} */
  const seqs = [];

  for (let i = 0; i < count && 10 + 2 * i <= msg.length; i++)
    seqs.push(msg.readUInt16BE(8 + 2 * i));

  return { dataType: msg[5], seqs };
}

/**
 * Parse the 16-byte XZYH frame header at the start of `frame`.
 * @param {Buffer} frame
 * @returns {DataFrameHeader}
 */
export function parseDataFrameHeader(frame) {
  return {
    commandId: frame.readUInt16LE(4),
    bytesToRead: frame.readUInt32LE(6),
    version: frame[10],
    channel: frame[12],
    signCode: frame[13],
    type: frame[14],
  };
}

/** @param {Buffer} data */
export function readNullTerminatedString(data) {
  const end = data.indexOf(0x00);

  return data.subarray(0, end === -1 ? data.length : end).toString('utf8');
}

// ── level-1 cipher ─────────────────────────────────────────────────────────────────────────────

/**
 * Level-1 key: last 7 chars of the station sn + 8 chars of the DID starting at its first '-'.
 * @param {string} stationSn
 * @param {string} did
 */
export function level1Key(stationSn, did) {
  const i = did.indexOf('-');

  return Buffer.from(
    `${stationSn.slice(-7)}${did.slice(Math.max(i, 0), i + 9)}`,
    'latin1',
  );
}

/** @param {Buffer} data @param {number} [block] */
export function zeroPad(data, block = 16) {
  const size =
    data.length < block ? block : Math.ceil(data.length / block) * block;

  if (size === data.length) return data;
  const out = Buffer.alloc(size);

  data.copy(out);

  return out;
}

/** AES-128-ECB, no padding (input must be block-aligned). @param {Buffer} data @param {Buffer} key */
export function ecbEncrypt(data, key) {
  const c = createCipheriv('aes-128-ecb', key, null);

  c.setAutoPadding(false);

  return Buffer.concat([c.update(data), c.final()]);
}

/** @param {Buffer} data @param {Buffer} key */
export function ecbDecrypt(data, key) {
  const d = createDecipheriv('aes-128-ecb', key, null);

  d.setAutoPadding(false);

  return Buffer.concat([d.update(data), d.final()]);
}

/**
 * Level-1 string command body (1700 / 1350): zero-padded ECB of the UTF-8 string, signCode 1.
 * @param {string} value
 * @param {number} channel
 * @param {Buffer} key
 */
export function buildStringCommandPayload(value, channel, key) {
  return buildRawCommandPayload(
    ecbEncrypt(zeroPad(Buffer.from(value, 'utf8')), key),
    channel,
    1,
  );
}

/**
 * Level-1 int+string command body: ECB(`[valueSub u32 LE][value u32 LE][strValue padded to 128]`).
 * @param {number} value
 * @param {number} valueSub
 * @param {string} strValue
 * @param {number} channel
 * @param {Buffer} key
 */
export function buildIntStringCommandPayload(
  value,
  valueSub,
  strValue,
  channel,
  key,
) {
  const ints = Buffer.alloc(8);

  ints.writeUInt32LE(valueSub >>> 0, 0);
  ints.writeUInt32LE(value >>> 0, 4);
  const body = Buffer.concat([
    ints,
    strValue ? stringWithLength(strValue) : Buffer.alloc(0),
  ]);

  return buildRawCommandPayload(ecbEncrypt(zeroPad(body), key), channel, 1);
}

/**
 * A command result frame: int32 LE code then zeros (E21: 36 bytes; SDK also saw 4 and 132).
 * @param {Buffer} data
 * @returns {number|undefined}
 */
export function parseResultCode(data) {
  if (data.length === 4) return data.readInt32LE(0);

  if (
    (data.length === 36 || data.length === 132) &&
    data.subarray(4).every((b) => b === 0)
  )
    return data.readInt32LE(0);

  return undefined;
}
