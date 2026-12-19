// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
/**
 * Annex-B elementary-stream helpers (H.264 / H.265).
 *
 * H.264: NAL type = `b & 0x1f`; SPS 7, PPS 8, IDR 5.
 * H.265: NAL type = `(b >> 1) & 0x3f`; VPS 32, SPS 33, PPS 34, IDR 19/20 (IDR_W_RADL / IDR_N_LP), CRA 21.
 *
 * @module media/annexb
 */

/** @typedef {'h264'|'h265'} VideoCodec */
/** @typedef {{ codec: VideoCodec, vps: Buffer[], sps: Buffer[], pps: Buffer[] }} ParamSets */

export const ANNEXB_START = Buffer.from([0x00, 0x00, 0x00, 0x01]);

/**
 * Byte offsets of every NAL payload (first byte after a 3- or 4-byte start code).
 * @param {Buffer} buf
 * @returns {number[]}
 */
function nalStarts(buf) {
  const out = [];

  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] !== 0 || buf[i + 1] !== 0) continue;

    if (buf[i + 2] === 1) {
      out.push(i + 3);
      i += 2;
    } else if (buf[i + 2] === 0 && buf[i + 3] === 1) {
      out.push(i + 4);
      i += 3;
    }
  }

  return out;
}

/** Back up from a NAL payload offset over its start code to the code's first byte. */
function startCodeBegin(buf, payloadOffset) {
  const three = payloadOffset - 3;

  if (three >= 1 && buf[three - 1] === 0) return three - 1;

  return three;
}

/**
 * Split an Annex-B buffer into NAL bodies (start codes stripped).
 * @param {Buffer} buf
 * @returns {Buffer[]}
 */
export function annexbSplit(buf) {
  const offsets = nalStarts(buf);
  const nals = [];

  for (let k = 0; k < offsets.length; k++) {
    const end =
      k + 1 < offsets.length ? startCodeBegin(buf, offsets[k + 1]) : buf.length;
    const nal = buf.subarray(offsets[k], end);

    if (nal.length) nals.push(nal);
  }

  return nals;
}

/**
 * Join NAL bodies back into one Annex-B buffer with 4-byte start codes.
 * @param {Buffer[]} nals
 */
export function annexbJoin(nals) {
  const parts = [];

  for (const n of nals) parts.push(ANNEXB_START, n);

  return Buffer.concat(parts);
}

/**
 * Whether a buffer begins with an Annex-B start code (i.e. opens an access unit).
 * @param {Buffer|undefined} body
 */
export function beginsWithStartCode(body) {
  if (!body || body.length < 4 || body[0] !== 0 || body[1] !== 0) return false;

  return body[2] === 1 || (body[2] === 0 && body[3] === 1);
}

/**
 * NAL unit type of a NAL body for the given codec.
 * @param {Buffer} nal  @param {VideoCodec} codec
 */
export function nalType(nal, codec) {
  return codec === 'h265' ? (nal[0] >> 1) & 0x3f : nal[0] & 0x1f;
}

/**
 * Sniff the codec of an access unit from its parameter-set NALs (only the first ~64 bytes are scanned,
 * config NALs lead a keyframe). `undefined` for a unit without parameter sets.
 * @param {Buffer} buf
 * @returns {VideoCodec|undefined}
 */
export function sniffCodec(buf) {
  for (const p of nalStarts(buf)) {
    if (p > 64) break;
    const b = buf[p];
    const hevc = (b >> 1) & 0x3f;

    // HEVC VPS/SPS/PPS headers also have forbidden_zero=0 and layer/tid byte 0x01.
    if ((hevc === 32 || hevc === 33 || hevc === 34) && buf[p + 1] === 0x01)
      return 'h265';
    const avc = b & 0x1f;

    if (avc === 7 || avc === 8) return 'h264';
  }

  return undefined;
}

/**
 * Whether the access unit contains an IDR picture.
 * @param {Buffer} buf  @param {VideoCodec} codec
 */
export function hasIdr(buf, codec) {
  for (const p of nalStarts(buf)) {
    const b = buf[p];

    if (codec === 'h265') {
      const t = (b >> 1) & 0x3f;

      if (t === 19 || t === 20) return true;
    } else if ((b & 0x1f) === 5) return true;
  }

  return false;
}

/**
 * Extract VPS/SPS/PPS NAL bodies from an access unit. `undefined` when none are present.
 * @param {Buffer} buf
 * @returns {ParamSets|undefined}
 */
export function extractParamSets(buf) {
  const codec = sniffCodec(buf);

  if (!codec) return undefined;
  /** @type {ParamSets} */
  const sets = { codec, vps: [], sps: [], pps: [] };

  for (const nal of annexbSplit(buf)) {
    const t = nalType(nal, codec);

    if (codec === 'h265') {
      if (t === 32) sets.vps.push(nal);
      else if (t === 33) sets.sps.push(nal);
      else if (t === 34) sets.pps.push(nal);
    } else if (t === 7) sets.sps.push(nal);
    else if (t === 8) sets.pps.push(nal);
  }

  if (!sets.sps.length && !sets.pps.length) return undefined;

  return sets;
}

/**
 * Fold what `buf` announces into `current` per kind (a unit re-stating only an SPS keeps the PPS).
 * @param {Buffer} buf  @param {ParamSets|undefined} current
 * @returns {ParamSets|undefined}
 */
export function updatedParamSets(buf, current) {
  const a = extractParamSets(buf);

  if (!a) return current;

  if (!current || current.codec !== a.codec) return a;

  return {
    codec: a.codec,
    vps: a.vps.length ? a.vps : current.vps,
    sps: a.sps.length ? a.sps : current.sps,
    pps: a.pps.length ? a.pps : current.pps,
  };
}

/**
 * Prefix an access unit with parameter sets (VPS → SPS → PPS) so it decodes on its own.
 * @param {Buffer} annexb  @param {ParamSets} sets
 */
export function prefixParamSets(annexb, sets) {
  const ordered = [...sets.vps, ...sets.sps, ...sets.pps];

  if (!ordered.length) return annexb;

  return Buffer.concat([annexbJoin(ordered), annexb]);
}
