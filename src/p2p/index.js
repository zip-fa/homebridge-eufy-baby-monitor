// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
//
// eufy PPCS P2P session for a standalone camera (station sn == device sn), e.g. the E21 baby monitor.
//
//   discovery   LAN broadcast + unicast LOCAL_LOOKUP (32108) → CHECK_CAM → CAM_ID; cloud lookup
//               (LOOKUP_WITH_KEY + DSK key, 7 punch sockets) and relay handshake as fallback.
//               → discovery.js
//   DRW         every received DATA packet is ACKed; per-data-type sequencing with reordering,
//               duplicate/stale drop, restart detection, multi-datagram XZYH reassembly (inbound.js);
//               outbound DATA is retained and retransmitted byte-identically until the peer ACKs it
//               (reliable.js).
//   keepalive   PING every 5 s, PONG echo, peer-silence timeout, END handling.
//   commands    level-1 (AES-128-ECB) 1700 / 1350 / int-param writes, answered by an int32 result frame.

import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';

import { maskSerial } from '../util/log.js';

import {
  Req,
  DataType,
  Cmd,
  STATION_CHANNEL,
  frameMessage,
  level1Key,
  zeroPad,
  ecbEncrypt,
  ecbDecrypt,
} from './codec.js';
import * as commands from './commands.js';
import {
  RECEIVE_BUFFER_BYTES,
  resolveLanIp,
  closeQuietly,
  bindMainSocket,
  describeLookupPaths,
  connectProgress,
  startCloudLookup,
  sendLookups,
  onRelayMessage,
  beginCheckCam,
} from './discovery.js';
import { P2PCommandError } from './errors.js';
import { onDatagram } from './inbound.js';
import {
  generateSessionRsa,
  decodeVideoFrame,
  rsaUnwrap,
} from './media-crypto.js';
import { waitAnswer } from './reliable.js';

export * as codec from './codec.js';
export { Cmd, DataType, STATION_CHANNEL } from './codec.js';
export { P2PCommandError } from './errors.js';

/** @typedef {import('./codec.js').Address} Address */
/** @typedef {import('./codec.js').DataFrameHeader} DataFrameHeader */
/** @typedef {{ debug: Function, info: Function, warn: Function, error: Function }} Logger */
/**
 * @typedef {object} P2PMessage
 * @property {number} commandId
 * @property {number} channel
 * @property {Buffer} data       decrypted body (media 1300/1301 left raw)
 * @property {any} [json]        parsed when the body is a NUL-terminated JSON object
 * @property {DataFrameHeader} header
 * @property {number} dataType   DRW data type it arrived on (0 DATA, 1 VIDEO, 2 CONTROL, 3 BINARY)
 * @property {Buffer} raw        body as received (before decryption)
 */
/**
 * @typedef {object} CommandResult
 * @property {number|null} code     device result code (0 = OK); null when only the DRW ACK was seen
 * @property {Buffer} [data]
 * @property {DataFrameHeader} [header]
 * @property {boolean} [ackOnly]
 */
/** @typedef {{resolve: Function, reject: Function, timer: any, settled?: boolean}} AnswerWaiter */

const DEFAULTS = Object.freeze({
  connectTimeoutMs: 45_000,
  /** with preferLan, how long LAN discovery runs alone before cloud lookup joins in */
  lanGraceMs: 3_000,
  lookupRetryMs: 1_000,
  heartbeatMs: 5_000,
  /** no datagram from the peer for this long → close('peer timeout') */
  peerSilenceMs: 30_000,
  commandTimeoutMs: 8_000,
  /** first retransmit of an un-ACKed DATA datagram; doubles per resend up to retransmitMaxMs */
  retransmitMs: 150,
  retransmitMaxMs: 1_000,
  /** give up retransmitting an un-ACKed DATA datagram after this long */
  retransmitDeadlineMs: 6_000,
  /** sendParam: resolve with {code:null, ackOnly:true} this long after the ACK if no result frame came */
  paramAckOnlyMs: 2_000,
  reorderWaitMs: 250,
  videoReorderWaitMs: 700,
  reorderMax: 128,
  audioRetransmitMs: 700,
  audioMaxSends: 2,
});

