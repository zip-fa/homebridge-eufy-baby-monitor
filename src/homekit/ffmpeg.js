// Portions adapted from homebridge-eufy (Apache-2.0): ffmpeg argument construction for SRTP
// live streaming, HomeKit return audio and HKSV fragmented MP4. See NOTICE.
//
// Pure argument builders (unit-tested) plus a tiny process helper. No npm dependencies: ffmpeg is an
// external binary (PATH or config `ffmpegPath`).

import { execFile } from 'node:child_process';

import { redactFfmpegArgs, spawnFfmpeg, stopFfmpeg } from './ffmpeg-process.js';

export { redactFfmpegArgs, spawnFfmpeg, stopFfmpeg };

/** AV_PROFILE_AAC_ELD / AV_PROFILE_AAC_LOW as numbers: ffmpeg >= 7 dropped the generic named constants. */
export const AAC_PROFILE = { LOW: 1, ELD: 38 };

/** The E21 streams HEVC at 15 fps; used where a constant input rate is needed (recording, snapshot). */
export const SOURCE_FPS = 15;

/** HAP H264Profile / H264Level enum values → ffmpeg names. */
const H264_PROFILES = ['baseline', 'main', 'high'];
const H264_LEVELS = ['3.1', '3.2', '4.0'];

export function h264ProfileName(p) {
  return H264_PROFILES[p] ?? 'main';
}

export function h264LevelName(l) {
  return H264_LEVELS[l] ?? '4.0';
}

/** HAP AudioRecordingSamplerate enum → Hz. */
export function recordingSampleRate(e) {
  return [8000, 16000, 24000, 32000, 44100, 48000][e] ?? 32000;
}

/**
 * Probe which encoders the ffmpeg binary offers.
 * @param {string} ffmpegPath
 * @returns {Promise<{ ok: boolean, encoders: Set<string>, version?: string }>}
 */
export function probeFfmpeg(ffmpegPath) {
  return new Promise((resolve) => {
    execFile(
      ffmpegPath,
      ['-hide_banner', '-encoders'],
      { timeout: 10_000, maxBuffer: 4 << 20 },
      (err, stdout) => {
        if (err && !stdout) return resolve({ ok: false, encoders: new Set() });
        const encoders = new Set();

        for (const line of String(stdout).split('\n')) {
          const m = /^\s*[VAS][A-Z.]{5}\s+(\S+)/.exec(line);

          if (m) encoders.add(m[1]);
        }

        resolve({ ok: true, encoders });
      },
    );
  });
}

/**
 * Decide the live audio codec to advertise to HomeKit.
 * @param {'auto'|'aac-eld'|'opus'|'none'} pref
 * @param {Set<string>} encoders
 * @returns {{ codec: 'aac-eld'|'opus'|null, encoder: string|null }}
 */
export function chooseAudio(pref, encoders) {
  const eld = encoders.has('libfdk_aac')
    ? 'libfdk_aac'
    : encoders.has('aac_at')
      ? 'aac_at'
      : null;
  const opus = encoders.has('libopus') ? 'libopus' : null;

  if (pref === 'none') return { codec: null, encoder: null };

  if (pref === 'aac-eld')
    return { codec: 'aac-eld', encoder: eld ?? 'libfdk_aac' };

  if (pref === 'opus') return { codec: 'opus', encoder: opus ?? 'libopus' };

  if (eld) return { codec: 'aac-eld', encoder: eld };

  if (opus) return { codec: 'opus', encoder: opus };

  return { codec: null, encoder: null };
}

/**
 * Choose the effective video encoder. HomeKit needs H.264 while the E21 sends HEVC, so `copy` is only
 * honoured for an H.264 source.
 */
export function chooseVideoEncoder(pref, sourceCodec = 'h265') {
  if (pref === 'copy') return sourceCodec === 'h264' ? 'copy' : 'libx264';

  if (['libx264', 'h264_videotoolbox', 'h264_vaapi'].includes(pref))
    return pref;

  return 'libx264';
}

function srtpOutput({ address, port, key, salt, payloadType, ssrc, pktSize }) {
  return [
    '-payload_type',
    String(payloadType),
    '-ssrc',
    String(ssrc | 0),
    '-f',
    'rtp',
    '-srtp_out_suite',
    'AES_CM_128_HMAC_SHA1_80',
    '-srtp_out_params',
    Buffer.concat([key, salt]).toString('base64'),
    `srtp://${address}:${port}?rtcpport=${port}&pkt_size=${pktSize}`,
  ];
}

