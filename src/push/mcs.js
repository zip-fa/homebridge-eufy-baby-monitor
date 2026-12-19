// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
/**
 * MCS client: persistent TLS connection to mtalk.google.com:5228, login with the check-in
 * androidId/securityToken, heartbeats + silence detection, DataMessageStanza delivery,
 * persistent-id acking (reported in the next LoginRequest), reconnect with backoff.
 *
 * Events: 'connect' (), 'disconnect' (), 'data' (stanza), 'error' (Error), 'loginFailed' (count, error)
 */
import { EventEmitter } from 'node:events';
import tls from 'node:tls';

import {
  MCS_TAG,
  McsFrameParser,
  frameMcs,
  encodeLoginRequest,
  decodeLoginResponse,
  encodeHeartbeat,
  decodeHeartbeat,
  decodeDataMessageStanza,
  decodeStreamError,
} from './proto.js';

export const MCS_HOST = 'mtalk.google.com';
export const MCS_PORT = 5228;
const HEARTBEAT_MS = 4 * 60 * 1000;
const SILENCE_MS = HEARTBEAT_MS + 90 * 1000;
const CONNECT_TIMEOUT_MS = 30_000;
const MAX_IDS = 200;

export class McsClient extends EventEmitter {
  /**
   * @param {{ androidId: string, securityToken: string }} creds
   * @param {{ log?: any, persistentIds?: string[], host?: string, port?: number, connectFn?: Function }} [opts]
   */
  constructor(creds, opts = {}) {
    super();
    this.creds = creds;
    this.log = opts.log;
    this.host = opts.host ?? MCS_HOST;
    this.port = opts.port ?? MCS_PORT;
    this.connectFn = opts.connectFn ?? tls.connect;
    /** Persistent ids received but not yet acknowledged to the server (sent in next LoginRequest). */
    this.persistentIds = [...(opts.persistentIds ?? [])];
    /** Recently seen ids for de-duplication of re-deliveries. */
    this.seen = new Set(this.persistentIds);
    this.reportedIds = 0;
    this.loggedIn = false;
    this.closing = true;
    this.lastRx = 0;
    this.retry = 0;
    this.loginFailures = 0;
    /** @type {tls.TLSSocket|undefined} */
    this.socket = undefined;
    this.parser = new McsFrameParser((tag, body) => this.onFrame(tag, body));
    /** @type {Map<number, (body: Buffer) => void>} */
    this.frameHandlers = new Map([
      [
        MCS_TAG.HeartbeatAck,
        () => this.log?.debug?.('[push] MCS heartbeat ack'),
      ],
      [MCS_TAG.LoginResponse, (b) => this.onLoginResponse(b)],
      [MCS_TAG.HeartbeatPing, (b) => this.onHeartbeatPing(b)],
      [MCS_TAG.DataMessageStanza, (b) => this.onDataMessage(b)],
      [MCS_TAG.StreamErrorStanza, (b) => this.onStreamError(b)],
      [MCS_TAG.Close, () => this.onServerClose()],
    ]);
  }

