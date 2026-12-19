// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
/**
 * Talk-back (host → camera speaker). Opens the path with 1700/1001, paces whole AAC-LC 16 kHz mono ADTS
 * frames onto the wire at their playback rate (64 ms each, wall-clock pacer), closes with 1700/1002.
 *
 * The camera only plays host audio while a live media session is open, so a talk-back joins (or starts)
 * the shared live stream of its channel and releases it when it ends.
 *
 * @module media/talkback
 */
import { EventEmitter } from 'node:events';

import {
  AAC_FRAME_MS,
  AdtsFrameReader,
  MAX_AUDIO_FRAME_BYTES,
  describeAdts,
  isSupportedAdts,
  parseAdtsHeader,
} from './adts.js';
import { activeSource, startLive } from './live.js';
import {
  CMD_END_SPEAK,
  CMD_START_SPEAK,
  describeRefusal,
  fireAndForget,
  sendAudio,
} from './session-io.js';

const noopLog = { debug() {}, info() {}, warn() {}, error() {} };

/** ADTS frames this small (header + a few bytes) carry no audio the camera can play; they are dropped. */
export const MIN_TALKBACK_FRAME_BYTES = 11;
/** At most one "dropped tiny frames" debug line per this many ms. */
const TINY_DROP_LOG_MS = 5000;

/**
 * @typedef {object} TalkbackOptions
 * @property {number} [channel=0]
 * @property {boolean} [autoLive=true]       start/join the live stream when none is open on the channel
 * @property {number} [highWaterMs=2000]     queued audio above which write() returns false
 * @property {number} [idleTimeoutMs=30000]  stop by itself after this long with nothing written; 0 disables
 * @property {number} [answerTimeoutMs=3000] how long to wait for the 1001 answer before proceeding anyway
 * @property {number} [maxDurationMs=60000] end talk-back by itself after this long; 0 disables
 * @property {{debug:Function,info:Function,warn:Function,error:Function}} [log]
 */

export class Talkback extends EventEmitter {
  /** @param {any} session @param {TalkbackOptions} opts */
  constructor(session, opts = {}) {
    super();
    this.session = session;
    this.channel = opts.channel ?? 0;
    this.opts = opts;
    this.log = opts.log ?? noopLog;
    this.reader = new AdtsFrameReader();
    /** @type {Buffer[]} */
    this.queue = [];
    this.highWater = Math.ceil((opts.highWaterMs ?? 2000) / AAC_FRAME_MS);
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 30000;
    this.maxDurationMs = opts.maxDurationMs ?? 60000;
    this.startedAt = 0;
    this.tinyDropped = 0;
    this.tinyLoggedAt = -Infinity;
    this.stopped = false;
    this.ending = false;
    this.framesSent = 0;
    this.bytesSent = 0;
    this.nextDueAt = 0;
    this.lastWriteAt = 0;
    /** @type {import('./live.js').LiveHandle|undefined} */
    this.liveHandle = undefined;
    this._onGap = (seq) =>
      this.fail(
        new Error(
          `talkback: camera never acknowledged audio frame ${seq}; playback may have stalled`,
        ),
      );
    this._onClose = () => this.stop('session-closed');
  }

