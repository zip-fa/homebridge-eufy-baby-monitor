// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
/**
 * Live stream over a `P2PSession`: one upstream `LiveSource` per (session, channel), shared by any number
 * of `LiveHandle` consumers (reference counted; the camera is stopped when the last handle stops).
 *
 * @module media/live
 */
import { EventEmitter } from 'node:events';
import { inspect } from 'node:util';

import { AAC_SAMPLE_RATE, buildAdtsHeader, parseAdtsHeader } from './adts.js';
import { sniffCodec, updatedParamSets } from './annexb.js';
import {
  AccessUnitAssembler,
  CMD_AUDIO_FRAME,
  CMD_VIDEO_FRAME,
  MediaKeyPair,
  decodeVideoPayload,
  parseAudioFrame,
} from './frames.js';
import {
  CMD_START_LIVE,
  describeRefusal,
  sendKeepalive,
  sendStop,
  startLiveData,
} from './session-io.js';

const SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025,
  8000, 7350,
];
const noopLog = { debug() {}, info() {}, warn() {}, error() {} };
/** End reasons that mean the camera stopped delivering (logged at warn). */
const END_WARN_REASONS = new Set(['no-media', 'stalled']);

/** Media keys are per session: the `encryptkey` is regenerated only when the session object changes. */
const keysBySession = new WeakMap();

/** Render a close/end reason for the debug log. @param {unknown} e */
function describeError(e) {
  if (e instanceof Error) return e.toString();

  return typeof e === 'string' ? e : inspect(e);
}

/** @type {WeakMap<object, Map<number, LiveSource>>} */
const sources = new WeakMap();

/** @param {object} session */
export function mediaKeysFor(session) {
  let k = keysBySession.get(session);

  if (!k) {
    k = new MediaKeyPair();
    keysBySession.set(session, k);
  }

  return k;
}

/** The running/starting source for a session channel, if any. @param {object} session @param {number} channel */
export function activeSource(session, channel) {
  const s = sources.get(session)?.get(channel);

  return s && !s.ended ? s : undefined;
}

/**
 * @typedef {object} LiveOptions
 * @property {number} [channel=0]
 * @property {any} [quality]           accepted for API symmetry; the E21 start has no quality knob (video_type 12)
 * @property {string} [accountId]      account id for the start JSON; defaults to session.accountId / session.cloud.userId
 * @property {number} [keepAliveMs=3000]  1139 keepalive period; 0 disables
 * @property {number} [firstFrameTimeoutMs=15000]  end('no-media') if no video arrives in time; 0 disables
 * @property {number} [stallTimeoutMs=10000]       end('stalled') if video stops for this long; 0 disables
 * @property {{debug:Function,info:Function,warn:Function,error:Function}} [log]
 */

export class LiveSource extends EventEmitter {
  /** @param {any} session @param {LiveOptions} opts */
  constructor(session, opts = {}) {
    super();
    this.session = session;
    this.channel = opts.channel ?? 0;
    this.opts = opts;
    this.log = opts.log ?? noopLog;
    this.keys = mediaKeysFor(session);
    /** @type {Set<LiveHandle>} */
    this.handles = new Set();
    this.ended = false;
    this.started = false;
    /** @type {'h264'|'h265'|undefined} */
    this.codec = undefined;
    /** @type {import('./annexb.js').ParamSets|undefined} */
    this.paramSets = undefined;
    this.width = 0;
    this.height = 0;
    this.fps = 0;
    this.lastVideoAt = 0;
    this.awaitingKeyframe = true;
    this.assembler = new AccessUnitAssembler((d) => {
      this.awaitingKeyframe = true;
      (d.count === 1 ? this.log.warn : this.log.debug).call(
        this.log,
        `[media] dropped incomplete access unit (${d.carried} B in ${d.chunks} frame(s), ${d.count} so far)`,
      );
    });
    this._onMessage = (m) => this.onMessage(m);
    this._onClose = (err) => this.end('session-closed', err);
    this._onGap = () => {
      this.log.debug(
        `[media] video gap on channel ${this.channel}; waiting for the next keyframe`,
      );
      this.assembler.discard();
      this.awaitingKeyframe = true;
    };

    /** @type {Promise<void>|undefined} */
    this.ready = undefined;
    this.startedAt = 0;
    this.gotAudio = false;
  }

