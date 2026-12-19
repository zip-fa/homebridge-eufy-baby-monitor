// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
//
// Inbound path for P2PSession: datagram dispatch, DRW ACK/DATA handling with per-data-type
// sequencing (reordering, duplicate/stale drop, restart detection), XZYH reassembly and frame decode.

import {
  Req,
  Res,
  DataType,
  Cmd,
  DATA_HEADER_BYTES,
  MAGIC_WORD,
  messageType,
  p2pDidToBuffer,
  isPrivateIpv4,
  buildRelayPacketPayload,
  parseLookupAddr,
  parseRelayTo,
  buildAckPayload,
  parseAck,
  parseDataFrameHeader,
  readNullTerminatedString,
  ecbDecrypt,
  parseResultCode,
} from './codec.js';

/** @typedef {import('./index.js').P2PSession} P2PSession */
/** @typedef {import('./index.js').P2PMessage} P2PMessage */
/** @typedef {import('./codec.js').DataFrameHeader} DataFrameHeader */
/**
 * @typedef {object} InboundDatagram
 * @property {P2PSession} s
 * @property {Buffer} msg
 * @property {{address: string, port: number}} rinfo
 * @property {any} socket   the socket it arrived on
 * @property {boolean} fromPeer
 */

const SEQUENCE_LOOKBACK = 0x8000;
const STALE_RETRANSMIT_DEPTH = 1024;
const RELAY_PACKET_COPIES = 4;
const GATEWAY_LEVEL2_REFUSED = -103;
const NO_ADDRESS = '0.0.0.0';

/** @param {{address: string, port: number}} rinfo */
const addrOf = (rinfo) => ({ host: rinfo.address, port: rinfo.port });

/** @param {InboundDatagram} d */
function onRelayAck(d) {
  if (d.socket === d.s.socket) d.s._onRelayMessage(d.msg, d.rinfo);
}

/** @param {InboundDatagram} d */
function onRelayTo({ s, msg, socket }) {
  const to = parseRelayTo(msg);

  if (s._connected || !to || to.address.host === NO_ADDRESS) return;
  const p = buildRelayPacketPayload(to.handle, s.did);

  for (let i = 0; i < RELAY_PACKET_COPIES; i++)
    s._send(to.address, Req.RLY_PKT, p, socket);
}

/** Lookup server answer; result 0 accepted, -2 seen when the device is offline. @param {InboundDatagram} d */
function onReqAck({ s, msg, rinfo }) {
  if (msg.length > 4) {
    const result = msg.readInt8(4);

    if (result !== s.lastReqAckResult)
      s.log.debug(
        `${s.tag} lookup server ${rinfo.address} answered ${result}${result === 0 ? ' (accepted)' : ''}`,
      );
    s.lastReqAckResult = result;
  }

  if (
    !s._connected &&
    s.ackedRounds === undefined &&
    msg.length > 4 &&
    msg[4] === 0
  )
    s.ackedRounds = 0;
}

/** @type {Map<number, (d: InboundDatagram) => void>} */
const DATAGRAM_HANDLERS = new Map([
  [
    // == CHECK_CAM echo; device answered the lookup → punch it
    Res.LOCAL_LOOKUP_RESP,
    ({ s, rinfo, socket }) => {
      if (!s._connected) s._beginCheckCam(addrOf(rinfo), socket);
    },
  ],
  [
    Res.LOOKUP_ADDR,
    ({ s, msg, socket }) => {
      if (s._connected) return;
      const a = parseLookupAddr(msg);

      if (a && a.host !== NO_ADDRESS) s._beginCheckCam(a, socket);
    },
  ],
  [
    Res.CAM_ID,
    ({ s, rinfo, socket }) =>
      s._onConnected(
        addrOf(rinfo),
        socket,
        isPrivateIpv4(rinfo.address) ? 'LAN' : 'P2P hole punch',
      ),
  ],
  [Res.RLY_TO, onRelayTo],
  [
    Res.RLY_RDY,
    ({ s, msg, rinfo, socket }) => {
      if (msg.subarray(4, 24).equals(p2pDidToBuffer(s.did)))
        s._onConnected(addrOf(rinfo), socket, 'relay');
    },
  ],
  [Res.P2P_REQ_ACK, onReqAck],
  // Lookup servers keep re-sending the camera address after we connected: harmless, log once.
  [
    Res.CAM_ADDR,
    ({ s }) => {
      if (s._camAddrSeen) return;
      s._camAddrSeen = true;
      s.log.debug(`${s.tag} lookup server CAM_ADDR repeats ignored`);
    },
  ],
  [Res.LIST_REQ_ACK, onRelayAck],
  [Res.RLY_HELLO_ACK, onRelayAck],
  [Res.RLY_PORT_ACK, onRelayAck],
  [Res.RLY_REQ_ACK, onRelayAck],
  [
    Res.END,
    ({ s, fromPeer }) => {
      if (fromPeer) s._shutdown(new Error('P2P peer sent END'), false);
    },
  ],
  [
    Res.PONG,
    ({ s, msg }) => {
      s.lastPongData =
        msg.length > 4 ? Buffer.from(msg.subarray(4)) : undefined;
    },
  ],
  [
    Res.PING,
    ({ s, rinfo, socket }) =>
      s._send(addrOf(rinfo), Req.PONG, undefined, socket),
  ],
  [
    Res.ACK,
    ({ s, msg, fromPeer }) => {
      if (fromPeer) onAck(s, msg);
    },
  ],
  [
    Res.DATA,
    ({ s, msg, fromPeer }) => {
      if (fromPeer) onData(s, msg);
    },
  ],
]);

