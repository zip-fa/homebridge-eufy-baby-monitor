import assert from 'node:assert/strict';
import {
  constants,
  createCipheriv,
  publicEncrypt,
  randomBytes,
} from 'node:crypto';
import { EventEmitter } from 'node:events';
// Offline tests for src/media (fake P2PSession; synthetic frames shaped like the reference's fixtures).
import { test, describe } from 'node:test';

import {
  startLive,
  startTalkback,
  annexbSplit,
  sniffCodec,
  hasIdr,
  extractParamSets,
  prefixParamSets,
  parseAdtsHeader,
  buildAdtsHeader,
  AdtsFrameReader,
  parseVideoFrameHeader,
  decodeVideoPayload,
  MediaKeyPair,
  mediaKeysFor,
  talkbackAudioBody,
} from '../src/media/index.js';
import { describeRefusal } from '../src/media/session-io.js';
import { Talkback } from '../src/media/talkback.js';

// ---------- fixtures ----------
const SC = Buffer.from([0, 0, 0, 1]);
const nal = (h0, h1, n = 20, fill = 0xaa) =>
  Buffer.concat([Buffer.from([h0, h1]), Buffer.alloc(n, fill)]);
const VPS = nal(0x40, 0x01, 22);
const SPS = nal(0x42, 0x01, 40);
const PPS = nal(0x44, 0x01, 6);
const IDR = (n = 300) => nal(0x26, 0x01, n, 0x55); // IDR_W_RADL
const TRAIL = (n = 120) => nal(0x02, 0x01, n, 0x33); // TRAIL_R
const au = (...nals) => Buffer.concat(nals.flatMap((n) => [SC, n]));
const HEVC_KEY = () => au(VPS, SPS, PPS, IDR());
const HEVC_P = () => au(TRAIL());

/** 22-byte CMD_VIDEO_FRAME header. */
function videoHeader({
  len,
  keyframe,
  seq = 0,
  fps = 15,
  width = 1920,
  height = 1080,
  ts = 1000,
}) {
  const h = Buffer.alloc(0x16);

  h.writeUInt32LE(len, 0);
  h[4] = keyframe ? 1 : 0;
  h.writeUInt16LE(seq, 6);
  h.writeUInt16LE(fps, 8);
  h.writeInt16LE(width, 0x0a);
  h.writeInt16LE(height, 0x0c);
  h.writeUInt32LE(ts, 0x0e);

  return h;
}

const plainVideo = (body, o = {}) =>
  Buffer.concat([videoHeader({ len: body.length, ...o }), body]);

/** Sealed frame exactly as the camera builds it for our `encryptkey`. */
function sealedVideo(body, keys, aesKey, o = {}) {
  const wrapped = publicEncrypt(
    { key: keys.publicKey, padding: constants.RSA_PKCS1_PADDING },
    aesKey,
  );
  const c = createCipheriv(
    aesKey.length === 32 ? 'aes-256-ecb' : 'aes-128-ecb',
    aesKey,
    null,
  );

  c.setAutoPadding(false);
  const head = Buffer.concat([c.update(body.subarray(0, 128)), c.final()]);

  return Buffer.concat([
    videoHeader({ len: body.length, ...o }),
    wrapped,
    Buffer.from([0]),
    head,
    body.subarray(128),
  ]);
}

function audioFrame(payload, codecId = 0) {
  const h = Buffer.alloc(16);

  h.writeUInt32LE(payload.length, 0);
  h[5] = codecId;

  return Buffer.concat([h, payload]);
}

const adts = (n = 100) =>
  Buffer.concat([buildAdtsHeader(n), Buffer.alloc(n, 0x21)]);