  /** Send the start and attach listeners. Rejects when the camera refuses (e.g. -128 with privacy on). */
  start() {
    if (this.ready) return this.ready;
    const s = this.session;

    s.on('message', this._onMessage);
    s.on('close', this._onClose);
    s.on('videoGap', this._onGap);
    const accountId =
      this.opts.accountId ?? s.accountId ?? s.cloud?.userId ?? '';
    const data = startLiveData({
      channel: this.channel,
      accountId,
      encryptkey: this.keys.modulusHex,
    });

    this.startedAt = Date.now();
    this.log.debug(`[media] starting live on channel ${this.channel}`);

    this.ready = Promise.resolve()
      .then(() => s.sendJson(CMD_START_LIVE, data, { channel: this.channel }))
      .then(
        () => {
          if (this.ended)
            throw new Error(
              `live stream ended before start completed (${this.endReason})`,
            );
          this.started = true;
          this.armTimers();
          this.log.info(
            `[media] live started on channel ${this.channel} in ${Date.now() - this.startedAt} ms`,
          );
        },
        (e) => {
          const err = describeRefusal(e, 'live start');

          this.log.warn(`[media] ${err.message}`);
          this.detach();
          this.ended = true;
          this.endReason = 'start-failed';
          sources.get(s)?.delete(this.channel);
          throw err;
        },
      );

    return this.ready;
  }

  armTimers() {
    const ka = this.opts.keepAliveMs ?? 3000;

    if (ka > 0) {
      this.kaTimer = setInterval(
        () =>
          sendKeepalive(this.session, this.channel, (e) =>
            this.log.debug(`[media] keepalive failed: ${String(e)}`),
          ),
        ka,
      );
      this.kaTimer.unref();
    }

    const first = this.opts.firstFrameTimeoutMs ?? 15000;
    const stall = this.opts.stallTimeoutMs ?? 10000;
    const startedAt = Date.now();

    if (first > 0 || stall > 0) {
      this.watchTimer = setInterval(() => {
        const now = Date.now();

        if (!this.lastVideoAt) {
          if (first > 0 && now - startedAt >= first) this.end('no-media');
        } else if (stall > 0 && now - this.lastVideoAt >= stall)
          this.end('stalled');
      }, 500);
      this.watchTimer.unref();
    }
  }

  /** @param {{commandId:number, channel?:number, data:Buffer, header?:any, signCode?:number}|undefined} m */
  onMessage(m) {
    if (this.ended || !m || !Buffer.isBuffer(m.data)) return;
    // No channel filter: an own-session camera may tag its media with a different channel than it was started on.
    try {
      if (m.commandId === CMD_VIDEO_FRAME) this.onVideo(m);
      else if (m.commandId === CMD_AUDIO_FRAME) this.onAudio(m);
    } catch (e) {
      this.broadcast('error', e instanceof Error ? e : new Error(String(e)));
    }
  }

  onVideo(m) {
    const signCode = m.header?.signCode ?? m.signCode;
    const units = this.assembler.push(m.data, (p) =>
      decodeVideoPayload(p, signCode, this.keys),
    );

    for (const u of units) {
      if (this.awaitingKeyframe) {
        if (!u.keyframe) continue;
        this.awaitingKeyframe = false;
      }

      this.applyUnitMeta(u);

      if (!this.lastVideoAt) this.logFirstVideo();
      this.lastVideoAt = Date.now();
      const frame = {
        codec: this.codec ?? 'h265',
        data: u.data,
        keyframe: u.keyframe,
        timestamp: this.lastVideoAt,
        sourceTimestamp: u.timestamp,
        width: this.width,
        height: this.height,
        fps: this.fps,
      };

      for (const h of this.handles) h._video(frame);
    }
  }

  logFirstVideo() {
    this.log.info(
      `[media] first video frame on channel ${this.channel} after ${Date.now() - this.startedAt} ms: ${this.codec ?? 'unknown codec'} ${this.width}x${this.height} @ ${this.fps} fps`,
    );
  }

  /** Track codec, parameter sets and geometry from an emitted access unit. @param {{keyframe:boolean, data:Buffer, width:number, height:number, fps:number}} u */
  applyUnitMeta(u) {
    if (u.keyframe) {
      this.codec = sniffCodec(u.data) ?? this.codec;
      this.paramSets = updatedParamSets(u.data, this.paramSets);
    }

    if (u.width > 0) this.width = u.width;

    if (u.height > 0) this.height = u.height;

    if (u.fps > 0) this.fps = u.fps;
  }