/**
 * @param {P2PSession} s
 * @param {Buffer} msg
 * @param {{address: string, port: number}} rinfo
 * @param {any} socket
 */
export function onDatagram(s, msg, rinfo, socket) {
  if (s._closed || msg.length < 4) return;
  const t = messageType(msg);
  const fromPeer =
    s._connected &&
    s.peer?.host === rinfo.address &&
    s.peer.port === rinfo.port;

  if (fromPeer) s.lastPeerAt = Date.now();
  const handler = DATAGRAM_HANDLERS.get(t);

  if (handler) handler({ s, msg, rinfo, socket, fromPeer });
  else
    s.log.debug(
      `${s.tag} unhandled datagram type 0x${t.toString(16)} (${msg.length} B)`,
    );
}

/** @param {P2PSession} s @param {Buffer} msg */
function onAck(s, msg) {
  const ack = parseAck(msg);

  if (!ack) return;
  for (const seq of ack.seqs) {
    const k = `${ack.dataType}:${seq}`;
    const r = s.retained.get(k);

    if (!r) continue;
    s.retained.delete(k);

    if (r.sends > 1)
      s.log.debug(
        `${s.tag} seq ${seq} (type ${ack.dataType}) ACKed after ${r.sends} sends`,
      );
    r.onAck?.();
  }

  if (!s.retained.size) {
    clearInterval(s.retransmitTimer);
    s.retransmitTimer = undefined;
  }
}

/** @param {P2PSession} s @param {Buffer} msg */
function onData(s, msg) {
  if (msg.length < 8 || msg[4] !== 0xd1) return;
  const dataType = msg[5];
  const seq = msg.readUInt16BE(6);

  if (s.peer) s._send(s.peer, Req.ACK, buildAckPayload(dataType, seq));
  const body = msg.subarray(8);
  const prev = s.lastSeqByType.get(dataType);
  const advance = prev === undefined ? 1 : (seq - prev) & 0xffff;

  if (advance === 0) return; // duplicate of the last delivered

  if (advance > SEQUENCE_LOOKBACK) {
    if (0x10000 - advance <= STALE_RETRANSMIT_DEPTH) return; // stale repeat
    resyncAfterRestart(s, dataType, seq, body);

    return;
  }

  if (advance === 1) {
    s.lastSeqByType.set(dataType, seq);
    reassemble(s, dataType, body);
    drainReorder(s, dataType);

    return;
  }

  holdOutOfOrder(s, dataType, seq, body);
}

/**
 * Numbering restarted on a live connection: resync.
 * @param {P2PSession} s @param {number} dataType @param {number} seq @param {Buffer} body
 */
function resyncAfterRestart(s, dataType, seq, body) {
  s.log.debug(
    `${s.tag} sequence restart on type ${dataType} (seq ${seq}): resync`,
  );
  clearReorder(s, dataType);
  s.reorderByType.delete(dataType);
  s.pendingByType.delete(dataType);

  if (dataType === DataType.VIDEO) s.emit('videoGap');
  s.lastSeqByType.set(dataType, seq);
  reassemble(s, dataType, body);
}

/** @param {P2PSession} s @param {number} dataType @param {number} seq @param {Buffer} body */
function holdOutOfOrder(s, dataType, seq, body) {
  let r = s.reorderByType.get(dataType);

  if (!r) {
    r = { held: new Map() };
    s.reorderByType.set(dataType, r);
  }

  if (!r.held.has(seq)) r.held.set(seq, Buffer.from(body));

  if (r.held.size > s.timing.reorderMax) abandonHole(s, dataType);
  else armReorder(s, dataType);
}

