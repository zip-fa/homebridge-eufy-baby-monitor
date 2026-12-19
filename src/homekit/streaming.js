// Portions adapted from homebridge-eufy (Apache-2.0): HomeKit camera streaming delegate, SRTP
// return audio and snapshot handling. See NOTICE.

import {
  buildVideoArgs,
  buildAudioArgs,
  buildSnapshotArgs,
  spawnFfmpeg,
  stopFfmpeg,
} from './ffmpeg.js';
import {
  AdtsSplitter,
  bindSocket,
  hasParamSets,
  reservePort,
  withParamSets,
} from './media-util.js';
import { startReturnAudio } from './return-audio.js';

export { AdtsSplitter, hasParamSets, withParamSets };

const SNAPSHOT_TTL = 30_000;
const SNAPSHOT_KEYFRAME_TIMEOUT = 12_000;

/**
 * HAP CameraStreamingDelegate for the E21: live HEVC/AAC from the facade → ffmpeg → SRTP; return audio
 * SRTP → ffmpeg → AAC-LC ADTS → talkback; snapshots from a live keyframe.
 */
export class StreamingDelegate {
  /**
   * @param {{ hap: any, device: any, log: any, ffmpegPath: string, config: any,
   *   audio: { codec: 'aac-eld'|'opus'|null, encoder: string|null }, label: string,
   *   onLiveFrame?: (frame: any) => void }} o
   */
  constructor({ hap, device, log, ffmpegPath, config, audio, label }) {
    this.hap = hap;
    this.device = device;
    this.log = log;
    this.ffmpegPath = ffmpegPath;
    this.config = config;
    this.audio = audio;
    this.label = label;
    /** @type {any} */ this.controller = null;
    this.pending = new Map();
    this.sessions = new Map();
    /** @type {{ buf: Buffer, at: number } | null} */ this.snapshot = null;
    this._snapshotInFlight = null;
    /** Most recent keyframe seen by any consumer, used for fast snapshots. */
    this.lastKeyframe = null;
  }

  // ------------------------------------------------------------------ snapshots

  handleSnapshotRequest(request, callback) {
    const cached = this.snapshot;
    const age = cached ? Date.now() - cached.at : Infinity;

    if (cached && age < SNAPSHOT_TTL) {
      this.log.debug(
        `[${this.label}] snapshot served from cache (age ${age} ms)`,
      );

      return callback(undefined, cached.buf);
    }

    if (cached) {
      this.log.debug(
        `[${this.label}] snapshot served stale (age ${age} ms), refreshing`,
      );
      callback(undefined, cached.buf); // serve stale immediately, refresh in background
      this.refreshSnapshot().catch((e) =>
        this.log.debug(`[${this.label}] snapshot refresh: ${e.message}`),
      );

      return;
    }

    this.refreshSnapshot().then(
      (buf) => callback(undefined, buf),
      (e) => {
        this.log.warn(`[${this.label}] snapshot failed: ${e.message}`);
        callback(e);
      },
    );
  }

  /** Grab a keyframe (recent one, or from a short live session) and convert it to JPEG. */
  refreshSnapshot() {
    if (this._snapshotInFlight) return this._snapshotInFlight;
    this._snapshotInFlight = (async () => {
      const t0 = Date.now();
      let key =
        this.lastKeyframe && t0 - this.lastKeyframe.at < 5_000
          ? this.lastKeyframe
          : null;
      const source = key ? 'recent keyframe' : 'live keyframe';

      if (!key) key = await this._grabKeyframe();
      const t1 = Date.now();
      const buf = await this._toJpeg(key.data, key.codec);
      const t2 = Date.now();

      this.snapshot = { buf, at: t2 };
      this.log.debug(
        `[${this.label}] snapshot ${buf.length} B in ${t2 - t0} ms (${source} ${t1 - t0} ms, jpeg ${t2 - t1} ms)`,
      );

      return buf;
    })().finally(() => {
      this._snapshotInFlight = null;
    });

    return this._snapshotInFlight;
  }