  onAudio(m) {
    const a = parseAudioFrame(m.data);

    if (!a || !a.payload.length) return;

    if (!a.codec) {
      this.log.debug(
        `[media] dropping audio frame with unknown codec id ${a.codecId}`,
      );

      return;
    }

    let data = a.payload;
    let sampleRate = a.codec === 'g711a' ? 8000 : AAC_SAMPLE_RATE;
    let channels = 1;

    if (a.codec === 'aac-lc') {
      const h = parseAdtsHeader(data);

      if (h) {
        sampleRate = SAMPLE_RATES[h.frequencyIndex] ?? sampleRate;
        channels = h.channels || 1;
      } else {
        data = Buffer.concat([buildAdtsHeader(data.length), data]); // raw AU → ADTS
      }
    }

    const frame = {
      codec: a.codec,
      data,
      sampleRate,
      channels,
      timestamp: Date.now(),
    };

    if (!this.gotAudio) {
      this.gotAudio = true;
      this.log.info(
        `[media] first audio frame on channel ${this.channel}: ${a.codec} ${sampleRate} Hz, ${channels} ch`,
      );
    }

    for (const h of this.handles) h._audio(frame);
  }

  broadcast(event, arg) {
    for (const h of this.handles) h._emitSafe(event, arg);
  }

  /** @param {LiveHandle} h */
  release(h) {
    this.handles.delete(h);

    if (!this.handles.size) this.end('stopped');
  }

  detach() {
    const s = this.session;

    s.off?.('message', this._onMessage);
    s.off?.('close', this._onClose);
    s.off?.('videoGap', this._onGap);
    clearInterval(this.kaTimer);
    clearInterval(this.watchTimer);
  }

  /** Stop the upstream stream (1004) and end every handle. @param {string} reason @param {unknown} [err] */
  end(reason, err) {
    if (this.ended) return;
    this.ended = true;
    this.endReason = reason;
    this.detach();
    this.assembler.open = undefined;
    sources.get(this.session)?.delete(this.channel);

    if (reason !== 'session-closed') {
      sendStop(this.session, this.channel, (e) =>
        this.log.debug(`[media] stop failed: ${String(e)}`),
      );
    }

    const level = END_WARN_REASONS.has(reason) ? 'warn' : 'info';

    this.log[level](
      `[media] live ended on channel ${this.channel}: ${reason}${err ? ` (${describeError(err)})` : ''}`,
    );
    const handles = this.handles;

    this.handles = new Set();
    for (const h of handles) h._end(reason);
    this.emit('end', reason);
  }
}

/**
 * Consumer handle returned by {@link startLive}. Events: `video`, `audio`, `end` (reason), `error`.
 * A new handle receives video starting at the next keyframe.
 */
export class LiveHandle extends EventEmitter {
  /** @param {LiveSource} source */
  constructor(source) {
    super();
    this.source = source;
    this.channel = source.channel;
    this.ended = false;
    this.needKeyframe = true;
  }

  get codec() {
    return this.source.codec;
  }
  get paramSets() {
    return this.source.paramSets;
  }
  get width() {
    return this.source.width;
  }
  get height() {
    return this.source.height;
  }

  _video(f) {
    if (this.needKeyframe) {
      if (!f.keyframe) return;
      this.needKeyframe = false;
    }

    this.emit('video', f);
  }
  _audio(f) {
    this.emit('audio', f);
  }
  _emitSafe(event, arg) {
    if (event === 'error' && !this.listenerCount('error'))
      return this.source.log.warn(`[media] ${arg}`);
    this.emit(event, arg);
  }
  _end(reason) {
    if (this.ended) return;
    this.ended = true;
    this.emit('end', reason);
  }

  /** Detach this consumer; the camera stream stops when the last consumer stops. */
  stop() {
    if (this.ended) return;
    this._end('stopped');
    this.source.release(this);
  }
}

/**
 * Start (or join) the live stream of `opts.channel`.
 * @param {any} session P2PSession
 * @param {LiveOptions} [opts]
 * @returns {Promise<LiveHandle>}
 */
export async function startLive(session, opts = {}) {
  if (!session) throw new TypeError('startLive: session required');
  const channel = opts.channel ?? 0;
  let map = sources.get(session);

  if (!map) sources.set(session, (map = new Map()));
  let src = map.get(channel);

  if (!src || src.ended) {
    src = new LiveSource(session, { ...opts, channel });
    map.set(channel, src);
  }

  const handle = new LiveHandle(src);

  src.handles.add(handle); // count it before awaiting so a concurrent stop does not tear the source down
  try {
    await src.start();
  } catch (e) {
    src.handles.delete(handle);
    handle.ended = true;
    throw e;
  }

  if (src.ended) {
    handle._end(src.endReason ?? 'ended');
    throw new Error(`live stream ended during start (${src.endReason})`);
  }

  return handle;
}