/** @param {P2PSession} s @param {number} dataType */
function armReorder(s, dataType) {
  const r = s.reorderByType.get(dataType);

  if (!r?.held.size || r.timer) return;
  r.timer = setTimeout(
    () => {
      r.timer = undefined;
      abandonHole(s, dataType);
    },
    dataType === DataType.VIDEO
      ? s.timing.videoReorderWaitMs
      : s.timing.reorderWaitMs,
  );
  r.timer.unref();
}

/** @param {P2PSession} s @param {number} dataType */
export function clearReorder(s, dataType) {
  const r = s.reorderByType.get(dataType);

  if (!r) return;
  clearTimeout(r.timer);
  r.timer = undefined;
}

/** @param {P2PSession} s @param {number} dataType */
function drainReorder(s, dataType) {
  const r = s.reorderByType.get(dataType);

  if (!r?.held.size) return;
  clearReorder(s, dataType);
  let next = ((s.lastSeqByType.get(dataType) ?? 0) + 1) & 0xffff;
  let body = r.held.get(next);

  while (body !== undefined) {
    r.held.delete(next);
    s.lastSeqByType.set(dataType, next);
    reassemble(s, dataType, body);
    next = ((s.lastSeqByType.get(dataType) ?? 0) + 1) & 0xffff;
    body = r.held.get(next);
  }

  if (r.held.size) armReorder(s, dataType);
  else s.reorderByType.delete(dataType);
}

/**
 * The held sequence number closest after `last` (mod 2^16).
 * @param {Iterable<number>} seqs @param {number} last
 */
function earliestAfter(seqs, last) {
  let best = -1;
  let bestDistance = Infinity;

  for (const seq of seqs) {
    const distance = (seq - last) & 0xffff;

    if (distance < bestDistance) {
      best = seq;
      bestDistance = distance;
    }
  }

  return best;
}

/** @param {P2PSession} s @param {number} dataType */
function abandonHole(s, dataType) {
  const r = s.reorderByType.get(dataType);

  if (!r?.held.size) return;
  clearReorder(s, dataType);
  s.pendingByType.delete(dataType); // the frame spanning the hole is lost

  if (dataType === DataType.VIDEO) s.emit('videoGap');
  const last = s.lastSeqByType.get(dataType) ?? 0;
  const earliest = earliestAfter(r.held.keys(), last);

  s.log.debug(
    `${s.tag} datagram gap on type ${dataType}: skipping ${(earliest - last - 1) & 0xffff} datagram(s) to ${earliest}`,
  );
  s.lastSeqByType.set(dataType, (earliest - 1) & 0xffff);
  drainReorder(s, dataType);
}

/**
 * Complete a frame whose payload spans datagrams; returns the unconsumed rest of `body`, or
 * undefined when the frame still needs more.
 * @param {P2PSession} s @param {number} dataType
 * @param {{header: DataFrameHeader, chunks: Buffer[], byteLength: number}} pending
 * @param {Buffer} body
 */
function continuePending(s, dataType, pending, body) {
  const need = pending.header.bytesToRead - pending.byteLength;
  const take = Math.min(need, body.length);

  pending.chunks.push(Buffer.from(body.subarray(0, take)));
  pending.byteLength += take;

  if (pending.byteLength < pending.header.bytesToRead) {
    s.pendingByType.set(dataType, pending);

    return undefined;
  }

  handleFrame(
    s,
    pending.header,
    Buffer.concat(pending.chunks, pending.byteLength),
    dataType,
  );

  return body.subarray(take);
}

/**
 * Reassemble one in-order datagram body into XZYH frames (frames are packed back to back and may
 * span datagrams; a header cut at a datagram boundary is carried over).
 * @param {P2PSession} s
 * @param {number} dataType
 * @param {Buffer} datagramBody
 */
function reassemble(s, dataType, datagramBody) {
  const pending = s.pendingByType.get(dataType);

  s.pendingByType.delete(dataType);
  /** @type {Buffer|undefined} */
  let body =
    pending && !pending.header
      ? Buffer.concat([...pending.chunks, datagramBody])
      : datagramBody;

  if (pending?.header)
    body = continuePending(
      s,
      dataType,
      {
        header: pending.header,
        chunks: pending.chunks,
        byteLength: pending.byteLength,
      },
      body,
    );

  if (body) splitFrames(s, dataType, body);
}