/**
 * Encoder-specific H.264 arguments.
 * @param {{ encoder: string, width: number, height: number, fps: number, kbps: number, profile: number, level: number, gopSeconds?: number }} o
 */
export function h264EncoderArgs({
  encoder,
  width,
  height,
  fps,
  kbps,
  profile,
  level,
  gopSeconds = 2,
}) {
  const gop = String(Math.max(1, Math.round(fps * gopSeconds)));
  const scale = `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2`;
  const rate = [
    '-b:v',
    `${kbps}k`,
    '-maxrate',
    `${kbps}k`,
    '-bufsize',
    `${kbps * 2}k`,
  ];

  const build = Object.hasOwn(H264_ENCODERS, encoder)
    ? H264_ENCODERS[encoder]
    : libx264Args;

  return build({ width, height, scale, profile, level, gop, rate });
}

/**
 * @typedef {{ width: number, height: number, scale: string, profile: number, level: number,
 *   gop: string, rate: string[] }} H264Opts
 */

/** @param {H264Opts} o */
function videotoolboxArgs({ scale, profile, level, gop, rate }) {
  return [
    '-vf',
    `${scale},format=yuv420p`,
    '-c:v',
    'h264_videotoolbox',
    '-realtime',
    '1',
    '-allow_sw',
    '1',
    '-profile:v',
    h264ProfileName(profile),
    '-level:v',
    h264LevelName(level),
    '-bf',
    '0',
    '-g',
    gop,
    ...rate,
  ];
}

/** @param {H264Opts} o */
function vaapiArgs({ width, height, profile, level, gop, rate }) {
  return [
    '-vf',
    `format=nv12,hwupload,scale_vaapi=w=${width}:h=${height}:force_original_aspect_ratio=decrease`,
    '-c:v',
    'h264_vaapi',
    '-profile:v',
    h264ProfileName(profile) === 'baseline'
      ? 'constrained_baseline'
      : h264ProfileName(profile),
    '-level:v',
    h264LevelName(level),
    '-bf',
    '0',
    '-g',
    gop,
    ...rate,
  ];
}

/**
 * libx264 for HomeKit live view. `zerolatency` turns on sliced threads, which cut every frame into
 * one slice per thread; ffmpeg then packs the small slices into STAP-A packets and iOS throws the
 * frames away (it keeps asking for a keyframe and never shows a picture). One slice per frame with
 * two frame threads keeps latency to about one frame. `veryfast` (CABAC, 8x8 transform) gives much
 * better quality per bit than `ultrafast` and still encodes 1080p15 well above real time.
 * @param {H264Opts} o
 */
function libx264Args({ scale, profile, level, gop, rate }) {
  return [
    '-vf',
    scale,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-tune',
    'zerolatency',
    '-x264-params',
    'sliced-threads=0:threads=2',
    '-profile:v',
    h264ProfileName(profile),
    '-level:v',
    h264LevelName(level),
    '-pix_fmt',
    'yuv420p',
    '-bf',
    '0',
    '-g',
    gop,
    '-keyint_min',
    gop,
    '-sc_threshold',
    '0',
    ...rate,
  ];
}

/** @type {Record<string, (o: H264Opts) => string[]>} */
const H264_ENCODERS = {
  copy: () => ['-c:v', 'copy'],
  h264_videotoolbox: videotoolboxArgs,
  h264_vaapi: vaapiArgs,
};

/**
 * ffmpeg args for the live video leg: HEVC Annex-B on stdin → H.264 SRTP.
 * @param {{ encoder: string, sourceCodec?: string, width: number, height: number, fps: number, kbps: number,
 *   profile: number, level: number, address: string, port: number, key: Buffer, salt: Buffer,
 *   payloadType: number, ssrc: number, mtu?: number, vaapiDevice?: string, debug?: boolean }} o
 */
