// Portions adapted from homebridge-eufy (Apache-2.0): HomeKit camera streaming delegate. See NOTICE.
// Byte-stream helpers shared by the streaming and recording delegates.

import { createSocket } from 'node:dgram';

/** Split a byte stream into complete ADTS frames. */
export class AdtsSplitter {
  constructor() {
    this.buf = Buffer.alloc(0);
  }
  /** @param {Buffer} chunk @returns {Buffer[]} */
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out = [];
    let i = 0;

    while (this.buf.length - i >= 7) {
      if (this.buf[i] !== 0xff || (this.buf[i + 1] & 0xf6) !== 0xf0) {
        i++;
        continue;
      } // resync

      const len =
        ((this.buf[i + 3] & 0x03) << 11) |
        (this.buf[i + 4] << 3) |
        (this.buf[i + 5] >> 5);

      if (len < 7) {
        i++;
        continue;
      }

      if (this.buf.length - i < len) break;
      out.push(Buffer.from(this.buf.subarray(i, i + len)));
      i += len;
    }

    this.buf = this.buf.subarray(i);

    return out;
  }
}

/** Does this HEVC/H.264 access unit carry its own parameter sets? */
export function hasParamSets(au, codec = 'h265') {
  for (let i = 0; i + 3 < au.length; i++) {
    if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1) {
      const t = codec === 'h264' ? au[i + 3] & 0x1f : (au[i + 3] >> 1) & 0x3f;

      if (codec === 'h264' ? t === 7 : t === 32 || t === 33) return true;
      i += 2;
    }
  }

  return false;
}

/** Prefix a keyframe with the stream's cached parameter sets if it lacks them. */
export function withParamSets(frame, paramSets) {
  if (!frame.keyframe || hasParamSets(frame.data, frame.codec) || !paramSets)
    return frame.data;
  const sc = Buffer.from([0, 0, 0, 1]);
  const parts = [];

  for (const n of [
    ...(paramSets.vps ?? []),
    ...(paramSets.sps ?? []),
    ...(paramSets.pps ?? []),
  ])
    parts.push(sc, n);

  return Buffer.concat([...parts, frame.data]);
}

export function reservePort(ipv6) {
  return new Promise((resolve, reject) => {
    const s = createSocket(ipv6 ? 'udp6' : 'udp4');

    s.once('error', reject);
    s.bind(0, () => {
      const { port } = s.address();

      s.close(() => resolve(port));
    });
  });
}

export function bindSocket(ipv6) {
  return new Promise((resolve, reject) => {
    const s = createSocket(ipv6 ? 'udp6' : 'udp4');

    s.once('error', reject);
    s.bind(0, () => {
      s.removeListener('error', reject);
      s.on('error', () => {});
      resolve(s);
    });
  });
}
