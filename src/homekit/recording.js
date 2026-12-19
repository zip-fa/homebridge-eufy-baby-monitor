// Portions adapted from homebridge-eufy (Apache-2.0): HomeKit Secure Video recording delegate
// (fragmented MP4 via ffmpeg). See NOTICE.

import {
  buildRecordingArgs,
  recordingSampleRate,
  spawnFfmpeg,
  stopFfmpeg,
  Mp4BoxReader,
} from './ffmpeg.js';
import { withParamSets } from './streaming.js';

const MAX_RECORDING_MS = 3 * 60_000;
const PREBUFFER_RETRY_MS = 30_000;

/**
 * Keeps a shared live stream open and remembers the last few seconds (from a keyframe) so HKSV
 * recordings can include the pre-event window. Only used when keepConnected + HKSV recording active.
 */
export class Prebuffer {
  constructor({ device, log, label, lengthMs = 4000 }) {
    this.device = device;
    this.log = log;
    this.label = label;
    this.lengthMs = lengthMs;
    /** @type {{ kind: 'video'|'audio', data: Buffer, keyframe?: boolean, at: number }[]} */
    this.items = [];
    this.handle = null;
    this.running = false;
    this._retry = null;
    this.paramSets = null;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this._open();
  }

  stop() {
    this.running = false;
    clearTimeout(this._retry);
    this._close();
  }

  _close() {
    if (!this.handle) return;
    const { stream, release } = this.handle;

    this.handle = null;
    stream.off('video', this._onVideo);
    stream.off('audio', this._onAudio);
    stream.off('end', this._onEnd);
    stream.off('error', this._onErr);
    release();
    this.items = [];
  }

  _open() {
    if (!this.running || this.handle) return;

    if (this.device.state.privacy) {
      this._schedule();

      return;
    }

    this.device
      .live()
      .then((h) => {
        if (!this.running) {
          h.release();

          return;
        }

        this.handle = h;
        this._onVideo = (f) => {
          this.paramSets = h.stream.paramSets ?? this.paramSets;
          this._push({
            kind: 'video',
            data: f.keyframe ? withParamSets(f, h.stream.paramSets) : f.data,
            keyframe: !!f.keyframe,
            at: Date.now(),
          });
        };

        this._onAudio = (f) =>
          this._push({ kind: 'audio', data: f.data, at: Date.now() });
        this._onEnd = () => {
          this._close();
          this._schedule();
        };

        this._onErr = () => {};

        h.stream.on('video', this._onVideo);
        h.stream.on('audio', this._onAudio);
        h.stream.on('end', this._onEnd);
        h.stream.on('error', this._onErr);
        this.log.debug(`[${this.label}] HKSV pre-buffer running`);
      })
      .catch((e) => {
        this.log.debug(`[${this.label}] pre-buffer: ${e.message}`);
        this._schedule();
      });
  }

  _schedule() {
    clearTimeout(this._retry);

    if (this.running)
      this._retry = setTimeout(() => this._open(), PREBUFFER_RETRY_MS);
  }

  _push(item) {
    if (item.kind === 'video' && !this.items.length && !item.keyframe) return;
    this.items.push(item);
    // drop everything before the newest keyframe that is still older than the window
    const cutoff = item.at - this.lengthMs;
    let keep = 0;

    for (let i = 0; i < this.items.length; i++) {
      const it = this.items[i];

      if (it.kind === 'video' && it.keyframe && it.at <= cutoff) keep = i;
    }

    if (keep > 0) this.items.splice(0, keep);
  }

  /** Buffered items starting at a keyframe no older than `ms` (or the oldest available). */
  recent(ms) {
    const cutoff = Date.now() - ms;
    let start = this.items.findIndex(
      (it) => it.kind === 'video' && it.keyframe && it.at >= cutoff,
    );

    if (start < 0)
      start = this.items.findIndex((it) => it.kind === 'video' && it.keyframe);

    return start < 0 ? [] : this.items.slice(start);
  }
}