export function buildVideoArgs(o) {
  const encoder = chooseVideoEncoder(o.encoder, o.sourceCodec);

  return [
    '-hide_banner',
    '-loglevel',
    o.debug ? 'verbose' : 'warning',
    '-nostats',
    ...(encoder === 'h264_vaapi'
      ? ['-vaapi_device', o.vaapiDevice ?? '/dev/dri/renderD128']
      : []),
    '-fflags',
    '+genpts',
    '-flags',
    'low_delay',
    '-probesize',
    '32768',
    '-analyzeduration',
    '0',
    '-use_wallclock_as_timestamps',
    '1',
    '-f',
    o.sourceCodec === 'h264' ? 'h264' : 'hevc',
    '-i',
    'pipe:0',
    '-an',
    '-sn',
    '-dn',
    ...h264EncoderArgs({ ...o, encoder }),
    '-fpsmax',
    String(o.fps),
    ...srtpOutput({ ...o, pktSize: o.mtu ?? 1316 }),
  ];
}

/**
 * ffmpeg args for the live audio leg: AAC-LC ADTS (16 kHz mono) on stdin → AAC-ELD or Opus SRTP.
 * @param {{ codec: 'aac-eld'|'opus', encoder: string, sampleRate: number /* kHz *\/, channels?: number, kbps: number,
 *   address: string, port: number, key: Buffer, salt: Buffer, payloadType: number, ssrc: number, packetTime?: number, debug?: boolean }} o
 */
export function buildAudioArgs(o) {
  const enc =
    o.codec === 'opus'
      ? [
          '-c:a',
          o.encoder || 'libopus',
          '-application',
          'lowdelay',
          '-frame_duration',
          String(o.packetTime || 20),
        ]
      : [
          '-c:a',
          o.encoder || 'libfdk_aac',
          '-profile:a',
          String(AAC_PROFILE.ELD),
          '-flags',
          '+global_header',
        ];

  return [
    '-hide_banner',
    '-loglevel',
    o.debug ? 'verbose' : 'warning',
    '-nostats',
    '-fflags',
    '+nobuffer',
    '-probesize',
    '32',
    '-analyzeduration',
    '0',
    '-use_wallclock_as_timestamps',
    '1',
    '-f',
    'aac',
    '-i',
    'pipe:0',
    '-vn',
    '-sn',
    '-dn',
    ...enc,
    '-af',
    'aresample=async=1',
    '-ar',
    `${o.sampleRate}k`,
    '-ac',
    String(o.channels ?? 1),
    '-b:a',
    `${o.kbps}k`,
    ...srtpOutput({ ...o, pktSize: 188 }),
  ];
}

/**
 * SDP describing HomeKit's return-audio SRTP stream, fed to ffmpeg on stdin.
 * @param {{ codec: 'aac-eld'|'opus', port: number, payloadType: number, sampleRate: number /* kHz *\/, key: Buffer, salt: Buffer, ipv6?: boolean, kbps?: number }} o
 */
export function buildReturnAudioSdp(o) {
  const net = o.ipv6 ? 'IP6' : 'IP4';
  const addr = o.ipv6 ? '::' : '0.0.0.0';
  const pt = o.payloadType;
  const codecLines =
    o.codec === 'opus'
      ? [`a=rtpmap:${pt} opus/48000/2`]
      : [
          `a=rtpmap:${pt} MPEG4-GENERIC/${o.sampleRate * 1000}/1`,
          `a=fmtp:${pt} profile-level-id=1;mode=AAC-hbr;sizelength=13;indexlength=3;indexdeltalength=3; config=${eldConfig(o.sampleRate)}`,
        ];

  return [
    'v=0',
    `o=- 0 0 IN ${net} ${addr}`,
    's=HomeKit Return Audio',
    `c=IN ${net} ${addr}`,
    't=0 0',
    `m=audio ${o.port} RTP/AVP ${pt}`,
    `b=AS:${o.kbps ?? 24}`,
    ...codecLines,
    `a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${Buffer.concat([o.key, o.salt]).toString('base64')}`,
    'a=rtcp-mux',
    '',
  ].join('\r\n');
}

/** AudioSpecificConfig (hex) for AAC-ELD mono, 480-sample frames, at 16 or 24 kHz. */
export function eldConfig(khz) {
  return khz === 24 ? 'F8EE2000' : 'F8F02000';
}

