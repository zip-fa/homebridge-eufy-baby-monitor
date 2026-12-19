// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
/**
 * Media layer: live stream + talk-back on top of `P2PSession` (see docs/CONTRACTS.md).
 *
 * Contract exports
 * - `startLive(session, { channel = 0, quality?, accountId?, keepAliveMs = 3000, firstFrameTimeoutMs = 15000,
 *   stallTimeoutMs = 10000, log? }) -> Promise<LiveHandle>`; shared + ref-counted per (session, channel).
 *   Handle events: `video` `{ codec, data /* Annex-B AU *\/, keyframe, timestamp /* arrival ms *\/,
 *   sourceTimestamp /* camera ms *\/, width, height, fps }`, `audio` `{ codec: 'aac-lc', data /* ADTS *\/,
 *   sampleRate, channels, timestamp /* arrival ms *\/ }`, `end` (reason: 'stopped' | 'session-closed' |
 *   'no-media' | 'stalled'), `error`. Each handle's first video frame is a keyframe.
 *   Handle getters: `codec`, `paramSets` ({codec,vps,sps,pps} NAL bodies), `width`, `height`. `stop()`.
 * - `startTalkback(session, { channel = 0, autoLive = true, highWaterMs, idleTimeoutMs, log? }) -> Promise<Talkback>`;
 *   `write(adts) -> boolean` (false = above high-water, wait for `drain`), `end()` (play out then close),
 *   `stop()` (close now); events `error`, `drain`, `finished`, `end` (reason).
 *
 * Extra exports (for the HomeKit layer)
 * - Annex-B: `annexbSplit(buf) -> Buffer[]` (NAL bodies), `annexbJoin(nals)`, `sniffCodec(au) -> 'h264'|'h265'|undefined`,
 *   `hasIdr(au, codec)`, `nalType(nal, codec)`, `extractParamSets(au) -> {codec,vps,sps,pps}|undefined`,
 *   `updatedParamSets(au, current)`, `prefixParamSets(au, sets)`, `beginsWithStartCode(buf)`.
 * - ADTS: `parseAdtsHeader`, `buildAdtsHeader(payloadLen, {sampleRate, channels})`, `AdtsFrameReader`,
 *   `isSupportedAdts`, `AAC_FRAME_MS` (64), `MAX_AUDIO_FRAME_BYTES` (640).
 * - Wire (mostly for tests/diagnostics): `parseVideoFrameHeader`, `decodeVideoPayload`, `parseAudioFrame`,
 *   `MediaKeyPair`, `mediaKeysFor(session)`, `startLiveData`, `talkbackAudioBody`, `AccessUnitAssembler`.
 *
 * @module media
 */
export {
  startLive,
  LiveHandle,
  LiveSource,
  mediaKeysFor,
  activeSource,
} from './live.js';
export { startTalkback, Talkback } from './talkback.js';
export {
  annexbSplit,
  annexbJoin,
  sniffCodec,
  hasIdr,
  nalType,
  extractParamSets,
  updatedParamSets,
  prefixParamSets,
  beginsWithStartCode,
} from './annexb.js';
export {
  parseAdtsHeader,
  buildAdtsHeader,
  AdtsFrameReader,
  isSupportedAdts,
  AAC_FRAME_MS,
  MAX_AUDIO_FRAME_BYTES,
} from './adts.js';
export {
  parseVideoFrameHeader,
  decodeVideoPayload,
  parseAudioFrame,
  MediaKeyPair,
  AccessUnitAssembler,
  CMD_VIDEO_FRAME,
  CMD_AUDIO_FRAME,
} from './frames.js';
export { startLiveData, talkbackAudioBody, channelBody } from './session-io.js';