/** Minimal async queue used to turn ffmpeg output into an async generator. */
class Queue {
  constructor() {
    /** @type {Buffer[]} */
    this.items = [];
    /** @type {(() => void) | null} */
    this.waiter = null;
    this.closed = false;
  }
  /** @param {Buffer} v */
  push(v) {
    if (this.closed) return;
    this.items.push(v);
    this._wake();
  }
  close() {
    this.closed = true;
    this._wake();
  }
  _wake() {
    const w = this.waiter;

    this.waiter = null;
    w?.();
  }
  /** @returns {Promise<Buffer | null>} */
  async next() {
    if (!this.items.length && !this.closed) {
      await new Promise((r) => {
        this.waiter = r;
      });

      return this.next();
    }

    return this.items.shift() ?? null;
  }
  /** Async iteration ends when the queue is closed and drained. */
  [Symbol.asyncIterator]() {
    return {
      next: () =>
        this.next().then((value) =>
          value === null
            ? { done: true, value: undefined }
            : { done: false, value },
        ),
    };
  }
}

/** Split ffmpeg's fragmented-MP4 stdout into init segment + moof/mdat fragments on `queue`. */
function pipeMp4Fragments(proc, queue) {
  const reader = new Mp4BoxReader();
  let init = [];
  let fragment = [];
  const onBox = (box) => {
    if (box.type === 'ftyp' || box.type === 'moov') {
      init.push(box.data);

      if (box.type === 'moov') {
        queue.push(Buffer.concat(init));
        init = [];
      }
    } else if (box.type === 'moof') {
      fragment = [box.data];
    } else if (box.type === 'mdat') {
      fragment.push(box.data);
      queue.push(Buffer.concat(fragment));
      fragment = [];
    }
  };

  proc.stdout.on('data', (chunk) => {
    for (const box of reader.push(chunk)) onBox(box);
  });
}

/**
 * Feed the pre-buffer backlog and then the live stream into ffmpeg (video on stdin, audio on fd 3),
 * starting at the first keyframe. Returns a function that detaches the listeners.
 */
function feedSource({ stream, proc, audioIn, backlog, queue }) {
  let gotKey = false;
  const writeVideo = (data, keyframe) => {
    if (keyframe) gotKey = true;

    if (gotKey && proc.stdin.writable) proc.stdin.write(data);
  };
  const writeAudio = (data) => {
    if (gotKey && audioIn?.writable) audioIn.write(data);
  };

  for (const it of backlog) {
    if (it.kind === 'video') writeVideo(it.data, it.keyframe);
    else writeAudio(it.data);
  }

  const onVideo = (f) =>
    writeVideo(
      f.keyframe ? withParamSets(f, stream.paramSets) : f.data,
      f.keyframe,
    );
  const onAudio = (f) => writeAudio(f.data);
  const onEnd = () => queue.close();
  const onErr = () => {};

  stream.on('video', onVideo);
  stream.on('audio', onAudio);
  stream.on('end', onEnd);
  stream.on('error', onErr);

  return () => {
    stream.off('video', onVideo);
    stream.off('audio', onAudio);
    stream.off('end', onEnd);
    stream.off('error', onErr);
  };
}

/**
 * The init segment goes out at once; media fragments are held back by one so the final fragment
 * can be flagged isLast when the source ends on its own.
 * @param {Queue} queue
 * @param {{ stopped: boolean }} ctx
 */
async function* fragmentsOf(queue, ctx) {
  const first = await queue.next();

  if (first) yield { data: first, isLast: false };
  /** @type {Buffer | null} */
  let held = null;

  for await (const data of queue) {
    if (held) yield { data: held, isLast: false };
    held = data;
  }

  if (held && !ctx.stopped) yield { data: held, isLast: true };
}

/**
 * HAP CameraRecordingDelegate.
 */
export class RecordingDelegate {
  constructor({ hap, device, log, ffmpegPath, config, label }) {
    this.hap = hap;
    this.device = device;
    this.log = log;
    this.ffmpegPath = ffmpegPath;
    this.config = config;
    this.label = label;
    this.configuration = null;
    this.active = false;
    this.streams = new Map();
    this.prebuffer = config.keepConnected
      ? new Prebuffer({ device, log, label })
      : null;
  }