/** ffmpeg args for return audio: SDP on stdin → AAC-LC 16 kHz mono ADTS on stdout. */
export function buildReturnAudioArgs({ debug } = {}) {
  return [
    '-hide_banner',
    '-loglevel',
    debug ? 'verbose' : 'warning',
    '-nostats',
    '-protocol_whitelist',
    'pipe,udp,rtp,file,crypto',
    '-fflags',
    '+nobuffer',
    '-flags',
    'low_delay',
    '-f',
    'sdp',
    '-i',
    'pipe:0',
    '-map',
    '0:a:0',
    '-vn',
    '-c:a',
    'aac',
    '-profile:a',
    String(AAC_PROFILE.LOW),
    '-ar',
    '16000',
    '-ac',
    '1',
    '-b:a',
    '32k',
    '-flush_packets',
    '1',
    '-f',
    'adts',
    'pipe:1',
  ];
}

/** ffmpeg args for a snapshot: one HEVC keyframe access unit on stdin → JPEG on stdout. */
export function buildSnapshotArgs({
  width,
  height,
  sourceCodec = 'h265',
} = {}) {
  const vf =
    width && height
      ? [
          `-vf`,
          `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
        ]
      : [];

  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostats',
    '-f',
    sourceCodec === 'h264' ? 'h264' : 'hevc',
    '-i',
    'pipe:0',
    '-frames:v',
    '1',
    ...vf,
    '-q:v',
    '3',
    '-f',
    'image2',
    '-c:v',
    'mjpeg',
    'pipe:1',
  ];
}

/**
 * ffmpeg args for HKSV: HEVC on stdin (+ optional ADTS on fd 3) → fragmented MP4 on stdout.
 * Input timestamps come from the constant source rate (not wallclock) so a pre-buffer burst keeps its timing.
 * @param {{ encoder: string, width: number, height: number, fps: number, kbps: number, profile: number, level: number,
 *   iFrameIntervalMs: number, audio?: { sampleRate: number /* Hz *\/, channels: number, kbps: number } | null, sourceFps?: number, vaapiDevice?: string }} o
 */
export function buildRecordingArgs(o) {
  const encoder = chooseVideoEncoder(
    o.encoder === 'copy' ? 'libx264' : o.encoder,
  );
  const keyInterval = Math.max(
    0.5,
    Math.min(o.iFrameIntervalMs || 4000, 4000) / 1000,
  );

  return [
    '-hide_banner',
    '-loglevel',
    'warning',
    '-nostats',
    ...(encoder === 'h264_vaapi'
      ? ['-vaapi_device', o.vaapiDevice ?? '/dev/dri/renderD128']
      : []),
    '-fflags',
    '+genpts',
    '-r',
    String(o.sourceFps ?? SOURCE_FPS),
    '-f',
    'hevc',
    '-i',
    'pipe:0',
    ...(o.audio ? ['-f', 'aac', '-i', 'pipe:3'] : []),
    '-map',
    '0:v:0',
    ...(o.audio ? ['-map', '1:a:0'] : []),
    ...h264EncoderArgs({ ...o, encoder, gopSeconds: keyInterval }),
    '-fpsmax',
    String(o.fps),
    '-force_key_frames',
    `expr:gte(t,n_forced*${keyInterval})`,
    ...(o.audio
      ? [
          '-c:a',
          'aac',
          '-profile:a',
          String(AAC_PROFILE.LOW),
          '-ar',
          String(o.audio.sampleRate),
          '-ac',
          String(o.audio.channels || 1),
          '-b:a',
          `${o.audio.kbps || 32}k`,
        ]
      : ['-an']),
    '-f',
    'mp4',
    '-movflags',
    'frag_keyframe+empty_moov+default_base_moof+skip_trailer',
    'pipe:1',
  ];
}

/**
 * Incremental ISO-BMFF box reader: yields complete top-level boxes from a byte stream.
 */
export class Mp4BoxReader {
  constructor() {
    this.buf = Buffer.alloc(0);
  }
  /** @param {Buffer} chunk @returns {{ type: string, data: Buffer }[]} */
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out = [];

    while (this.buf.length >= 8) {
      let size = this.buf.readUInt32BE(0);
      const type = this.buf.toString('latin1', 4, 8);
      let header = 8;

      if (size === 1) {
        if (this.buf.length < 16) break;
        size = Number(this.buf.readBigUInt64BE(8));
        header = 16;
      }

      if (size < header) {
        this.buf = Buffer.alloc(0);
        break;
      } // corrupt; drop

      if (this.buf.length < size) break;
      out.push({ type, data: this.buf.subarray(0, size) });
      this.buf = this.buf.subarray(size);
    }

    return out;
  }
}
