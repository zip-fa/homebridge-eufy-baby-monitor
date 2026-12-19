// Outbound command builders for P2PSession: XZYH framing of void / raw / level-1 JSON / int-param
// commands, handed to the reliable DRW sender (reliable.js).

import { redact } from '../util/log.js';

import {
  DataType,
  Cmd,
  zeroPad,
  ecbEncrypt,
  buildCommandHeader,
  buildRawCommandPayload,
  buildVoidCommandPayload,
  buildStringCommandPayload,
  buildIntStringCommandPayload,
} from './codec.js';
import { P2PCommandError } from './errors.js';
import { sendDatagram, nextDataSeq, request } from './reliable.js';

/** @typedef {import('./index.js').P2PSession} P2PSession */
/** @typedef {import('./index.js').CommandResult} CommandResult */
/** @typedef {import('./reliable.js').ReliablePolicy} ReliablePolicy */
/**
 * @typedef {object} CommandOptions
 * @property {number} commandId
 * @property {Buffer} [body]
 * @property {number} [channel]
 * @property {number} [signCode]
 * @property {boolean} [encrypt]
 * @property {number} [dataType]
 * @property {[number, number]} [magic]
 * @property {number} [type]
 * @property {ReliablePolicy} [reliable]
 */
/**
 * @typedef {object} RawOptions
 * @property {number} [channel]
 * @property {boolean} [expectAnswer]
 * @property {boolean} [encrypt]
 * @property {number} [signCode]
 * @property {'data'|'video'|number} [dataType]
 * @property {number} [type]
 * @property {[number, number]} [magic]
 * @property {number} [timeoutMs]
 * @property {number} [subCmd]
 */

const LIVE_START_TYPE_L1 = 11;
const SUMMARY_MAX = 160;
const DEFAULT_MAGIC = /** @type {[number, number]} */ ([0x01, 0x00]);