/** @type {Logger} */
const NOOP_LOG = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * eufy PPCS P2P session to one standalone camera.
 *
 * Events: 'connect' (), 'close' (err?), 'message' (P2PMessage), 'notify' ({cmd, payload, channel}),
 * 'gatewayInfo' ({cipherId, refused, data}), 'sendGap' ({dataType, seq}), 'audioGap' (seq), 'videoGap' ().
 */
export class P2PSession extends EventEmitter {
  /**
   * @param {object} opts
   * @param {any} opts.station            raw cloud record (p2p_did, station_sn/device_sn, dsk_key, app_conn, params, member)
   * @param {any} [opts.cloud]            EufyCloud, used for getDskKeys() when the record has no dsk_key, and userId
   * @param {Logger} [opts.log]
   * @param {boolean} [opts.preferLan]    LAN discovery first; cloud lookup joins after lanGraceMs (default true)
   * @param {boolean} [opts.lanOnly]      never use cloud lookup / relay
   * @param {string} [opts.lanIp]         camera LAN IP override (else params 1176 / local_ip / ip_addr)
   * @param {boolean} [opts.broadcast]    send LAN broadcast lookups (default true)
   * @param {string} [opts.accountId]     override for the admin user id carried by 1350 / int-param writes
   * @param {() => any} [opts.socketFactory] returns a dgram-like udp4 socket (tests)
   * @param {Partial<typeof DEFAULTS>} [opts.timing]
   * @param {import('../util/log.js').EventLog} [opts.eventLog] receives every inbound non-media frame
   */
  constructor(opts) {
    super();
    const st = opts.station ?? {};

    /** @type {any} */ this.station = st;
    this.cloud = opts.cloud;
    /** @type {Logger} */ this.log = opts.log ?? NOOP_LOG;
    this.eventLog = opts.eventLog;
    this.preferLan = opts.preferLan !== false;
    this.lanOnly = !!opts.lanOnly;
    this.broadcast = opts.broadcast !== false;
    this.timing = { ...DEFAULTS, ...opts.timing };
    this.socketFactory =
      opts.socketFactory ?? (() => dgram.createSocket('udp4'));
    /** @type {string} */ this.stationSn =
      st.station_sn || st.device_sn || st.sn || st.stationSn || '';
    /** @type {string} */ this.did = st.p2p_did || st.p2pDid || '';

    if (!this.did) throw new Error('P2PSession: station record has no p2p_did');

    if (!this.stationSn)
      throw new Error('P2PSession: station record has no serial');
    this.lanIp = resolveLanIp(st, opts.lanIp);
    this._accountIdOverride = opts.accountId;
    /** level-1 AES-128-ECB key (derived from sn + DID) */
    this.level1Key = level1Key(this.stationSn, this.did);
    this.tag = `[p2p ${maskSerial(this.stationSn)}]`;

    /** @type {any} */ this.socket = undefined;
    /** @type {any[]} */ this.probeSockets = [];
    /** @type {Address|undefined} */ this.peer = undefined;
    this._connected = false;
    /** @type {Promise<void>|undefined} */ this._connecting = undefined;
    this._closed = true;
    this.generation = 0;
    /** @type {{ cipherId: number, refused: boolean, data: Buffer }|undefined} */ this.gatewayInfo =
      undefined;
    /** @type {import('./media-crypto.js').SessionRsa|undefined} */ this.rsa =
      undefined;
    /** @type {NodeJS.Timeout|undefined} */ this.lookupTimer = undefined;
    /** @type {NodeJS.Timeout|undefined} */ this.heartbeatTimer = undefined;
    /** how the current connection was established ('LAN', 'P2P hole punch', 'relay') */
    this.connectedVia = '';
    this._resetState();
  }

