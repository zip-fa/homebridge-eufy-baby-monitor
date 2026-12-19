// Portions adapted from homebridge-eufy (Apache-2.0): HomeKit SRTP return audio. See NOTICE.
// HomeKit return audio: SRTP → ffmpeg → AAC-LC ADTS → camera talk-back.

import {
  buildReturnAudioArgs,
  buildReturnAudioSdp,
  spawnFfmpeg,
} from './ffmpeg.js';
import { AdtsSplitter } from './media-util.js';

const TALKBACK_IDLE = 2_500;

// silenceremove drops HomeKit's silent packets so talk-back (half-duplex: mutes the camera mic)
// only opens while someone actually speaks.
const SILENCE_FILTER =
  'silenceremove=start_periods=1:start_threshold=-50dB:stop_periods=-1:stop_duration=0.6:stop_threshold=-50dB';

/** ffmpeg args for the return-audio leg, with the silence filter inserted before the output. */
function returnAudioArgs(debug) {
  const args = buildReturnAudioArgs({ debug });
  const outIdx = args.indexOf('-flush_packets');

  args.splice(outIdx, 0, '-af', SILENCE_FILTER);

  return args;
}

/**
 * Start the return-audio leg for a streaming session.
 * @param {{ device: any, log: any, label: string, ffmpegPath: string, debug: boolean }} env
 * @param {any} session  streaming session ({ p, procs, cleanup, stopped, talkback })
 * @param {any} a        HAP audio request parameters
 */
export function startReturnAudio(env, session, a) {
  const { log, label } = env;
  const { p } = session;
  const sdp = buildReturnAudioSdp({
    codec: a.codec === 'OPUS' ? 'opus' : 'aac-eld',
    port: p.audioReturnPort,
    payloadType: a.pt,
    sampleRate: a.sample_rate || 16,
    key: p.audioKey,
    salt: p.audioSalt,
    ipv6: p.ipv6,
    kbps: a.max_bit_rate || 24,
  });
  const proc = spawnFfmpeg(env.ffmpegPath, returnAudioArgs(env.debug), {
    log,
    label: `${label} return-audio`,
  });

  session.procs.push(proc);
  proc.stdin.end(sdp);
  const splitter = new AdtsSplitter();
  /** @type {NodeJS.Timeout | undefined} */
  let idle;
  /** @type {Promise<void> | null} */
  let opening = null;
  const closeTalkback = () => {
    const tb = session.talkback;

    session.talkback = null;

    if (!tb) return;
    log.debug(`[${label}] talk-back closed`);
    try {
      tb.end();
    } catch {
      /* ignore */
    }
  };
  const openTalkback = () =>
    env.device
      .talkback()
      .then((tb) => {
        if (session.stopped) {
          tb.end();

          return;
        }

        tb.on?.('error', (e) =>
          log.debug(`[${label}] talk-back error: ${e?.message ?? e}`),
        );
        session.talkback = tb;
        log.debug(`[${label}] talk-back opened`);
      })
      .catch((e) => log.warn(`[${label}] talk-back failed: ${e.message}`))
      .finally(() => {
        opening = null;
      });
  /** @param {Buffer[]} frames */
  const writeFrames = (frames) => {
    for (const f of frames) {
      try {
        session.talkback?.write(f);
      } catch {
        /* ignore */
      }
    }
  };

  session.cleanup.push(() => {
    clearTimeout(idle);
    closeTalkback();
  });
  proc.stdout.on('data', (chunk) => {
    const frames = splitter.push(chunk);

    if (!frames.length || session.stopped) return;
    clearTimeout(idle);
    idle = setTimeout(closeTalkback, TALKBACK_IDLE);

    if (session.talkback) {
      writeFrames(frames);

      return;
    }

    opening ??= openTalkback();
    void opening.then(() => writeFrames(frames));
  });
}