/** Short redacted JSON of a command body, for the debug log. @param {object} value */
function summarize(value) {
  const text = JSON.stringify(redact(value));

  return text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX)}…` : text;
}

/** @param {number} commandId */
const isMediaCommand = (commandId) =>
  commandId === Cmd.VIDEO_FRAME || commandId === Cmd.AUDIO_FRAME;

/** @param {'data'|'video'|number|undefined} dataType */
function rawDataType(dataType) {
  if (dataType === 'video') return DataType.VIDEO;

  return typeof dataType === 'number' ? dataType : DataType.DATA;
}

/** @param {P2PSession} s @param {number|undefined} commandId @param {number|undefined} channel */
function notConnected(s, commandId, channel) {
  return new P2PCommandError('P2P session is not connected', {
    code: 'ENOTCONN',
    commandId,
    channel,
  });
}

/** Body and sign code after optional level-1 encryption. @param {P2PSession} s @param {CommandOptions} o */
function encodeBody(s, o) {
  const body = o.body ?? Buffer.alloc(0);

  if (o.encrypt)
    return { body: ecbEncrypt(zeroPad(body), s.level1Key), signCode: 1 };

  return { body, signCode: o.signCode ?? 0 };
}

/**
 * @param {P2PSession} s
 * @param {CommandOptions} o
 * @returns {{ seq: number, acked: Promise<boolean> }}
 */
export function sendCommand(s, o) {
  if (!s.connected || !s.peer) throw notConnected(s, o.commandId, o.channel);
  const dataType = o.dataType ?? DataType.DATA;
  const { body, signCode } = encodeBody(s, o);
  const channel = o.channel ?? 0;
  const seq = s.seq[dataType] ?? 0;

  s.seq[dataType] = (seq + 1) & 0xffff;
  const datagram = Buffer.concat([
    buildCommandHeader(seq, o.commandId, dataType),
    buildRawCommandPayload(
      body,
      channel,
      signCode,
      o.magic ?? DEFAULT_MAGIC,
      o.type ?? 0,
    ),
  ]);

  if (!isMediaCommand(o.commandId))
    s.log.debug(
      `${s.tag} -> command ${o.commandId} ch ${channel} seq ${seq} (type ${dataType}, ${body.length} B)`,
    );

  return {
    seq,
    acked: sendDatagram(s, datagram, { dataType, seq }, o.reliable),
  };
}

/**
 * @param {P2PSession} s
 * @param {number} commandId
 * @param {number} channel
 * @returns {{ seq: number, acked: Promise<boolean> }}
 */
export function sendVoid(s, commandId, channel) {
  const seq = nextDataSeq(s);
  const datagram = Buffer.concat([
    buildCommandHeader(seq, commandId),
    buildVoidCommandPayload(channel),
  ]);

  s.log.debug(`${s.tag} -> void command ${commandId} ch ${channel} seq ${seq}`);

  return {
    seq,
    acked: sendDatagram(s, datagram, { dataType: DataType.DATA, seq }, true),
  };
}

/**
 * @param {P2PSession} s
 * @param {number} subCmd
 * @param {unknown} data
 * @param {{ channel?: number, timeoutMs?: number }} opts
 * @returns {Promise<CommandResult>}
 */
export function sendJson(s, subCmd, data, opts) {
  const channel = opts.channel ?? 0;
  const json = JSON.stringify({ commandType: subCmd, data });
  // The own-session level-1 live start carries frame type byte 11 (reference: START_LIVE_FRAME_TYPE_L1).
  const type = subCmd === Cmd.START_LIVE ? LIVE_START_TYPE_L1 : 0;

  return request(s, {
    commandId: Cmd.CONTROL_PAYLOAD,
    subCmd,
    channel,
    timeoutMs: opts.timeoutMs,
    summary: summarize({ data }),
    build: () =>
      buildRawCommandPayload(
        ecbEncrypt(zeroPad(Buffer.from(json, 'utf8')), s.level1Key),
        channel,
        1,
        DEFAULT_MAGIC,
        type,
      ),
  });
}

/**
 * @param {P2PSession} s
 * @param {number} subCmd
 * @param {unknown} payload
 * @param {{ channel?: number, timeoutMs?: number, mValue3?: number }} opts
 * @returns {Promise<CommandResult>}
 */
export function sendPayload(s, subCmd, payload, opts) {
  const channel = opts.channel ?? 0;
  const json = JSON.stringify({
    account_id: s.accountId,
    cmd: subCmd,
    mChannel: channel,
    mValue3: opts.mValue3 ?? 0,
    payload,
  });

  return request(s, {
    commandId: Cmd.SET_PAYLOAD,
    subCmd,
    channel,
    timeoutMs: opts.timeoutMs,
    summary: summarize({ payload }),
    build: () => buildStringCommandPayload(json, channel, s.level1Key),
  });
}

/**
 * @param {P2PSession} s
 * @param {number} paramId
 * @param {number} value
 * @param {{ channel?: number, timeoutMs?: number, ackOnlyMs?: number }} opts
 * @returns {Promise<CommandResult>}
 */
export function sendParam(s, paramId, value, opts) {
  const channel = opts.channel ?? 0;

  return request(s, {
    commandId: paramId,
    channel,
    timeoutMs: opts.timeoutMs,
    ackOnlyMs: opts.ackOnlyMs ?? s.timing.paramAckOnlyMs,
    summary: `value ${value}`,
    build: () =>
      buildIntStringCommandPayload(
        value,
        channel,
        s.accountId,
        channel,
        s.level1Key,
      ),
  });
}

/**
 * DATA command that resolves on its DRW ACK (no result frame expected).
 * @param {P2PSession} s @param {number} commandId @param {number} channel @param {() => Buffer} build
 * @returns {Promise<CommandResult>}
 */
async function sendAckOnly(s, commandId, channel, build) {
  if (!s.connected) throw notConnected(s, commandId, channel);
  const seq = nextDataSeq(s);

  s.log.debug(
    `${s.tag} -> command ${commandId} ch ${channel} seq ${seq} (ACK only)`,
  );
  const ok = await sendDatagram(
    s,
    Buffer.concat([buildCommandHeader(seq, commandId), build()]),
    { dataType: DataType.DATA, seq },
    true,
  );

  if (!ok) {
    s.log.warn(`${s.tag} command ${commandId} was never ACKed`);
    throw new P2PCommandError(`command ${commandId} was never ACKed`, {
      code: 'ETIMEDOUT',
      commandId,
      channel,
    });
  }

  return { code: null, ackOnly: true };
}

/** @param {P2PSession} s @param {Buffer} buffer @param {RawOptions} opts @param {number} channel */
function rawPayloadBuilder(s, buffer, opts, channel) {
  return () =>
    buildRawCommandPayload(
      opts.encrypt ? ecbEncrypt(zeroPad(buffer), s.level1Key) : buffer,
      channel,
      opts.encrypt ? 1 : (opts.signCode ?? 0),
      opts.magic ?? DEFAULT_MAGIC,
      opts.type ?? 0,
    );
}

/**
 * @param {P2PSession} s
 * @param {number} commandId
 * @param {Buffer} buffer
 * @param {RawOptions} opts
 * @returns {Promise<CommandResult>}
 */
export async function sendRaw(s, commandId, buffer, opts) {
  const channel = opts.channel ?? 0;
  const dataType = rawDataType(opts.dataType);

  if (dataType !== DataType.DATA) {
    // Media channel (e.g. 1301 talk-back audio): own seq counter, plaintext, bounded retransmit.
    const r = sendCommand(s, {
      commandId,
      body: buffer,
      channel,
      dataType,
      encrypt: !!opts.encrypt,
      signCode: opts.signCode,
      type: opts.type,
      magic: opts.magic,
      reliable: {
        retransmitMs: s.timing.audioRetransmitMs,
        maxSends: s.timing.audioMaxSends,
      },
    });

    return { code: null, ackOnly: true, seq: r.seq };
  }

  const build = rawPayloadBuilder(s, buffer, opts, channel);

  if (opts.expectAnswer === false)
    return sendAckOnly(s, commandId, channel, build);

  return request(s, {
    commandId,
    subCmd: opts.subCmd,
    channel,
    timeoutMs: opts.timeoutMs,
    summary: `${buffer.length} B${opts.encrypt ? ' level-1' : ''}`,
    build,
  });
}

/**
 * Talk-back audio frame: `[len u32][channel u32][8 zero]` + ADTS on the VIDEO data type.
 * @param {P2PSession} s @param {number} channel @param {Buffer} adts
 */
export function sendAudioFrame(s, channel, adts) {
  const head = Buffer.alloc(16);

  head.writeUInt32LE(adts.length, 0);
  head.writeUInt32LE(channel >>> 0, 4);

  return sendCommand(s, {
    commandId: Cmd.AUDIO_FRAME,
    body: Buffer.concat([head, adts]),
    channel,
    dataType: DataType.VIDEO,
    reliable: {
      retransmitMs: s.timing.audioRetransmitMs,
      maxSends: s.timing.audioMaxSends,
    },
  });
}

/** @param {P2PSession} s @param {number} channel */
export function stopLiveMedia(s, channel) {
  const gi = s.gatewayInfo;

  if (gi && (gi.cipherId === 0 || gi.refused)) {
    const body = Buffer.alloc(4);

    body.writeUInt32LE(channel >>> 0, 0);

    return sendCommand(s, { commandId: Cmd.STOP_REALTIME_MEDIA, body, channel })
      .acked;
  }

  return sendVoid(s, Cmd.STOP_REALTIME_MEDIA, channel).acked;
}