  async start() {
    const s = this.session;
    const startedAt = Date.now();

    // Join (or, with autoLive, open) the channel's live stream and hold a reference while we talk:
    // the camera plays host audio only while its media session is open.
    if (this.opts.autoLive !== false || activeSource(s, this.channel)) {
      this.liveHandle = await startLive(s, {
        channel: this.channel,
        log: this.log,
      });
      this.liveHandle.on('end', (r) => {
        if (!this.stopped && r !== 'stopped') this.stop(`live-${r}`);
      });
    }

    const answer = Promise.resolve().then(() =>
      s.sendJson(
        CMD_START_SPEAK,
        { transaction: String(Date.now()) },
        { channel: this.channel },
      ),
    );
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(
        () => resolve('timeout'),
        this.opts.answerTimeoutMs ?? 3000,
      );
    });

    try {
      const r = await Promise.race([answer, timeout]);

      if (r === 'timeout') {
        this.log.debug(
          '[media] talkback start not answered in time — proceeding (app does not gate on it)',
        );
        answer.catch((e) =>
          this.log.debug(`[media] talkback start late failure: ${e}`),
        );
      }
    } catch (e) {
      // Best effort: leave the camera's intercom state closed even though the start failed.
      this.sendEndSpeak('talkback stop after failed start');
      this.liveHandle?.stop();
      const err = describeRefusal(e, 'talkback start');

      this.log.warn(`[media] ${err.message}`);
      throw err;
    } finally {
      clearTimeout(timer);
    }

    s.on?.('audioGap', this._onGap);
    s.on?.('close', this._onClose);
    const now = Date.now();

    this.nextDueAt = now;
    this.lastWriteAt = now;
    this.startedAt = now;
    this.timer = setInterval(() => this.tick(), AAC_FRAME_MS);
    this.timer.unref();
    this.log.info(
      `[media] talkback started on channel ${this.channel} in ${now - startedAt} ms`,
    );

    return this;
  }

  /** Frames waiting to go on the wire. */
  get pending() {
    return this.queue.length;
  }

  /**
   * Queue ADTS bytes (any chunking; frames are recovered). Returns false once ~2 s is buffered.
   * @param {Buffer} chunk
   */
  write(chunk) {
    if (this.stopped) return false;

    if (this.ending) {
      this.fail(new Error('talkback: write after end'));

      return false;
    }

    this.lastWriteAt = Date.now();
    for (const frame of this.reader.push(Buffer.from(chunk))) {
      const h = parseAdtsHeader(frame);

      if (!h) continue;

      if (frame.length < MIN_TALKBACK_FRAME_BYTES) {
        this.dropTiny(frame.length);
        continue;
      }

      if (!isSupportedAdts(h)) {
        this.fail(
          new Error(
            `talkback: audio must be AAC-LC 16000 Hz mono, got ${describeAdts(h)}`,
          ),
        );
        continue;
      }

      if (frame.length > MAX_AUDIO_FRAME_BYTES) {
        this.fail(
          new Error(
            `talkback: frame of ${frame.length} B exceeds the camera's ${MAX_AUDIO_FRAME_BYTES} B limit`,
          ),
        );
        continue;
      }

      this.queue.push(frame);
    }

    return this.queue.length < this.highWater;
  }

  /** Count a dropped tiny frame; debug-log the running total at most every few seconds. @param {number} size */
  dropTiny(size) {
    this.tinyDropped++;
    const now = Date.now();

    if (now - this.tinyLoggedAt < TINY_DROP_LOG_MS) return;
    this.tinyLoggedAt = now;
    this.log.debug(
      `[media] talkback dropped a ${size} B ADTS frame (${this.tinyDropped} tiny frames dropped so far)`,
    );
  }

  /** Stop (with an info line) once talk-back has run for maxDurationMs. @param {number} now */
  reachedMaxDuration(now) {
    if (!this.maxDurationMs || now - this.startedAt < this.maxDurationMs)
      return false;
    this.log.info(
      `[media] talkback reached its ${Math.round(this.maxDurationMs / 1000)} s limit; ending it`,
    );
    this.stop('max-duration');

    return true;
  }

  /** Wall-clock pacer: release every frame that is due, never more. */
  tick() {
    if (this.stopped) return;
    const now = Date.now();

    if (this.reachedMaxDuration(now)) return;

    if (!this.queue.length) {
      this.nextDueAt = now; // source silence is not owed

      if (this.ending) return this.finish();

      if (this.idleTimeoutMs && now - this.lastWriteAt >= this.idleTimeoutMs)
        this.stop('idle');

      return;
    }

    while (this.queue.length && now >= this.nextDueAt) {
      const frame = /** @type {Buffer} */ (this.queue.shift());

      this.nextDueAt += AAC_FRAME_MS;
      this.framesSent++;
      this.bytesSent += frame.length;
      sendAudio(this.session, this.channel, frame, (e) => this.fail(e));
    }

    if (this.queue.length < this.highWater) this.emit('drain');

    if (this.ending && !this.queue.length) this.finish();
  }

  finish() {
    this.emit('finished');
    this.stop('finished');
  }

  /** Declare input complete: queued audio is played out, then the path is closed. */
  end() {
    if (this.stopped || this.ending) return;
    this.ending = true;

    if (!this.queue.length) this.finish();
  }

  /** Close immediately (queued audio discarded). @param {string} [reason] */
  stop(reason = 'stopped') {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    this.queue.length = 0;
    const s = this.session;

    s.off?.('audioGap', this._onGap);
    s.off?.('close', this._onClose);

    if (reason !== 'session-closed') this.sendEndSpeak('talkback stop');

    const live = this.liveHandle;

    this.liveHandle = undefined;

    if (live && !live.ended) live.stop();
    this.log.info(
      `[media] talkback stopped on channel ${this.channel} (${reason}): ${this.framesSent} frames, ${this.bytesSent} B sent`,
    );
    this.emit('end', reason);
  }

  /** Fire-and-forget 1700/1002; a failure is only debug-logged. @param {string} what */
  sendEndSpeak(what) {
    fireAndForget(
      () =>
        this.session.sendJson(
          CMD_END_SPEAK,
          { transaction: String(Date.now()) },
          { channel: this.channel },
        ),
      (e) => this.log.debug(`[media] ${what} failed: ${e}`),
    );
  }

  fail(e) {
    const err = e instanceof Error ? e : new Error(String(e));

    this.log.warn(`[media] ${err.message}`);

    if (this.listenerCount('error')) this.emit('error', err);
  }
}

/**
 * Open talk-back on `opts.channel`.
 * @param {any} session @param {TalkbackOptions} [opts]
 * @returns {Promise<Talkback>}
 */
export async function startTalkback(session, opts = {}) {
  if (!session) throw new TypeError('startTalkback: session required');

  return new Talkback(session, opts).start();
}