class FakeSession extends EventEmitter {
  constructor({ startCode = 0, speakAnswer = true } = {}) {
    super();
    this.calls = [];
    this.startCode = startCode;
    this.speakAnswer = speakAnswer;
    this.accountId = 'acct';
  }
  async sendJson(sub, data, opts) {
    this.calls.push({ kind: 'json', sub, data, opts });

    if (sub === 1000 && this.startCode !== 0) {
      const e = new Error('P2PCommandError');

      e.code = this.startCode;
      throw e;
    }

    if (sub === 1001 && !this.speakAnswer) return new Promise(() => {});

    return { code: 0 };
  }
  async sendRaw(commandId, buffer, opts) {
    this.calls.push({ kind: 'raw', commandId, buffer, opts });
  }
  frame(commandId, data, signCode = 0) {
    this.emit('message', {
      commandId,
      channel: 1,
      data,
      header: { signCode, commandId },
    });
  }
  raw(cmd) {
    return this.calls.filter((c) => c.kind === 'raw' && c.commandId === cmd);
  }
  json(sub) {
    return this.calls.filter((c) => c.kind === 'json' && c.sub === sub);
  }
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// ---------- codec helpers ----------
describe('annexb helpers', () => {
  test('split / sniff / idr / param sets on HEVC', () => {
    const k = HEVC_KEY();
    const nals = annexbSplit(k);

    assert.equal(nals.length, 4);
    assert.deepEqual(nals[0], VPS);
    assert.equal(sniffCodec(k), 'h265');
    assert.equal(sniffCodec(HEVC_P()), undefined);
    assert.ok(hasIdr(k, 'h265'));
    assert.ok(!hasIdr(HEVC_P(), 'h265'));
    const ps = extractParamSets(k);

    assert.deepEqual(ps, { codec: 'h265', vps: [VPS], sps: [SPS], pps: [PPS] });
    const p = prefixParamSets(HEVC_P(), ps);

    assert.equal(annexbSplit(p).length, 4);
  });
  test('H.264 detection', () => {
    const k = au(
      Buffer.from([0x67, 0x64, 0, 0x1f]),
      Buffer.from([0x68, 0xee]),
      Buffer.from([0x65, 0x88, 1]),
    );

    assert.equal(sniffCodec(k), 'h264');
    assert.ok(hasIdr(k, 'h264'));
  });
  test('3-byte start codes', () => {
    const b = Buffer.concat([
      Buffer.from([0, 0, 1]),
      VPS,
      Buffer.from([0, 0, 1]),
      SPS,
    ]);

    assert.deepEqual(annexbSplit(b), [VPS, SPS]);
  });
});

describe('ADTS', () => {
  test('build/parse round trip, 16 kHz mono LC', () => {
    const f = adts(93);
    const h = parseAdtsHeader(f);

    assert.equal(h.frameLength, 100);
    assert.equal(h.profile, 1);
    assert.equal(h.frequencyIndex, 8);
    assert.equal(h.channels, 1);
  });
  test('reader recovers frames across arbitrary chunking and garbage', () => {
    const stream = Buffer.concat([
      Buffer.from([1, 2, 3]),
      adts(50),
      adts(60),
      adts(70),
    ]);
    const r = new AdtsFrameReader();
    const out = [];

    for (let i = 0; i < stream.length; i += 11)
      out.push(...r.push(stream.subarray(i, i + 11)));
    assert.deepEqual(
      out.map((f) => f.length),
      [57, 67, 77],
    );
    assert.equal(r.pending, 0);
  });
});

// ---------- wire formats ----------
describe('video frame wire format', () => {
  test('header offsets on a real captured keyframe header (reference fixture)', () => {
    const h = parseVideoFrameHeader(
      Buffer.from('I7MDAAEAAAAAAAAJEAUAAAAAAAAAAAI=', 'base64'),
    );

    assert.equal(h.payloadLength, 0x3b323);
    assert.equal(h.keyframe, true);
    assert.equal(h.width, 2304);
    assert.equal(h.height, 1296);
  });
  test('plaintext frame: header stripped', () => {
    const body = HEVC_KEY();

    assert.deepEqual(
      decodeVideoPayload(plainVideo(body, { keyframe: true }), 0, undefined),
      body,
    );
  });
  for (const keyLen of [16, 32]) {
    test(`sealed frame: RSA-wrapped AES-${keyLen * 8} key, first 128 B ECB`, () => {
      const keys = new MediaKeyPair();

      assert.match(keys.modulusHex, /^[0-9a-f]{256}$/);
      const body = HEVC_KEY();
      const frame = sealedVideo(body, keys, randomBytes(keyLen), {
        keyframe: true,
      });

      assert.deepEqual(decodeVideoPayload(frame, 1, keys), body);
      assert.deepEqual(
        decodeVideoPayload(frame, undefined, keys),
        body,
        'signCode unknown → sniffed',
      );
      assert.equal(
        decodeVideoPayload(frame, 1, new MediaKeyPair()),
        undefined,
        'wrong key fails closed',
      );
    });
  }

  test('outbound talkback body: [u32 len][u32 channel][8 zero] + ADTS', () => {
    const f = adts(100);
    const b = talkbackAudioBody(0, f);

    assert.equal(b.length, 16 + 107);
    assert.equal(b.readUInt32LE(0), 107);
    assert.equal(b.readUInt32LE(4), 0);
    assert.deepEqual(b.subarray(8, 16), Buffer.alloc(8));
    assert.deepEqual(b.subarray(16), f);
  });
});

// ---------- live ----------
describe('startLive', () => {
  test('sends 1700/1000 start with the reference payload and emits video/audio', async () => {
    const s = new FakeSession();
    const live = await startLive(s, { channel: 0 });
    const [start] = s.json(1000);

    assert.equal(start.opts.channel, 0);
    const d = start.data;

    assert.equal(d.cmd, 1000);
    assert.equal(d.video_type, 12);
    assert.equal(d.streamtype, 2);
    assert.equal(d.msg_id, 1);
    assert.equal(d.extValue, 1000);
    assert.equal(d.mChannel, 0);
    assert.equal(d.account_id, 'acct');
    assert.equal(d.encryptkey, mediaKeysFor(s).modulusHex);
    assert.equal(d.transaction, String(d.timestamp));

    const videos = [];
    const audios = [];

    live.on('video', (v) => videos.push(v));
    live.on('audio', (a) => audios.push(a));
    s.frame(1300, plainVideo(HEVC_P(), { keyframe: false, seq: 1 })); // before keyframe: dropped
    const keys = mediaKeysFor(s);
    const key = HEVC_KEY();

    s.frame(
      1300,
      sealedVideo(key, keys, randomBytes(16), {
        keyframe: true,
        seq: 2,
        ts: 5000,
      }),
      1,
    );
    s.frame(1300, plainVideo(HEVC_P(), { keyframe: false, seq: 3, ts: 5066 }));
    const a = adts(80);

    s.frame(1301, audioFrame(a, 0));

    assert.equal(videos.length, 2);
    assert.equal(videos[0].codec, 'h265');
    assert.equal(videos[0].keyframe, true);
    assert.deepEqual(videos[0].data, key);
    assert.equal(videos[0].width, 1920);
    assert.equal(videos[0].height, 1080);
    assert.equal(videos[0].sourceTimestamp, 5000);
    assert.equal(typeof videos[0].timestamp, 'number');
    assert.equal(videos[1].codec, 'h265');
    assert.equal(videos[1].keyframe, false);
    assert.deepEqual(live.paramSets.vps, [VPS]);

    assert.equal(audios.length, 1);
    assert.deepEqual(audios[0], {
      codec: 'aac-lc',
      data: a,
      sampleRate: 16000,
      channels: 1,
      timestamp: audios[0].timestamp,
    });

    const ends = [];

    live.on('end', (r) => ends.push(r));
    live.stop();
    assert.deepEqual(ends, ['stopped']);
    const [stop] = s.raw(1004);

    assert.equal(stop.buffer.readUInt32LE(0), 0);
    assert.equal(stop.buffer.length, 4);
    assert.equal(stop.opts.expectAnswer, false);
    assert.equal(s.listenerCount('message'), 0);
  });

  test('reassembles an access unit split into 64000-byte frames', async () => {
    const s = new FakeSession();
    const live = await startLive(s);
    const videos = [];

    live.on('video', (v) => videos.push(v));
    const big = au(VPS, SPS, PPS, IDR(100_000));
    const parts = [big.subarray(0, 64000), big.subarray(64000)];

    s.frame(
      1300,
      Buffer.concat([
        videoHeader({ len: 64000, keyframe: true, seq: 7, ts: 10 }),
        parts[0],
      ]),
    );
    assert.equal(videos.length, 0);
    s.frame(
      1300,
      Buffer.concat([
        videoHeader({ len: parts[1].length, keyframe: true, seq: 7, ts: 20 }),
        parts[1],
      ]),
    );
    assert.equal(videos.length, 1);
    assert.deepEqual(videos[0].data, big);
    live.stop();
  });

  test('raw AAC payload (no ADTS) gets an ADTS header', async () => {
    const s = new FakeSession();
    const live = await startLive(s);
    const got = [];

    live.on('audio', (a) => got.push(a));
    s.frame(1301, audioFrame(Buffer.alloc(50, 0x11), 0));
    assert.equal(parseAdtsHeader(got[0].data).frameLength, 57);
    live.stop();
  });

  test('refused start (-128, privacy) rejects with code', async () => {
    const s = new FakeSession({ startCode: -128 });

    await assert.rejects(
      startLive(s),
      (e) => e.code === -128 && /privacy/.test(e.message),
    );
    assert.equal(s.listenerCount('message'), 0);
  });

  test('shared + ref-counted: second consumer joins at next keyframe; stop only after last', async () => {
    const s = new FakeSession();
    const a = await startLive(s);

    s.frame(1300, plainVideo(HEVC_KEY(), { keyframe: true, seq: 1 }));
    const b = await startLive(s);

    assert.equal(s.json(1000).length, 1);
    const gotB = [];

    b.on('video', (v) => gotB.push(v));
    s.frame(1300, plainVideo(HEVC_P(), { seq: 2 }));
    assert.equal(gotB.length, 0);
    s.frame(1300, plainVideo(HEVC_KEY(), { keyframe: true, seq: 3 }));
    assert.equal(gotB.length, 1);
    a.stop();
    assert.equal(s.raw(1004).length, 0);
    b.stop();
    assert.equal(s.raw(1004).length, 1);
  });

  test('session close ends handles without sending stop', async () => {
    const s = new FakeSession();
    const live = await startLive(s);
    const ends = [];

    live.on('end', (r) => ends.push(r));
    s.emit('close');
    assert.deepEqual(ends, ['session-closed']);
    assert.equal(s.raw(1004).length, 0);
  });

  test('keepalive 1139 is sent periodically; no-media timeout ends the stream', async () => {
    const s = new FakeSession();
    const live = await startLive(s, {
      keepAliveMs: 20,
      firstFrameTimeoutMs: 120,
    });
    const ends = [];

    live.on('end', (r) => ends.push(r));
    await tick(700);
    assert.ok(s.raw(1139).length >= 2);
    assert.equal(s.raw(1139)[0].buffer.length, 0);
    assert.deepEqual(ends, ['no-media']);
    assert.equal(s.raw(1004).length, 1);
  });
});

// ---------- talkback ----------
describe('startTalkback', () => {
  test('1700/1001 start, paced 1301 ADTS frames, 1700/1002 stop; joins live', async () => {
    const s = new FakeSession();
    const tb = await startTalkback(s, { channel: 0 });

    assert.equal(s.json(1000).length, 1, 'live auto-started');
    const [start] = s.json(1001);

    assert.match(start.data.transaction, /^\d+$/);

    // 5 frames written in one chunk must take ~4×64 ms to go out.
    const t0 = Date.now();
    const stream = Buffer.concat([
      adts(90),
      adts(91),
      adts(92),
      adts(93),
      adts(94),
    ]);

    assert.equal(tb.write(stream.subarray(0, 150)), true);
    tb.write(stream.subarray(150));
    const finished = new Promise((r) => tb.once('finished', r));

    tb.end();
    await finished;
    const elapsed = Date.now() - t0;
    const sent = s.raw(1301);

    assert.equal(sent.length, 5);
    assert.ok(elapsed >= 4 * 64 - 20, `paced (${elapsed} ms)`);
    assert.equal(sent[0].opts.dataType, 'video');
    assert.equal(sent[0].opts.expectAnswer, false);
    assert.equal(sent[0].buffer.readUInt32LE(0), 97);
    assert.equal(parseAdtsHeader(sent[0].buffer, 16).frameLength, 97);
    assert.equal(s.json(1002).length, 1);
    assert.equal(s.raw(1004).length, 1, 'live released → stop');
  });

  test('prefers session.sendAudioFrame when present', async () => {
    const s = new FakeSession();
    const frames = [];

    s.sendAudioFrame = (ch, f) => frames.push([ch, f]);
    const tb = await startTalkback(s);

    tb.write(adts(40));
    await tick(150);
    assert.equal(frames.length, 1);
    assert.equal(frames[0][0], 0);
    assert.equal(frames[0][1].length, 47);
    tb.stop();
  });

  test('rejects non-16kHz-mono audio with an error event', async () => {
    const s = new FakeSession();
    const tb = await startTalkback(s);
    const errs = [];

    tb.on('error', (e) => errs.push(e));
    const bad = buildAdtsHeader(20, { sampleRate: 48000, channels: 2 });

    tb.write(Buffer.concat([bad, Buffer.alloc(20)]));
    assert.equal(errs.length, 1);
    assert.match(errs[0].message, /48000 Hz, 2 channel/);
    assert.equal(tb.pending, 0);
    tb.stop();
  });

  test('refused talkback start rejects and releases live', async () => {
    const s = new FakeSession();

    s.sendJson = async function (sub, data, opts) {
      this.calls.push({ kind: 'json', sub, data, opts });

      if (sub === 1001) throw Object.assign(new Error('refused'), { code: -1 });

      return { code: 0 };
    };

    await assert.rejects(startTalkback(s), (e) => e.code === -1);
    assert.equal(s.raw(1004).length, 1);
    assert.equal(s.json(1002).length, 1, 'best-effort 1002 after refusal');
  });

  test('-114 refusal: busy hint; a failing 1002 is only debug-logged', async () => {
    const s = new FakeSession();
    const debug = [];
    const log = {
      debug: (m) => debug.push(m),
      info() {},
      warn() {},
      error() {},
    };

    s.sendJson = async function (sub, data, opts) {
      this.calls.push({ kind: 'json', sub, data, opts });

      if (sub === 1001) throw Object.assign(new Error('busy'), { code: -114 });

      if (sub === 1002) throw new Error('stop failed too');

      return { code: 0 };
    };

    await assert.rejects(
      startTalkback(s, { log }),
      (e) => e.code === -114 && /another client is talking/.test(e.message),
    );
    await tick(5);
    assert.equal(s.json(1002).length, 1);
    assert.ok(debug.some((m) => /stop after failed start failed/.test(m)));
  });

  test('describeRefusal hints', () => {
    assert.match(describeRefusal({ code: -128 }, 'x').message, /privacy/);
    assert.match(describeRefusal({ code: -114 }, 'x').message, /camera busy/);
    assert.equal(
      describeRefusal({ code: -1 }, 'x').message,
      'x refused by camera: code -1',
    );
  });

  test('ADTS frames of 10 bytes or less are dropped with a throttled debug log', async () => {
    const s = new FakeSession();
    const debug = [];
    const log = {
      debug: (m) => debug.push(m),
      info() {},
      warn() {},
      error() {},
    };
    const tb = await startTalkback(s, { log });

    // adts(n) is a 7-byte header + n bytes: 10 B and 9 B are dropped, 11 B is kept.
    tb.write(Buffer.concat([adts(3), adts(2), adts(4), adts(40)]));
    assert.equal(tb.pending, 2, 'frames over 10 B are queued');
    assert.equal(tb.tinyDropped, 2);
    assert.equal(
      debug.filter((m) => /tiny frames dropped/.test(m)).length,
      1,
      'throttled',
    );
    tb.stop();
  });

  test('maxDurationMs ends talk-back with an info log', async () => {
    const s = new FakeSession();
    const info = [];
    const log = {
      debug() {},
      info: (m) => info.push(m),
      warn() {},
      error() {},
    };
    const tb = await startTalkback(s, { log, maxDurationMs: 100 });
    const ended = new Promise((r) => tb.once('end', r));

    tb.write(adts(40));
    assert.equal(await ended, 'max-duration');
    assert.ok(info.some((m) => /limit; ending it/.test(m)));
    assert.equal(s.json(1002).length, 1);
    assert.equal(new Talkback(s).maxDurationMs, 60000, 'default 60 s');
  });

  test('unanswered 1001 proceeds after answerTimeoutMs', async () => {
    const s = new FakeSession({ speakAnswer: false });
    const tb = await startTalkback(s, { answerTimeoutMs: 30 });

    assert.ok(tb);
    tb.stop();
  });
});