  updateRecordingActive(active) {
    this.active = !!active;
    this.log.debug(
      `[${this.label}] HKSV recording ${active ? 'active' : 'inactive'}`,
    );

    if (!this.prebuffer) return;

    if (this.active) this.prebuffer.start();
    else this.prebuffer.stop();
  }

  updateRecordingConfiguration(configuration) {
    this.configuration = configuration ?? null;

    if (this.prebuffer && configuration?.prebufferLength)
      this.prebuffer.lengthMs = configuration.prebufferLength;
  }

  async *handleRecordingStreamRequest(streamId) {
    const cfg = this.configuration;

    if (!cfg)
      throw new this.hap.HDSProtocolError(
        this.hap.HDSProtocolSpecificErrorReason?.INVALID_CONFIGURATION ?? 9,
      );
    const { handle, stream, backlog } = await this._acquireSource(cfg);
    const [width, height, fps] = cfg.videoCodec.resolution;
    const audio = this._recordingAudio(cfg, backlog);
    const proc = spawnFfmpeg(this.ffmpegPath, this._recordingArgs(cfg, audio), {
      log: this.log,
      label: `${this.label} hksv`,
      extraInput: !!audio,
    });
    const audioIn = audio ? proc.stdio[3] : null;
    const queue = new Queue();
    const ctx = { proc, queue, stopped: false };

    this.streams.set(streamId, ctx);

    const detach = feedSource({ stream, proc, audioIn, backlog, queue });

    pipeMp4Fragments(proc, queue);
    proc.on('exit', () => queue.close());
    const cap = setTimeout(() => queue.close(), MAX_RECORDING_MS);

    this.log.debug(
      `[${this.label}] HKSV recording ${streamId} started (${width}x${height}@${fps}, prebuffer ${backlog.length} items)`,
    );

    try {
      yield* fragmentsOf(queue, ctx);
    } finally {
      clearTimeout(cap);
      ctx.stopped = true;
      detach();
      try {
        audioIn?.end();
      } catch {
        /* ignore */
      }

      stopFfmpeg(proc);
      handle?.release();
      this.streams.delete(streamId);
      this.log.debug(`[${this.label}] HKSV recording ${streamId} finished`);
    }
  }

  /** Shared pre-buffer stream (with backlog) when running, else a fresh live handle. */
  async _acquireSource(cfg) {
    if (this.prebuffer?.handle)
      return {
        handle: null,
        stream: this.prebuffer.handle.stream,
        backlog: this.prebuffer.recent(cfg.prebufferLength || 4000),
      };
    const handle = await this.device.live();

    return { handle, stream: handle.stream, backlog: [] };
  }

  _recordingAudio(cfg, backlog) {
    const hasAudio =
      backlog.some((i) => i.kind === 'audio') || !!this.device.state.mic;

    if (!cfg.audioCodec || !hasAudio) return null;

    return {
      sampleRate: recordingSampleRate(cfg.audioCodec.samplerate),
      channels: cfg.audioCodec.audioChannels || 1,
      kbps: cfg.audioCodec.bitrate || 32,
    };
  }

  _recordingArgs(cfg, audio) {
    const [width, height, fps] = cfg.videoCodec.resolution;
    const params = cfg.videoCodec.parameters;

    return buildRecordingArgs({
      encoder: this.config.video.encoder,
      width,
      height,
      fps: Math.min(fps, 15),
      kbps: Math.min(params.bitRate || 2000, this.config.video.maxBitrate),
      profile: params.profile,
      level: params.level,
      iFrameIntervalMs: params.iFrameInterval,
      audio,
      vaapiDevice: this.config.video.vaapiDevice,
    });
  }

  acknowledgeStream(streamId) {
    this.closeRecordingStream(streamId);
  }

  closeRecordingStream(streamId, reason) {
    const ctx = this.streams.get(streamId);

    if (!ctx) return;

    if (reason !== undefined)
      this.log.debug(
        `[${this.label}] HKSV stream ${streamId} closed (reason ${reason})`,
      );
    ctx.stopped = true;
    ctx.queue.close();
  }

  stop() {
    this.prebuffer?.stop();
    for (const id of this.streams.keys()) this.closeRecordingStream(id);
  }
}