  _resetState() {
    this.seq = {
      [DataType.DATA]: 0,
      [DataType.VIDEO]: 0,
      [DataType.CONTROL]: 0,
      [DataType.BINARY]: 0,
    };
    /** @type {Map<string, import('./reliable.js').RetainedDatagram>} */
    this.retained = new Map();
    /** @type {NodeJS.Timeout|undefined} */ this.retransmitTimer = undefined;
    /** @type {Map<number, number>} */ this.lastSeqByType = new Map();
    /** @type {Map<number, {held: Map<number, Buffer>, timer?: NodeJS.Timeout}>} */ this.reorderByType =
      new Map();
    /** @type {Map<number, {header?: DataFrameHeader, chunks: Buffer[], byteLength: number}>} */
    this.pendingByType = new Map();
    /** @type {Map<string, AnswerWaiter[]>} */
    this.answerWaiters = new Map();
    /** @type {Map<string, Promise<unknown>>} */ this.queues = new Map();
    /** @type {Buffer|undefined} */ this.lastPongData = undefined;
    this.lastPeerAt = 0;
    /** @type {import('./discovery.js').RelayState|undefined} */ this.relay =
      undefined;
    /** @type {number|undefined} */ this.ackedRounds = undefined;
    /** @type {import('./discovery.js').CloudLookup|undefined} */ this.cloudLookup =
      undefined;
    /** @type {string|undefined} */ this.selfHost = undefined;
    this._broadcastFailed = false;
    /** @type {number|undefined} last P2P_REQ_ACK result from a lookup server (0 ok, -2 seen when the device is offline) */
    this.lastReqAckResult = undefined;
  }

  /** @returns {boolean} */
  get connected() {
    return this._connected;
  }

  /** Admin user id used in 1350 / int-param bodies. */
  get accountId() {
    return (
      this._accountIdOverride ??
      this.station?.member?.admin_user_id ??
      this.cloud?.userId ??
      ''
    );
  }

  /** Connected peer address (LAN IP or relay), for diagnostics. */
  get remoteAddress() {
    return this.peer ? { ...this.peer } : undefined;
  }

  /** Whether connect attempt `gen` is over (superseded, connected or closed). @param {number} gen */
  _isStale(gen) {
    return gen !== this.generation || this._connected || this._closed;
  }

  // ── connect / close ────────────────────────────────────────────────────────────────────────

  /** @returns {Promise<void>} */
  connect() {
    if (this._connected) return Promise.resolve();

    if (this._connecting) return this._connecting;
    this._connecting = this._connect().finally(() => {
      this._connecting = undefined;
    });

    return this._connecting;
  }

  async _connect() {
    this._resetState();
    this._closed = false;
    this.gatewayInfo = undefined;
    const gen = ++this.generation;
    const startedAt = Date.now();

    const socket = this.socketFactory();

    this.socket = socket;
    socket.on(
      'message',
      (/** @type {Buffer} */ msg, /** @type {any} */ rinfo) =>
        this._onMessage(msg, rinfo, socket),
    );
    socket.on('error', (/** @type {Error} */ e) =>
      this.log.debug(`${this.tag} socket error: ${e.message}`),
    );
    await bindMainSocket(socket);

    return this._awaitConnected(gen, startedAt);
  }