  async _grabKeyframe() {
    const { stream, release } = await this.device.live();

    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => done(new Error('no keyframe within timeout')),
          SNAPSHOT_KEYFRAME_TIMEOUT,
        );
        const onVideo = (f) => {
          if (!f.keyframe) return;
          done(null, {
            data: withParamSets(f, stream.paramSets),
            codec: f.codec,
            at: Date.now(),
          });
        };
        const onEnd = (r) => done(new Error(`live ended: ${r ?? 'unknown'}`));
        const onErr = () => {};

        /** @param {Error | null} err @param {any} [v] */
        function done(err, v) {
          clearTimeout(timer);
          stream.off('video', onVideo);
          stream.off('end', onEnd);
          stream.off('error', onErr);

          if (err) reject(err);
          else resolve(v);
        }

        stream.on('video', onVideo);
        stream.once('end', onEnd);
        stream.on('error', onErr);
      });
    } finally {
      release();
    }
  }

  _toJpeg(au, codec) {
    return new Promise((resolve, reject) => {
      const child = spawnFfmpeg(
        this.ffmpegPath,
        buildSnapshotArgs({ width: 1280, height: 720, sourceCodec: codec }),
        { log: this.log, label: `${this.label} snapshot` },
      );
      const chunks = [];
      const timer = setTimeout(() => {
        stopFfmpeg(child, 100);
        reject(new Error('snapshot ffmpeg timeout'));
      }, 10_000);

      child.stdout.on('data', (d) => chunks.push(d));
      child.on('error', (/** @type {Error} */ e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', () => {
        clearTimeout(timer);
        const buf = Buffer.concat(chunks);

        if (buf.length > 100) resolve(buf);
        else reject(new Error('ffmpeg produced no image'));
      });
      child.stdin.end(au);
    });
  }

  // ------------------------------------------------------------------ streaming

  async prepareStream(request, callback) {
    try {
      const ipv6 = request.addressVersion === 'ipv6';
      const videoSocket = await bindSocket(ipv6); // receives the controller's RTCP (keep-alive tracking)
      const audioReturnPort = await reservePort(ipv6);
      const C = this.hap.CameraController;
      const videoSSRC = C.generateSynchronisationSource();
      const audioSSRC = C.generateSynchronisationSource();

      this.pending.set(request.sessionID, {
        address: request.targetAddress,
        ipv6,
        videoPort: request.video.port,
        videoKey: request.video.srtp_key,
        videoSalt: request.video.srtp_salt,
        videoSSRC,
        audioPort: request.audio.port,
        audioKey: request.audio.srtp_key,
        audioSalt: request.audio.srtp_salt,
        audioSSRC,
        audioReturnPort,
        videoSocket,
      });
      callback(undefined, {
        video: {
          port: videoSocket.address().port,
          ssrc: videoSSRC,
          srtp_key: request.video.srtp_key,
          srtp_salt: request.video.srtp_salt,
        },
        audio: {
          port: audioReturnPort,
          ssrc: audioSSRC,
          srtp_key: request.audio.srtp_key,
          srtp_salt: request.audio.srtp_salt,
        },
      });
    } catch (e) {
      this.log.error(`[${this.label}] prepareStream failed: ${e.message}`);
      callback(e);
    }
  }

  handleStreamRequest(request, callback) {
    switch (request.type) {
      case 'start':
        this._start(request).then(
          () => callback(),
          (e) => {
            this.log.warn(`[${this.label}] stream start failed: ${e.message}`);
            this._stop(request.sessionID);
            callback(e);
          },
        );
        break;
      case 'reconfigure':
        this.log.debug(
          `[${this.label}] stream ${request.sessionID} reconfigure ignored: ${request.video.width}x${request.video.height}@${request.video.fps} ${request.video.max_bit_rate}k`,
        );
        callback();
        break;
      case 'stop':
      default:
        this.log.debug(
          `[${this.label}] stream ${request.sessionID} stop requested by HomeKit`,
        );
        this._stop(request.sessionID);
        callback();
    }
  }

  async _start(request) {
    const p = this.pending.get(request.sessionID);

    if (!p) throw new Error('unknown session');
    const cfg = this.config;
    const live = await this.device.live();

    if (!this.pending.has(request.sessionID)) {
      live.release();
      throw new Error('session stopped while starting');
    }

    this.pending.delete(request.sessionID);
    const stream = live.stream;
    const session = {
      id: request.sessionID,
      p,
      live,
      procs: [],
      stopped: false,
      cleanup: [],
      talkback: null,
    };

    this.sessions.set(request.sessionID, session);

    const v = this._videoTarget(request.video);
    const { kbps, fps } = this._videoRate(v);
    const videoProc = this._spawnVideo(session, v, {
      sourceCodec: stream.codec ?? 'h265',
      fps,
      kbps,
    });
    const a = request.audio;
    const audioNegotiated = this._audioNegotiated(a);

    this._logNegotiated(request, { v, fps, kbps, audioNegotiated });
    const audioProc = audioNegotiated ? this._spawnAudio(session, a) : null;

    this._feedLive(session, stream, videoProc, audioProc);
    this._watchController(session, v);

    if (audioNegotiated && cfg.video.twoWayAudio)
      this._startReturnAudio(session, a);
    this.log.info(
      `[${this.label}] streaming ${v.width}x${v.height}@${fps} ${kbps} kbps${audioNegotiated ? ` + ${a.codec}` : ''}`,
    );
  }

  /** Debug summary of what HomeKit negotiated for this session. */
  _logNegotiated(request, { v, fps, kbps, audioNegotiated }) {
    const r = request.video;
    const a = request.audio;
    const audio = audioNegotiated
      ? `${a.codec} ${a.sample_rate || 16} kHz ${a.max_bit_rate || 24} kbps (encoder ${this._audioEncoder(a)}, two-way ${this.config.video.twoWayAudio})`
      : `none (requested ${a?.codec ?? 'none'})`;

    this.log.debug(
      `[${this.label}] stream ${request.sessionID} start: video H.264 ${v.width}x${v.height}@${fps} ${kbps} kbps (requested ${r.width}x${r.height}@${r.fps} / ${r.max_bit_rate} kbps, profile ${r.profile}, level ${r.level}, mtu ${r.mtu}, encoder ${this.config.video.encoder}); audio ${audio}`,
    );
  }

  /**
   * Full quality: send 1080p at the configured bitrate whatever the controller asked for (iOS
   * decodes any H.264 size); otherwise honour HomeKit's negotiated size and bitrate.
   */
  _videoTarget(v) {
    if (!this.config.video.fullQuality) return v;

    return {
      ...v,
      width: 1920,
      height: 1080,
      max_bit_rate: this.config.video.maxBitrate,
    };
  }

  _videoRate(v) {
    const max = this.config.video.maxBitrate;

    return {
      kbps: Math.min(v.max_bit_rate || max, max),
      fps: Math.min(v.fps || 15, 15) || 15, // source is 15 fps; never upsample
    };
  }

  _audioNegotiated(a) {
    return (
      this.audio.codec && a && (a.codec === 'AAC-eld' || a.codec === 'OPUS')
    );
  }

  /** Spawn the video leg (HEVC stdin → H.264 SRTP); its exit tears the session down. */
  _spawnVideo(session, v, { sourceCodec, fps, kbps }) {
    const { p } = session;
    const cfg = this.config;
    const videoProc = spawnFfmpeg(
      this.ffmpegPath,
      buildVideoArgs({
        encoder: cfg.video.encoder,
        sourceCodec,
        width: v.width,
        height: v.height,
        fps,
        kbps,
        profile: v.profile,
        level: v.level,
        address: p.address,
        port: p.videoPort,
        key: p.videoKey,
        salt: p.videoSalt,
        payloadType: v.pt,
        ssrc: p.videoSSRC,
        mtu: v.mtu || (p.ipv6 ? 1228 : 1378),
        vaapiDevice: cfg.video.vaapiDevice,
        debug: cfg.debugFfmpeg,
      }),
      { log: this.log, label: `${this.label} video` },
    );

    session.procs.push(videoProc);
    videoProc.on('exit', () => {
      if (!session.stopped) this._forceStop(session, 'video ffmpeg exited');
    });

    return videoProc;
  }

  /** Audio encoder for the negotiated HomeKit codec. */
  _audioEncoder(a) {
    if (a.codec !== 'OPUS') return this.audio.encoder;

    return this.audio.codec === 'opus' ? this.audio.encoder : 'libopus';
  }

  /** Spawn the audio leg (AAC-LC ADTS stdin → AAC-ELD/Opus SRTP). */
  _spawnAudio(session, a) {
    const { p } = session;
    const audioProc = spawnFfmpeg(
      this.ffmpegPath,
      buildAudioArgs({
        codec: a.codec === 'OPUS' ? 'opus' : 'aac-eld',
        encoder: this._audioEncoder(a),
        sampleRate: a.sample_rate || 16,
        channels: a.channel || 1,
        kbps: a.max_bit_rate || 24,
        address: p.address,
        port: p.audioPort,
        key: p.audioKey,
        salt: p.audioSalt,
        payloadType: a.pt,
        ssrc: p.audioSSRC,
        packetTime: a.packet_time,
        debug: this.config.debugFfmpeg,
      }),
      { log: this.log, label: `${this.label} audio` },
    );

    session.procs.push(audioProc);

    return audioProc;
  }

  /** Pipe live frames into the ffmpeg legs, starting at the first keyframe. */
  _feedLive(session, stream, videoProc, audioProc) {
    let gotKey = false;
    const onVideo = (f) => {
      if (f.keyframe) {
        this.lastKeyframe = {
          data: withParamSets(f, stream.paramSets),
          codec: f.codec,
          at: Date.now(),
        };
        gotKey = true;
      }

      if (!gotKey || session.stopped) return;

      if (
        videoProc.stdin.writable &&
        videoProc.stdin.writableLength < 8 << 20
      ) {
        videoProc.stdin.write(
          f.keyframe ? withParamSets(f, stream.paramSets) : f.data,
        );
      }
    };
    const onAudio = (f) => {
      if (!audioProc || !gotKey || session.stopped) return;

      if (audioProc.stdin.writable && audioProc.stdin.writableLength < 1 << 20)
        audioProc.stdin.write(f.data);
    };
    const onEnd = (r) =>
      this._forceStop(session, `live ended (${r ?? 'unknown'})`);
    const onErr = (e) =>
      this.log.debug(`[${this.label}] live error: ${e?.message ?? e}`);

    stream.on('video', onVideo);
    stream.on('audio', onAudio);
    stream.on('end', onEnd);
    stream.on('error', onErr);
    session.cleanup.push(() => {
      stream.off('video', onVideo);
      stream.off('audio', onAudio);
      stream.off('end', onEnd);
      stream.off('error', onErr);
    });
  }

  /** Controller liveness via RTCP on the video socket. */
  _watchController(session, v) {
    const { p } = session;
    let lastSeen = Date.now();

    p.videoSocket.on('message', () => {
      lastSeen = Date.now();
    });
    const timeoutMs = Math.max((v.rtcp_interval || 0.5) * 10_000, 15_000);
    const watchdog = setInterval(() => {
      if (Date.now() - lastSeen > timeoutMs)
        this._forceStop(session, 'controller went away');
    }, 2_000);

    session.cleanup.push(() => {
      clearInterval(watchdog);
      try {
        p.videoSocket.close();
      } catch {
        /* closed */
      }
    });
  }

  _startReturnAudio(session, a) {
    startReturnAudio(
      {
        device: this.device,
        log: this.log,
        label: this.label,
        ffmpegPath: this.ffmpegPath,
        debug: this.config.debugFfmpeg,
      },
      session,
      a,
    );
  }

  _forceStop(session, why) {
    if (session.stopped) return;
    this.log.debug(`[${this.label}] stopping stream: ${why}`);
    this._stop(session.id);
    try {
      this.controller?.forceStopStreamingSession(session.id);
    } catch {
      /* ignore */
    }
  }

  _stop(sessionID) {
    const pend = this.pending.get(sessionID);

    if (pend) {
      try {
        pend.videoSocket.close();
      } catch {
        /* ignore */
      }

      this.pending.delete(sessionID);
    }

    const s = this.sessions.get(sessionID);

    if (!s) return;
    this.sessions.delete(sessionID);
    s.stopped = true;
    for (const fn of s.cleanup) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }

    for (const proc of s.procs) stopFfmpeg(proc);
    s.live.release();
    this.log.debug(`[${this.label}] stream ${sessionID} stopped`);
  }

  /** Stop everything (privacy on, shutdown). */
  stopAll(why = 'shutdown') {
    for (const s of this.sessions.values()) this._forceStop(s, why);
  }
}
