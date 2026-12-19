// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
/**
 * The few P2P commands the media layer sends, expressed against the `P2PSession` contract
 * (`sendJson` / `sendRaw`). If the session exposes a dedicated hook (`sendLiveKeepalive`,
 * `stopLiveMedia`, `sendAudioFrame`) it is preferred, so the p2p layer can own sequence numbers,
 * encryption level and retransmission where the wire needs it.
 *
 * @module media/session-io
 */

export const CMD_CONTROL_PAYLOAD = 1700;
export const CMD_START_LIVE = 1000; // 1700 inner commandType
export const CMD_START_SPEAK = 1001; // 1700 inner commandType
export const CMD_END_SPEAK = 1002; // 1700 inner commandType
export const CMD_STOP_REALTIME_MEDIA = 1004; // direct command, body = u32 LE channel
export const CMD_STREAM_KEEPALIVE = 1139; // direct void command
export const AUDIO_SEND_HEADER_BYTES = 16;

/**
 * The own-session START_LIVE `data` object (inner commandType 1000), byte-verified by the reference
 * against the eufy app's level-2 start for an own-session camera.
 * @param {{ channel: number, accountId: string, encryptkey: string, now?: number }} o
 */
export function startLiveData({
  channel,
  accountId,
  encryptkey,
  now = Date.now(),
}) {
  return {
    cmd: CMD_START_LIVE,
    account_id: accountId,
    accountId,
    mValueStrSub: accountId,
    mChannel: channel,
    mValue3: 0,
    mValue5: 0,
    msg_id: 1,
    camera_type: 0,
    entrytype: 0,
    extValue: CMD_START_LIVE,
    ivalue: 1,
    restore: 0,
    streamtype: 2,
    video_type: 12,
    timestamp: now,
    transaction: String(now),
    encryptkey,
  };
}

/** u32 LE channel — the whole body of the own-session 1004 stop. @param {number} channel */
export function channelBody(channel) {
  const b = Buffer.alloc(4);

  b.writeUInt32LE(channel >>> 0, 0);

  return b;
}

/**
 * Outbound talk-back audio body for `CMD_AUDIO_FRAME` (1301):
 * `[u32 LE frame.length][u32 LE channel][8 zero bytes]` + one whole ADTS frame.
 * @param {number} channel @param {Buffer} adts
 */
export function talkbackAudioBody(channel, adts) {
  const h = Buffer.alloc(AUDIO_SEND_HEADER_BYTES);

  h.writeUInt32LE(adts.length, 0);
  h.writeUInt32LE(channel >>> 0, 4);

  return Buffer.concat([h, adts]);
}

/** Run a possibly-async fire-and-forget call, routing failures to `onError`. */
export function fireAndForget(fn, onError) {
  try {
    const r = fn();

    if (r && typeof r.then === 'function') r.then(undefined, onError);
  } catch (e) {
    onError(e);
  }
}

/** @param {any} session @param {number} channel @param {(e:unknown)=>void} onError */
export function sendKeepalive(session, channel, onError) {
  fireAndForget(
    () =>
      typeof session.sendLiveKeepalive === 'function'
        ? session.sendLiveKeepalive(channel)
        : session.sendRaw(CMD_STREAM_KEEPALIVE, Buffer.alloc(0), {
            channel,
            expectAnswer: false,
          }),
    onError,
  );
}

/** @param {any} session @param {number} channel @param {(e:unknown)=>void} onError */
export function sendStop(session, channel, onError) {
  fireAndForget(
    () =>
      typeof session.stopLiveMedia === 'function'
        ? session.stopLiveMedia(channel)
        : session.sendRaw(CMD_STOP_REALTIME_MEDIA, channelBody(channel), {
            channel,
            expectAnswer: false,
          }),
    onError,
  );
}

/** @param {any} session @param {number} channel @param {Buffer} adts @param {(e:unknown)=>void} onError */
export function sendAudio(session, channel, adts, onError) {
  fireAndForget(
    () =>
      typeof session.sendAudioFrame === 'function'
        ? session.sendAudioFrame(channel, adts)
        : session.sendRaw(1301, talkbackAudioBody(channel, adts), {
            channel,
            expectAnswer: false,
            dataType: 'video', // d1 01 data-type channel, plaintext (signCode 0), own seq counter
            encrypt: false,
          }),
    onError,
  );
}

/** Known refusal codes → hint appended to the error message. */
const REFUSAL_HINTS = new Map([
  [-128, ' (privacy mode on?)'],
  [-114, ' (camera busy: another client is talking)'],
]);

/** Human-readable error for a refused 1700 answer. @param {unknown} e @param {string} what */
export function describeRefusal(e, what) {
  const code = /** @type {any} */ (e)?.code;

  if (typeof code === 'number') {
    const hint = REFUSAL_HINTS.get(code) ?? '';
    const err = new Error(`${what} refused by camera: code ${code}${hint}`);

    /** @type {any} */ (err).code = code;
    /** @type {any} */ (err).cause = e;

    return err;
  }

  return e instanceof Error ? e : new Error(String(e));
}
