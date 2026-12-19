// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
/**
 * ADTS (AAC transport) helpers. The E21 audio path in both directions is AAC-LC, 16 kHz, mono; one frame
 * is 1024 samples = exactly 64 ms.
 *
 * Header (MSB first): FFF sync · ID/layer · protection_absent (1 ⇒ 7-byte header, 0 ⇒ 9 with CRC) ·
 * profile-1 (2b) · sampling index (4b) · private · channel config (3b) · … · frame_length (13b, header+payload) ·
 * buffer fullness (11b) · raw blocks-1 (2b).
 *
 * @module media/adts
 */

export const AAC_SAMPLE_RATE = 16000;
export const AAC_SAMPLES_PER_FRAME = 1024;
/** 64 ms. */
export const AAC_FRAME_MS = (AAC_SAMPLES_PER_FRAME * 1000) / AAC_SAMPLE_RATE;
/** Largest talk-back frame the camera accepts (the app drops longer ones before sending). */
export const MAX_AUDIO_FRAME_BYTES = 640;

const PROFILE_AAC_LC = 1; // profile field = object type - 1
const FREQ_INDEX_16K = 8;
const SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025,
  8000, 7350,
];

/**
 * @typedef {{ frameLength: number, headerLength: number, profile: number, frequencyIndex: number, channels: number }} AdtsHeader
 */

/**
 * Parse an ADTS header at `offset`, or `undefined` when there is none.
 * @param {Buffer} buf @param {number} [offset]
 * @returns {AdtsHeader|undefined}
 */
export function parseAdtsHeader(buf, offset = 0) {
  if (offset + 7 > buf.length) return undefined;

  if (buf[offset] !== 0xff || (buf[offset + 1] & 0xf6) !== 0xf0)
    return undefined; // sync + layer 00
  const headerLength = buf[offset + 1] & 0x01 ? 7 : 9;
  const frameLength =
    ((buf[offset + 3] & 0x03) << 11) |
    (buf[offset + 4] << 3) |
    ((buf[offset + 5] & 0xe0) >> 5);

  if (frameLength < headerLength) return undefined;

  return {
    frameLength,
    headerLength,
    profile: (buf[offset + 2] & 0xc0) >> 6,
    frequencyIndex: (buf[offset + 2] & 0x3c) >> 2,
    channels: ((buf[offset + 2] & 0x01) << 2) | ((buf[offset + 3] & 0xc0) >> 6),
  };
}

/** Whether a header is AAC-LC 16 kHz mono — the only format the camera plays. @param {AdtsHeader} h */
export function isSupportedAdts(h) {
  return (
    h.profile === PROFILE_AAC_LC &&
    h.frequencyIndex === FREQ_INDEX_16K &&
    h.channels === 1
  );
}

/** @param {AdtsHeader} h */
export function describeAdts(h) {
  const rate = SAMPLE_RATES[h.frequencyIndex] ?? `index ${h.frequencyIndex}`;
  const profile =
    h.profile === PROFILE_AAC_LC ? 'AAC-LC' : `profile field ${h.profile}`;

  return `${profile}, ${rate} Hz, ${h.channels} channel(s)`;
}

/**
 * Build a 7-byte ADTS header (no CRC) for a raw AAC access unit.
 * @param {number} payloadLength raw AAC bytes after the header
 * @param {{ sampleRate?: number, channels?: number, objectType?: number }} [o]
 */
export function buildAdtsHeader(payloadLength, o = {}) {
  const freq = Math.max(
    0,
    SAMPLE_RATES.indexOf(o.sampleRate ?? AAC_SAMPLE_RATE),
  );
  const ch = o.channels ?? 1;
  const profile = (o.objectType ?? 2) - 1;
  const len = payloadLength + 7;
  const h = Buffer.alloc(7);

  h[0] = 0xff;
  h[1] = 0xf1; // MPEG-4, layer 0, no CRC
  h[2] = ((profile & 0x03) << 6) | ((freq & 0x0f) << 2) | ((ch >> 2) & 0x01);
  h[3] = ((ch & 0x03) << 6) | ((len >> 11) & 0x03);
  h[4] = (len >> 3) & 0xff;
  h[5] = ((len & 0x07) << 5) | 0x1f; // buffer fullness 0x7FF (VBR)
  h[6] = 0xfc; // fullness low bits, 1 raw block

  return h;
}

/**
 * Incremental ADTS frame scanner: feed arbitrary chunks, get whole frames back (each still carrying its
 * ADTS header). Resyncs byte by byte over garbage.
 */
export class AdtsFrameReader {
  constructor() {
    /** @type {Buffer} */
    this.buffered = Buffer.alloc(0);
  }

  /** @param {Buffer} chunk @returns {Buffer[]} */
  push(chunk) {
    this.buffered = this.buffered.length
      ? Buffer.concat([this.buffered, chunk])
      : chunk;
    const frames = [];
    let at = 0;

    for (;;) {
      const h = parseAdtsHeader(this.buffered, at);

      if (!h) {
        if (at + 7 > this.buffered.length) break;
        at++;
        continue;
      }

      if (at + h.frameLength > this.buffered.length) break;
      frames.push(this.buffered.subarray(at, at + h.frameLength));
      at += h.frameLength;
    }

    this.buffered = at ? this.buffered.subarray(at) : this.buffered;

    return frames;
  }

  get pending() {
    return this.buffered.length;
  }
}