  connect() {
    this.closing = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.parser.reset();
    this.loggedIn = false;
    const socket = /** @type {tls.TLSSocket} */ (
      this.connectFn(this.port, this.host, { servername: this.host })
    );

    this.socket = socket;
    socket.setKeepAlive(true, 60_000);
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => {
      if (!this.loggedIn) {
        this.log?.debug?.('[push] MCS connect/login timeout');
        socket.destroy();
      }
    });
    socket.on('secureConnect', () => {
      this.log?.debug?.('[push] MCS TLS connected, logging in');
      this.reportedIds = this.persistentIds.length;
      socket.write(
        frameMcs(
          MCS_TAG.LoginRequest,
          encodeLoginRequest({
            ...this.creds,
            persistentIds: this.persistentIds,
          }),
          true,
        ),
      );
    });
    socket.on('data', (d) => {
      try {
        this.parser.push(d);
      } catch (e) {
        this.log?.warn?.(
          `[push] MCS parse error: ${/** @type {Error} */ (e).message}`,
        );
        socket.destroy();
      }
    });
    socket.on('error', (e) =>
      this.log?.debug?.(`[push] MCS socket error: ${e.message}`),
    );
    socket.on('close', () => {
      if (this.socket === socket) this.onClose();
    });
  }

  /** @param {number} tag @param {Buffer} body */
  onFrame(tag, body) {
    this.lastRx = Date.now();
    // IqStanza, HeartbeatAck etc. need no action.
    this.frameHandlers.get(tag)?.(body);
  }

  /** @param {Buffer} body */
  onLoginResponse(body) {
    const r = decodeLoginResponse(body);

    if (r.error) {
      this.onLoginError(r.error);

      return;
    }

    this.loggedIn = true;
    this.retry = 0;
    this.loginFailures = 0;
    this.socket?.setTimeout(0);
    // Ids reported in the LoginRequest are now acknowledged by the server.
    this.persistentIds = this.persistentIds.slice(this.reportedIds);
    this.reportedIds = 0;
    this.startHeartbeat();
    this.log?.info?.('[push] MCS connected');
    this.emit('connect');
  }

  /** @param {Buffer} body */
  onHeartbeatPing(body) {
    const p = decodeHeartbeat(body);

    this.log?.debug?.('[push] MCS heartbeat ping from server, acking');
    this.write(
      MCS_TAG.HeartbeatAck,
      encodeHeartbeat(
        p.lastStreamIdReceived
          ? { lastStreamIdReceived: p.lastStreamIdReceived }
          : {},
      ),
    );
  }

  /** @param {Buffer} body */
  onDataMessage(body) {
    const m = decodeDataMessageStanza(body);

    if (m.persistentId && !this.rememberId(m.persistentId)) return; // re-delivery
    this.emit('data', m);
  }

  /**
   * Track a received persistent id. @param {string} id
   * @returns {boolean} false when the id was already seen
   */
  rememberId(id) {
    if (this.seen.has(id)) return false;
    this.seen.add(id);

    if (this.seen.size > MAX_IDS)
      this.seen.delete(/** @type {string} */ (this.seen.values().next().value));
    this.persistentIds.push(id);

    if (this.persistentIds.length > MAX_IDS)
      this.persistentIds.splice(0, this.persistentIds.length - MAX_IDS);

    return true;
  }

  /** @param {Buffer} body */
  onStreamError(body) {
    this.log?.warn?.(
      `[push] MCS stream error: ${JSON.stringify(decodeStreamError(body))}`,
    );
    this.socket?.destroy();
  }

  onServerClose() {
    this.log?.debug?.('[push] MCS server sent Close');
    this.socket?.destroy();
  }

  /** @param {any} error */
  onLoginError(error) {
    this.loginFailures++;
    this.log?.warn?.(
      `[push] MCS login rejected (${this.loginFailures}): ${JSON.stringify(error)}`,
    );
    this.emit('loginFailed', this.loginFailures, error);
    this.socket?.destroy();
  }

  /** @param {number} tag @param {Buffer} body */
  write(tag, body) {
    if (this.socket && !this.socket.destroyed)
      this.socket.write(frameMcs(tag, body));
  }

  startHeartbeat() {
    clearInterval(this.hbTimer);
    this.hbTimer = setInterval(() => {
      if (!this.socket || !this.loggedIn) return;

      if (Date.now() - this.lastRx >= SILENCE_MS) {
        this.log?.debug?.('[push] MCS silent too long — reconnecting');
        this.socket.destroy();

        return;
      }

      this.log?.debug?.('[push] MCS heartbeat ping');
      this.write(MCS_TAG.HeartbeatPing, encodeHeartbeat());
    }, HEARTBEAT_MS);
    this.hbTimer.unref();
  }

  onClose() {
    clearInterval(this.hbTimer);
    const was = this.loggedIn;

    this.loggedIn = false;
    this.socket = undefined;

    if (was) {
      this.log?.info?.('[push] MCS disconnected');
      this.emit('disconnect');
    }

    if (!this.closing) this.scheduleReconnect();
  }

  /** Backoff: 5 s, 10 s, 20 s … capped at 5 min, ±20 % jitter. */
  backoffMs() {
    const base = Math.min(5000 * 2 ** this.retry, 300_000);

    return Math.round(base * (0.8 + Math.random() * 0.4));
  }

  scheduleReconnect() {
    if (this.reconnectTimer) return;
    const delay = this.backoffMs();

    this.retry++;
    this.log?.info?.(
      `[push] MCS reconnect #${this.retry} in ${Math.round(delay / 1000)} s`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;

      if (!this.closing) this.connect();
    }, delay);
  }

  /** Ids still to be acknowledged (persist these). */
  getPersistentIds() {
    return [...this.persistentIds];
  }

  close() {
    this.closing = true;
    clearInterval(this.hbTimer);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const s = this.socket;

    this.socket = undefined;
    this.loggedIn = false;
    s?.destroy();
  }
}