  /**
   * Run discovery until 'connect', abort or the connect timeout.
   * @param {number} gen @param {number} startedAt
   * @returns {Promise<void>}
   */
  _awaitConnected(gen, startedAt) {
    return new Promise((resolve, reject) => {
      /** @type {NodeJS.Timeout|undefined} */
      let timer;
      /** @type {NodeJS.Timeout|undefined} */
      let cloudTimer;
      /** @param {Error} [err] */
      const done = (err) => {
        this.off('connect', onConnect);
        this.off('_aborted', onAbort);
        clearTimeout(timer);
        clearTimeout(cloudTimer);

        if (err) reject(err);
        else resolve(undefined);
      };
      const onConnect = () => {
        this.log.info(
          `${this.tag} connected via ${this.connectedVia} to ${this.peer?.host}:${this.peer?.port} in ${Date.now() - startedAt} ms`,
        );
        done();
      };
      const onAbort = () =>
        done(
          new P2PCommandError('P2P connect aborted (session closed)', {
            code: 'ECLOSED',
          }),
        );

      if (this._connected) return done();

      if (this._closed) return onAbort();
      this.on('connect', onConnect);
      this.once('_aborted', onAbort);
      timer = setTimeout(() => {
        const err = new P2PCommandError(
          `P2P connect timeout after ${this.timing.connectTimeoutMs} ms (${connectProgress(this)})`,
          { code: 'ETIMEDOUT' },
        );

        done(err);
        this._shutdown(err, false);
      }, this.timing.connectTimeoutMs);

      this.log.debug(`${this.tag} lookup paths: ${describeLookupPaths(this)}`);
      this._sendLookups();
      this.lookupTimer = setInterval(
        () => this._sendLookups(),
        this.timing.lookupRetryMs,
      );
      cloudTimer = this._scheduleCloudLookup(gen);
    });
  }