/** @param {P2PSession} s @param {number} dataType @param {Buffer} input */
function splitFrames(s, dataType, input) {
  let body = input;

  while (
    body.length >= DATA_HEADER_BYTES &&
    body.subarray(0, 4).toString('latin1') === MAGIC_WORD
  ) {
    const header = parseDataFrameHeader(body);
    const payload = body.subarray(DATA_HEADER_BYTES);

    if (payload.length < header.bytesToRead) {
      s.pendingByType.set(dataType, {
        header,
        chunks: [Buffer.from(payload)],
        byteLength: payload.length,
      });

      return;
    }

    handleFrame(s, header, payload.subarray(0, header.bytesToRead), dataType);
    body = body.subarray(DATA_HEADER_BYTES + header.bytesToRead);
  }

  if (
    body.length > 0 &&
    body.length < DATA_HEADER_BYTES &&
    MAGIC_WORD.startsWith(body.subarray(0, 4).toString('latin1'))
  ) {
    s.pendingByType.set(dataType, {
      chunks: [Buffer.from(body)],
      byteLength: body.length,
    });
  }
}

/** @param {P2PSession} s @param {DataFrameHeader} header @param {Buffer} payload */
function decryptControl(s, header, payload) {
  if (header.signCode !== 1 || payload.length === 0 || payload.length % 16)
    return payload;
  try {
    return ecbDecrypt(payload, s.level1Key);
  } catch {
    return payload; // leave raw
  }
}

/** @param {Buffer} data @returns {unknown} */
function parseJsonBody(data) {
  const text = readNullTerminatedString(data);

  if (!text.startsWith('{') && !text.startsWith('[')) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined; // not JSON
  }
}

/** @param {P2PSession} s @param {Buffer} data */
function recordGatewayInfo(s, data) {
  s.gatewayInfo = {
    cipherId: data.readUInt16LE(0),
    refused: data.readInt32LE(0) === GATEWAY_LEVEL2_REFUSED,
    data,
  };
  s.log.debug(
    `${s.tag} gateway info: cipher ${s.gatewayInfo.cipherId}${s.gatewayInfo.refused ? ' (level-2 refused)' : ''}`,
  );
  s.emit('gatewayInfo', s.gatewayInfo);
}

/** @param {P2PSession} s @param {P2PMessage} m @param {DataFrameHeader} header */
function emitNotify(s, m, header) {
  const json = m.json;

  if (!json || typeof json !== 'object') return false;
  const notify = { cmd: json.cmd, payload: json.payload };

  s.eventLog?.write('p2p.notify', notify);
  s.emit('notify', { ...notify, channel: header.channel });

  return true;
}

/**
 * @param {P2PSession} s
 * @param {DataFrameHeader} header
 * @param {Buffer} payload
 * @param {number} dataType
 */
function handleFrame(s, header, payload, dataType) {
  const isMedia =
    header.commandId === Cmd.VIDEO_FRAME ||
    header.commandId === Cmd.AUDIO_FRAME;

  if (isMedia) {
    s.emit('message', {
      commandId: header.commandId,
      channel: header.channel,
      data: payload,
      header,
      dataType,
      raw: payload,
    });

    return;
  }

  handleControlFrame(s, header, payload, dataType);
}

/**
 * Non-media frame: decrypt, parse JSON, settle a pending answer, emit, log.
 * @param {P2PSession} s @param {DataFrameHeader} header @param {Buffer} payload @param {number} dataType
 */
function handleControlFrame(s, header, payload, dataType) {
  const data = decryptControl(s, header, payload);
  /** @type {P2PMessage} */
  const m = {
    commandId: header.commandId,
    channel: header.channel,
    data,
    header,
    dataType,
    raw: payload,
  };
  const json = parseJsonBody(data);

  if (json !== undefined) m.json = json;
  let handled = false;

  if (header.commandId === Cmd.GATEWAYINFO && data.length >= 4) {
    recordGatewayInfo(s, data);
    handled = true;
  }

  // A pending answer for this (commandId, channel)?
  if (m.json === undefined) {
    const code = parseResultCode(data);

    if (code !== undefined)
      handled =
        s._settleAnswer(header.commandId, header.channel, code, m) || handled;
  }

  s.eventLog?.write('p2p.message', {
    commandId: header.commandId,
    channel: header.channel,
    len: data.length,
    json: m.json,
  });
  s.emit('message', m);

  if (header.commandId === Cmd.NOTIFY_PAYLOAD && emitNotify(s, m, header))
    return;

  if (!handled)
    s.log.debug(
      `${s.tag} inbound command ${header.commandId} on channel ${header.channel} (${data.length} B) with no waiter`,
    );
}