  /**
   * Start the cloud lookup now, or after lanGraceMs when LAN discovery goes first.
   * @param {number} gen
   * @returns {NodeJS.Timeout|undefined}
   */
  _scheduleCloudLookup(gen) {
    if (this.lanOnly) return undefined;
    const startCloud = () => {
      if (this._isStale(gen) || this.lanOnly) return;
      startCloudLookup(this, gen).catch((/** @type {unknown} */ e) =>
        this.log.debug(
          `${this.tag} cloud lookup setup failed: ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
    };

    if (this.preferLan && (this.lanIp || this.broadcast))
      return setTimeout(startCloud, this.timing.lanGraceMs);
    startCloud();

    return undefined;
  }

  _sendLookups() {
    sendLookups(this);
  }

  /** @param {Buffer} msg @param {{address: string, port: number}} rinfo */
  _onRelayMessage(msg, rinfo) {
    onRelayMessage(this, msg, rinfo);
  }

  /** @param {Address} addr @param {any} socket */
  _beginCheckCam(addr, socket) {
    beginCheckCam(this, addr, socket);
  }

  /** Make `socket` the session socket and close every other discovery socket. @param {any} socket */
  _adoptSocket(socket) {
    for (const probe of this.probeSockets) {
      if (probe === socket) continue;
      probe.removeAllListeners('message');
      closeQuietly(probe);
    }

    this.probeSockets = [];

    if (this.socket === socket) return;
    this.socket?.removeAllListeners('message');
    closeQuietly(this.socket);
    this.socket = socket;
    try {
      socket.setRecvBufferSize?.(RECEIVE_BUFFER_BYTES);
    } catch {
      /* best effort */
    }
  }

  /** @param {Address} addr @param {any} socket @param {string} via */
  _onConnected(addr, socket, via) {
    if (this._connected || this._closed) return;
    this._adoptSocket(socket);
    clearInterval(this.lookupTimer);
    this.relay = undefined;
    this.peer = addr;
    this.connectedVia = via;
    this._connected = true;
    this.lastPeerAt = Date.now();
    // Nudge the station (gateway info), then heartbeat.
    this.sendVoid(Cmd.GATEWAYINFO, STATION_CHANNEL);
    this._send(addr, Req.PING, this.lastPongData);
    this.heartbeatTimer = setInterval(
      () => this._heartbeat(),
      this.timing.heartbeatMs,
    );
    this.heartbeatTimer.unref();
    this.emit('connect');
  }

  _heartbeat() {
    if (!this.peer) return;

    if (Date.now() - this.lastPeerAt > this.timing.peerSilenceMs) {
      this._shutdown(
        new Error(`P2P peer silent for ${this.timing.peerSilenceMs} ms`),
        true,
      );

      return;
    }

    this._send(this.peer, Req.PING, this.lastPongData);
  }

  /** Send END and close the socket. Safe to call repeatedly. */
  close() {
    this._shutdown(undefined, true);
  }

  _stopTimers() {
    clearInterval(this.lookupTimer);
    clearInterval(this.heartbeatTimer);
    clearInterval(this.retransmitTimer);
    this.retransmitTimer = undefined;
    for (const r of this.reorderByType.values()) clearTimeout(r.timer);
  }

  /** Give up every retained datagram and reject every answer waiter. @param {Error|undefined} err */
  _failPending(err) {
    const retained = [...this.retained.values()];

    this.retained.clear();
    for (const r of retained) r.onGiveUp?.();
    for (const [, list] of this.answerWaiters)
      for (const w of list) {
        clearTimeout(w.timer);
        w.reject(
          new P2PCommandError('P2P session closed', {
            code: 'ECLOSED',
            cause: err,
          }),
        );
      }

    this.answerWaiters.clear();
  }

  /** Detach the socket; send END first when asked and connected. @param {boolean} sendEnd */
  _releaseSocket(sendEnd) {
    const socket = this.socket;
    const peer = this.peer;

    this.socket = undefined;
    this.peer = undefined;
    const closeSock = () => closeQuietly(socket);

    if (!socket || !peer || !sendEnd) return closeSock();
    try {
      socket.send(frameMessage(Req.END), peer.port, peer.host, closeSock);
    } catch {
      closeSock();
    }
  }

  /**
   * @param {Error|undefined} err
   * @param {boolean} sendEnd
   */
  _shutdown(err, sendEnd) {
    if (this._closed) return;
    const wasConnected = this._connected;

    this._closed = true;
    this._connected = false;
    this.generation++;
    this._stopTimers();
    for (const probe of this.probeSockets) closeQuietly(probe);
    this.probeSockets = [];
    this._failPending(err);
    this._releaseSocket(sendEnd && wasConnected);
    this.emit('_aborted');

    if (!wasConnected) {
      if (err) this.log.debug(`${this.tag} ${err.message}`);

      return;
    }

    if (err) this.log.warn(`${this.tag} disconnected: ${err.message}`);
    else this.log.info(`${this.tag} closed`);
    this.emit('close', err);
  }

  // ── inbound ────────────────────────────────────────────────────────────────────────────────

  /** @param {Buffer} msg @param {{address: string, port: number}} rinfo @param {any} socket */
  _onMessage(msg, rinfo, socket) {
    onDatagram(this, msg, rinfo, socket);
  }

  /**
   * Settle the oldest answer waiter for (commandId, channel); false when none was waiting.
   * @param {number} commandId
   * @param {number} channel
   * @param {number} code
   * @param {P2PMessage} m
   */
  _settleAnswer(commandId, channel, code, m) {
    const k = `${commandId}:${channel}`;
    const list = this.answerWaiters.get(k);
    const w = list?.shift();

    if (list && !list.length) this.answerWaiters.delete(k);

    if (!w) return false;
    clearTimeout(w.timer);
    w.resolve({ code, data: m.data, header: m.header });

    return true;
  }

  // ── outbound primitives ─────────────────────────────────────────────────────────────────────

  /**
   * @param {Address} addr
   * @param {number} type
   * @param {Buffer} [payload]
   * @param {any} [socket]
   */
  _send(addr, type, payload, socket = this.socket) {
    if (!socket || addr.port < 1 || addr.port > 65535) return;
    try {
      socket.send(
        frameMessage(type, payload),
        addr.port,
        addr.host,
        (/** @type {Error|null} */ err) => this._onSendError(addr, err),
      );
    } catch (e) {
      this.log.debug(
        `${this.tag} send threw: ${/** @type {Error} */ (e).message}`,
      );
    }
  }

  /** @param {Address} addr @param {Error|null} err */
  _onSendError(addr, err) {
    if (!err) return;

    if (addr.host !== '255.255.255.255') {
      this.log.debug(
        `${this.tag} send error to port ${addr.port}: ${err.message}`,
      );

      return;
    }

    // No broadcast-capable interface (VPN / hotspot): stop broadcasting for this connect.
    if (!this._broadcastFailed)
      this.log.debug(
        `${this.tag} LAN broadcast unavailable (${err.message}); unicast/cloud only`,
      );
    this._broadcastFailed = true;
  }

  /**
   * Send one XZYH command as a DRW DATA datagram, retained and retransmitted until ACKed.
   * The low-level hook for the media module.
   *
   * @param {object} o
   * @param {number} o.commandId
   * @param {Buffer} [o.body]          bytes after the 10-byte payload header (already encrypted if needed)
   * @param {number} [o.channel]
   * @param {number} [o.signCode]      0 clear, 1 level-1 (set automatically when encrypt is true)
   * @param {boolean} [o.encrypt]      level-1 ECB the body (zero-padded) and set signCode 1
   * @param {number} [o.dataType]      DRW data type (0 DATA, 1 VIDEO) — each has its own seq counter
   * @param {[number, number]} [o.magic] header bytes 10-11 (default [1, 0])
   * @param {number} [o.type]          header byte 14 (e.g. 11 for the level-1 live start)
   * @param {import('./reliable.js').ReliablePolicy} [o.reliable] default true
   * @returns {{ seq: number, acked: Promise<boolean> }} `acked` resolves true on DRW ACK, false on give-up
   */
  sendCommand(o) {
    return commands.sendCommand(this, o);
  }

  /**
   * Void (no-arg) command, e.g. 1139 stream keepalive, 1100 gateway info.
   * @param {number} commandId
   * @param {number} [channel]
   */
  sendVoid(commandId, channel = STATION_CHANNEL) {
    return commands.sendVoid(this, commandId, channel);
  }

  /**
   * Register an answer waiter for the next result frame on (commandId, channel).
   * @param {number} commandId
   * @param {number} channel
   * @param {number} [timeoutMs]
   * @returns {{ promise: Promise<CommandResult>, cancel: () => void }}
   */
  waitAnswer(commandId, channel, timeoutMs = this.timing.commandTimeoutMs) {
    return waitAnswer(this, commandId, channel, timeoutMs);
  }

  // ── public command API ─────────────────────────────────────────────────────────────────────

  /**
   * 1700 CONTROL wrapper `{commandType: subCmd, data}`, level-1.
   * @param {number} subCmd
   * @param {unknown} data
   * @param {{ channel?: number, timeoutMs?: number }} [opts]
   * @returns {Promise<CommandResult>}
   */
  sendJson(subCmd, data, opts = {}) {
    return commands.sendJson(this, subCmd, data, opts);
  }

  /**
   * 1350 SET_PAYLOAD `{account_id, cmd: subCmd, mChannel, mValue3: 0, payload}`, level-1.
   * @param {number} subCmd
   * @param {unknown} payload
   * @param {{ channel?: number, timeoutMs?: number, mValue3?: number }} [opts]
   * @returns {Promise<CommandResult>}
   */
  sendPayload(subCmd, payload, opts = {}) {
    return commands.sendPayload(this, subCmd, payload, opts);
  }

  /**
   * Direct int param (the SDK's level-1 "auto"/int-string form): outer command = paramId, body
   * ECB(`[channel u32][value u32][account_id 128]`). Resolves on a result frame for paramId, or —
   * when the device only ACKs the datagram — with `{code: null, ackOnly: true}` after paramAckOnlyMs.
   * @param {number} paramId
   * @param {number} value
   * @param {{ channel?: number, timeoutMs?: number, ackOnlyMs?: number }} [opts]
   * @returns {Promise<CommandResult>}
   */
  sendParam(paramId, value, opts = {}) {
    return commands.sendParam(this, paramId, value, opts);
  }

  /**
   * Escape hatch: send `buffer` as the body of `commandId` (clear unless `encrypt`).
   * expectAnswer=true → resolves on the result frame (P2PCommandError on refusal/timeout);
   * expectAnswer=false → resolves `{code: null, ackOnly: true}` on DRW ACK (rejects if never ACKed).
   * Non-DATA `dataType` ('video' or 1): fire-and-forget on that channel's own sequence counter with
   * bounded retransmit (audioRetransmitMs × audioMaxSends); resolves immediately.
   * @param {number} commandId
   * @param {Buffer} buffer
   * @param {import('./commands.js').RawOptions} [opts]
   * @returns {Promise<CommandResult>}
   */
  sendRaw(commandId, buffer = Buffer.alloc(0), opts = {}) {
    return commands.sendRaw(this, commandId, buffer, opts);
  }

  // ── media helpers ──────────────────────────────────────────────────────────────────────────

  /** Level-1 encrypt (zero-padded AES-128-ECB). @param {Buffer} buf */
  level1Encrypt(buf) {
    return ecbEncrypt(zeroPad(buf), this.level1Key);
  }

  /** Level-1 decrypt (input must be 16-aligned). @param {Buffer} buf */
  level1Decrypt(buf) {
    return ecbDecrypt(buf, this.level1Key);
  }

  /**
   * Hex RSA-1024 modulus to put in a live start's `encryptkey`; the matching private key is kept for
   * decodeVideoFrame(). Generated once per session object.
   */
  rsaModulus() {
    this.rsa ??= generateSessionRsa();

    return this.rsa.modulusHex;
  }

  /**
   * Unwrap a 1300 video frame body: `[len u32 LE]…` 22-byte header; when signCode > 0 and len ≥ 128,
   * bytes 22..150 are the RSA-wrapped AES key and the first 128 bytes at 151 are AES-ECB.
   * Returns the elementary-stream bytes, or undefined when the key cannot be unwrapped.
   * @param {Buffer} data
   * @param {number} signCode
   */
  decodeVideoFrame(data, signCode) {
    return decodeVideoFrame(this.rsa, data, signCode);
  }

  /**
   * PKCS#1 v1.5 unwrap via RSA_NO_PADDING + manual unpad (Node 20.11+ refuses PKCS1 privateDecrypt).
   * @param {Buffer} wrapped
   */
  _rsaUnwrap(wrapped) {
    return rsaUnwrap(this.rsa, wrapped);
  }

  /**
   * Outbound talk-back audio (1301 on the VIDEO data type): `[len u32][channel u32][8 zero]` + ADTS,
   * clear. Retransmitted at audioRetransmitMs, at most audioMaxSends sends ('sendGap' on loss).
   * @param {number} channel
   * @param {Buffer} adts
   */
  sendAudioFrame(channel, adts) {
    if (!this._connected) return undefined;

    return commands.sendAudioFrame(this, channel, adts);
  }

  /** Void 1139 stream keepalive on `channel`. @param {number} [channel] */
  sendLiveKeepalive(channel = 0) {
    if (!this._connected) return undefined;

    return this.sendVoid(Cmd.STREAM_KEEPALIVE, channel).acked;
  }

  /**
   * Stop live media (1004) at the session's level: a level-1 (keyless) session sends the void 1004
   * on the channel, as the reference does; a session whose gateway info offered cipher 0 or refused
   * level-2 sends the clear `[channel u32 LE]` body instead.
   * @param {number} [channel]
   */
  stopLiveMedia(channel = 0) {
    if (!this._connected) return undefined;

    return commands.stopLiveMedia(this, channel);
  }

  /** Outbound DATA datagrams still awaiting ACK, per data type. */
  get inFlight() {
    /** @type {Record<number, number>} */
    const out = {};

    for (const r of this.retained.values())
      out[r.dataType] = (out[r.dataType] ?? 0) + 1;

    return out;
  }
}

export default P2PSession;
