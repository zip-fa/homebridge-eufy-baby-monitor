import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
// Offline tests for src/p2p (synthetic fixtures only — no real serials, keys or addresses).
import { test } from 'node:test';

import { P2PSession, P2PCommandError, codec } from '../src/p2p/index.js';

const {
  Req,
  Res,
  DataType,
  frameMessage,
  p2pDidToBuffer,
  decodeP2PCloudIPs,
  buildCommandHeader,
  buildRawCommandPayload,
  buildStringCommandPayload,
  buildIntStringCommandPayload,
  parseDataFrameHeader,
  parseAck,
  level1Key,
  ecbEncrypt,
  ecbDecrypt,
  zeroPad,
  parseResultCode,
  freshestLanIp,
  readNullTerminatedString,
} = codec;

const SN = 'T0000P0000000ABC';
const DID = 'TESTCAM-012345-ABCDE';
const CAM = { address: '10.9.8.7', port: 40000 };
const STATION = {
  station_sn: SN,
  device_sn: SN,
  p2p_did: DID,
  member: { admin_user_id: 'acct-test' },
};
const KEY = level1Key(SN, DID);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── fake dgram socket ──────────────────────────────────────────────────────────────────────────
class FakeSocket extends EventEmitter {
  constructor() {
    super();
    /** @type {{ buf: Buffer, port: number, host: string }[]} */
    this.sent = [];
    this.closed = false;
  }
  /** @param {() => void} cb */
  bind(cb) {
    setImmediate(cb);
  }
  setBroadcast() {}
  setRecvBufferSize() {}
  address() {
    return { address: '0.0.0.0', port: 50000 };
  }
  send(buf, port, host, cb) {
    this.sent.push({ buf: Buffer.from(buf), port, host });
    cb?.(null);
  }
  close(cb) {
    this.closed = true;
    cb?.();
  }
  /** inject an inbound datagram */
  recv(buf, from = CAM) {
    this.emit('message', buf, { address: from.address, port: from.port });
  }
  ofType(t) {
    return this.sent.filter((s) => s.buf.readUInt16BE(0) === t);
  }
  dataPackets() {
    return this.ofType(Req.DATA).map((s) => {
      const b = s.buf.subarray(4);

      return {
        dataType: b[1],
        seq: b.readUInt16BE(2),
        header: parseDataFrameHeader(b.subarray(4)),
        body: b.subarray(20),
      };
    });
  }
}

/** inbound DRW DATA packet carrying one or more XZYH frames */
function drw(seq, frames, dataType = DataType.DATA) {
  const h = Buffer.alloc(4);

  h[0] = 0xd1;
  h[1] = dataType;
  h.writeUInt16BE(seq, 2);

  return frameMessage(Res.DATA, Buffer.concat([h, frames]));
}

/** inbound XZYH frame */
function xzyh(commandId, data, { channel = 0, signCode = 0, type = 0 } = {}) {
  return Buffer.concat([
    buildCommandHeader(0, commandId).subarray(4),
    buildRawCommandPayload(data, channel, signCode, [1, 0], type),
  ]);
}

function ackFor(dataType, ...seqs) {
  const b = Buffer.alloc(4 + 2 * seqs.length);

  b[0] = 0xd1;
  b[1] = dataType;
  b.writeUInt16BE(seqs.length, 2);
  seqs.forEach((s, i) => b.writeUInt16BE(s, 4 + 2 * i));

  return frameMessage(Res.ACK, b);
}

const result36 = (code) => {
  const b = Buffer.alloc(36);

  b.writeInt32LE(code, 0);

  return b;
};

async function connected(timing = {}) {
  /** @type {FakeSocket[]} */
  const sockets = [];
  const s = new P2PSession({
    station: STATION,
    lanIp: CAM.address,
    lanOnly: true,
    socketFactory: () => {
      const f = new FakeSocket();

      sockets.push(f);

      return f;
    },
    timing: { connectTimeoutMs: 2000, commandTimeoutMs: 1000, ...timing },
  });
  const p = s.connect();

  while (!sockets[0]?.ofType(Req.LOCAL_LOOKUP).length) await sleep(1);
  const sock = sockets[0];

  sock.recv(frameMessage(Res.LOCAL_LOOKUP_RESP, Buffer.alloc(24)), {
    address: CAM.address,
    port: CAM.port,
  });
  sock.recv(frameMessage(Res.CAM_ID, p2pDidToBuffer(DID)));
  await p;

  return { s, sock };
}

// ── codec ──────────────────────────────────────────────────────────────────────────────────────

test('frameMessage / p2pDidToBuffer', () => {
  assert.deepEqual(frameMessage(0xf1e0), Buffer.from('f1e00000', 'hex'));
  assert.deepEqual(
    frameMessage(0xf130, Buffer.from([0, 0])),
    Buffer.from('f13000020000', 'hex'),
  );
  const d = p2pDidToBuffer(DID);

  assert.equal(d.length, 20);
  assert.equal(d.subarray(0, 8).toString('latin1'), 'TESTCAM\0');
  assert.equal(d.readUInt32BE(8), 12345);
  assert.equal(d.subarray(12, 20).toString('latin1'), 'ABCDE\0\0\0');
});

test('command header + payload round-trip as an XZYH frame', () => {
  const data = Buffer.from('hello');
  const pkt = Buffer.concat([
    buildCommandHeader(0x1234, 1700),
    buildRawCommandPayload(data, 3, 0, [1, 0], 11),
  ]);

  assert.deepEqual(pkt.subarray(0, 4), Buffer.from('d1001234', 'hex'));
  assert.equal(pkt.subarray(4, 8).toString(), 'XZYH');
  const h = parseDataFrameHeader(pkt.subarray(4));

  assert.deepEqual(h, {
    commandId: 1700,
    bytesToRead: 5,
    version: 1,
    channel: 3,
    signCode: 0,
    type: 11,
  });
  assert.equal(pkt.subarray(20).toString(), 'hello');
  // void payload
  assert.deepEqual(
    codec.buildVoidCommandPayload(255),
    Buffer.from('00000000010000ff0000'.replace('0000ff', '00ff00'), 'hex'),
  );
});

test('level-1 key derivation and ECB round trip', () => {
  assert.equal(KEY.toString('latin1'), `${SN.slice(-7)}-012345-A`);
  assert.equal(KEY.length, 16);
  const msg = Buffer.from('{"commandType":6034,"data":{}}');
  const enc = ecbEncrypt(zeroPad(msg), KEY);

  assert.equal(enc.length, 32);
  assert.equal(readNullTerminatedString(ecbDecrypt(enc, KEY)), msg.toString());
  const p = buildStringCommandPayload(msg.toString(), 0, KEY);

  assert.equal(p.readUInt16LE(0), 32);
  assert.equal(p[7], 1); // signCode
  assert.equal(
    readNullTerminatedString(ecbDecrypt(p.subarray(10), KEY)),
    msg.toString(),
  );
  const ip = buildIntStringCommandPayload(1, 0, 'acct', 0, KEY);
  const plain = ecbDecrypt(ip.subarray(10), KEY);

  assert.equal(plain.readUInt32LE(0), 0);
  assert.equal(plain.readUInt32LE(4), 1);
  assert.equal(readNullTerminatedString(plain.subarray(8)), 'acct');
  assert.equal(plain.length, 144);
});

test('decodeP2PCloudIPs inverts the app_conn encoding', () => {
  const table = Buffer.from(
    '4959433db5bf6da347534f6165e371e9677f02030badb3892b2f35c16b8b959711e5a70deff1050783fb9d3bc5c713171d1f2529d3df',
    'hex',
  );
  const plain = Buffer.from('198.51.100.1,203.0.113.7');
  let enc = '';

  for (let i = 0; i < plain.length; i++) {
    let z = 0x39;

    for (let j = 0; j < i; j++) z ^= plain[j];
    const v = z ^ table[i % table.length] ^ plain[i];

    enc +=
      String.fromCharCode(65 + (v >> 4)) + String.fromCharCode(65 + (v & 15));
  }

  assert.deepEqual(decodeP2PCloudIPs(enc), [
    { host: '198.51.100.1', port: 32100 },
    { host: '203.0.113.7', port: 32100 },
  ]);
});

test('result code parsing and LAN ip resolution', () => {
  assert.equal(parseResultCode(result36(0)), 0);
  assert.equal(parseResultCode(result36(-128)), -128);
  assert.equal(parseResultCode(Buffer.from([0xff, 0xff, 0xff, 0xff])), -1);
  const bad = result36(0);

  bad[10] = 1;
  assert.equal(parseResultCode(bad), undefined);
  assert.equal(parseResultCode(Buffer.alloc(16)), undefined);
  assert.equal(
    freshestLanIp({
      params: [
        { param_type: 1176, param_value: '192.168.1.20', update_time: 5 },
      ],
      ip_addr: '',
    }),
    '192.168.1.20',
  );
  assert.equal(
    freshestLanIp({ local_ip: '8.8.8.8', ip_addr: '10.0.0.3' }),
    '10.0.0.3',
  );
});

// ── session over a fake socket ─────────────────────────────────────────────────────────────────

test('LAN discovery → CHECK_CAM → CAM_ID connects; sends gateway info + ping; close sends END', async () => {
  const { s, sock } = await connected();

  assert.equal(s.connected, true);
  const lookups = sock.ofType(Req.LOCAL_LOOKUP);

  assert.ok(
    lookups.some((l) => l.host === '255.255.255.255' && l.port === 32108),
  );
  assert.ok(lookups.some((l) => l.host === CAM.address && l.port === 32108));
  const checks = sock.ofType(Req.CHECK_CAM);

  assert.equal(checks.length, 7); // port ±3
  assert.deepEqual(checks[0].buf.subarray(4, 24), p2pDidToBuffer(DID));
  const data = sock.dataPackets();

  assert.equal(data[0].header.commandId, 1100);
  assert.equal(data[0].header.channel, 255);
  assert.ok(sock.ofType(Req.PING).length >= 1);
  let closed = false;

  s.on('close', () => (closed = true));
  s.close();
  assert.equal(s.connected, false);
  assert.ok(closed);
  assert.equal(sock.ofType(Req.END).length, 1);
  assert.ok(sock.closed);
});

test('PING is answered with PONG; peer END closes', async () => {
  const { s, sock } = await connected();

  sock.recv(frameMessage(Res.PING));
  assert.equal(sock.ofType(Req.PONG).length, 1);
  const closed = new Promise((r) => s.once('close', r));

  sock.recv(frameMessage(Res.END));
  const err = await closed;

  assert.match(String(err?.message), /END/);
  assert.equal(s.connected, false);
});

test('sendJson encrypts level-1 and resolves on a 36-byte answer; refusal rejects', async () => {
  const { s, sock } = await connected();
  const p = s.sendJson(6034, {});

  await sleep(1);
  const pkt = sock.dataPackets().at(-1);

  assert.equal(pkt.header.commandId, 1700);
  assert.equal(pkt.header.signCode, 1);
  assert.deepEqual(
    JSON.parse(readNullTerminatedString(ecbDecrypt(pkt.body, KEY))),
    { commandType: 6034, data: {} },
  );
  sock.recv(ackFor(0, pkt.seq));
  sock.recv(drw(0, xzyh(1700, result36(0))));
  const r = await p;

  assert.equal(r.code, 0);

  const p2 = s.sendJson(6014, { value: 9 });

  await sleep(1);
  sock.recv(drw(1, xzyh(1700, result36(-1))));
  await assert.rejects(
    p2,
    (e) => e instanceof P2PCommandError && e.code === -1 && e.subCmd === 6014,
  );
  s.close();
});

test('sendPayload carries account id / mValue3; live start uses type byte 11', async () => {
  const { s, sock } = await connected();
  const p = s.sendPayload(6283, { volume: 50 });

  await sleep(1);
  const pkt = sock.dataPackets().at(-1);

  assert.equal(pkt.header.commandId, 1350);
  assert.deepEqual(
    JSON.parse(readNullTerminatedString(ecbDecrypt(pkt.body, KEY))),
    {
      account_id: 'acct-test',
      cmd: 6283,
      mChannel: 0,
      mValue3: 0,
      payload: { volume: 50 },
    },
  );
  sock.recv(drw(0, xzyh(1350, result36(0))));
  assert.equal((await p).code, 0);
  const live = s.sendJson(1000, { cmd: 1000 });

  await sleep(1);
  assert.equal(sock.dataPackets().at(-1).header.type, 11);
  sock.recv(drw(1, xzyh(1700, result36(-128))));
  await assert.rejects(live, (e) => e.code === -128);
  s.close();
});

test('sendParam: int-string body; resolves ackOnly when only the DRW ACK arrives', async () => {
  const { s, sock } = await connected({ paramAckOnlyMs: 30 });
  const p = s.sendParam(1035, 0);

  await sleep(1);
  const pkt = sock.dataPackets().at(-1);

  assert.equal(pkt.header.commandId, 1035);
  const plain = ecbDecrypt(pkt.body, KEY);

  assert.equal(plain.readUInt32LE(4), 0);
  assert.equal(readNullTerminatedString(plain.subarray(8)), 'acct-test');
  sock.recv(ackFor(0, pkt.seq));
  assert.deepEqual(await p, { code: null, ackOnly: true });
  s.close();
});

test('command times out with P2PCommandError ETIMEDOUT', async () => {
  const { s } = await connected({ commandTimeoutMs: 50 });

  await assert.rejects(
    s.sendJson(6034, {}),
    (e) => e instanceof P2PCommandError && e.code === 'ETIMEDOUT',
  );
  s.close();
});

test('same (commandId, subCmd) writes are serialized; different ones run concurrently', async () => {
  const { s, sock } = await connected();
  const before = sock.dataPackets().length;
  const a = s.sendJson(6016, { value: 1 });
  const b = s.sendJson(6016, { value: 0 });
  const c = s.sendJson(6031, { value: 1 });

  await sleep(5);
  assert.equal(sock.dataPackets().length - before, 2); // a and c, b waits
  sock.recv(drw(0, xzyh(1700, result36(0))));
  await a;
  await sleep(5);
  assert.equal(sock.dataPackets().length - before, 3);
  sock.recv(drw(1, xzyh(1700, result36(0))));
  sock.recv(drw(2, xzyh(1700, result36(0))));
  await Promise.all([b, c]);
  s.close();
});

test('un-ACKed DATA is retransmitted byte-identically until ACKed', async () => {
  const { s, sock } = await connected({
    retransmitMs: 20,
    retransmitMaxMs: 20,
  });

  s.sendRaw(1139, Buffer.alloc(0), { expectAnswer: false, channel: 0 }).catch(
    () => {},
  );
  await sleep(1);
  const first = sock.ofType(Req.DATA).at(-1).buf;
  const seq = first.readUInt16BE(6);

  await sleep(90);
  const copies = sock
    .ofType(Req.DATA)
    .filter((d) => d.buf.equals(first)).length;

  assert.ok(copies >= 3, `expected retransmits, got ${copies}`);
  // ACK everything outstanding (incl. the 1100 gateway info)
  sock.recv(ackFor(0, 0, seq));
  const after = sock.ofType(Req.DATA).length;

  await sleep(60);
  assert.equal(sock.ofType(Req.DATA).length, after);
  assert.deepEqual(s.inFlight, {});
  s.close();
});

test('audio frames use the VIDEO data type with their own sequence and bounded resends', async () => {
  const { s, sock } = await connected({
    audioRetransmitMs: 20,
    audioMaxSends: 2,
  });
  const gaps = [];

  s.on('audioGap', (q) => gaps.push(q));
  s.sendAudioFrame(0, Buffer.from('fff1', 'hex'));
  void s.sendRaw(1301, Buffer.from('ab', 'hex'), {
    dataType: 'video',
    expectAnswer: false,
  });
  await sleep(1);
  const v = sock.dataPackets().filter((d) => d.dataType === DataType.VIDEO);

  assert.deepEqual(
    v.map((d) => d.seq),
    [0, 1],
  );
  assert.equal(v[0].header.commandId, 1301);
  assert.equal(v[0].header.signCode, 0);
  assert.equal(v[0].body.readUInt32LE(0), 2);
  sock.recv(ackFor(DataType.VIDEO, 0));
  await sleep(250);
  assert.deepEqual(gaps, [1]);
  assert.equal(
    sock
      .dataPackets()
      .filter((d) => d.dataType === DataType.VIDEO && d.seq === 1).length,
    2,
  );
  s.close();
});

test('inbound DATA is ACKed, reordered, de-duplicated; notify parsed', async () => {
  const { s, sock } = await connected();
  const notes = [];
  const msgs = [];

  s.on('notify', (n) => notes.push(n));
  s.on('message', (m) => msgs.push(m.commandId));
  const note = (cmd, v) =>
    xzyh(
      1351,
      ecbEncrypt(
        zeroPad(Buffer.from(JSON.stringify({ cmd, payload: { value: v } }))),
        KEY,
      ),
      { signCode: 1 },
    );

  sock.recv(drw(0, note(7000, 70)));
  sock.recv(drw(2, note(7000, 72)));
  sock.recv(drw(1, note(7000, 71)));
  sock.recv(drw(1, note(7000, 71))); // duplicate
  assert.deepEqual(
    notes.map((n) => n.payload.value),
    [70, 71, 72],
  );
  assert.equal(notes[0].cmd, 7000);
  const acks = sock.ofType(Req.ACK).map((a) => parseAck(a.buf).seqs[0]);

  assert.deepEqual(acks, [0, 2, 1, 1]);
  // media frames pass through raw
  const raw = Buffer.alloc(32, 7);

  sock.recv(drw(0, xzyh(1300, raw, { signCode: 1 }), DataType.VIDEO));
  const m = await new Promise((r) => {
    s.once('message', r);
    sock.recv(drw(1, xzyh(1301, raw, { signCode: 1 }), DataType.VIDEO));
  });

  assert.equal(m.commandId, 1301);
  assert.deepEqual(m.data, raw);
  assert.equal(m.header.signCode, 1);
  s.close();
});

test('hole is abandoned after the reorder wait', async () => {
  const { s, sock } = await connected({ reorderWaitMs: 20 });
  const got = [];

  s.on('notify', (n) => got.push(n.cmd));
  const n = (cmd) =>
    xzyh(1351, Buffer.from(JSON.stringify({ cmd, payload: {} })));

  sock.recv(drw(0, n(1)));
  sock.recv(drw(2, n(3)));
  assert.deepEqual(got, [1]);
  await sleep(50);
  assert.deepEqual(got, [1, 3]);
  s.close();
});

test('frames spanning datagrams (and split headers) are reassembled; packed frames split', async () => {
  const { s, sock } = await connected();
  const got = [];

  s.on('message', (m) => got.push([m.commandId, m.data.length]));
  const big = xzyh(1300, Buffer.alloc(3000, 1));

  sock.recv(drw(0, big.subarray(0, 1000), 1));
  sock.recv(drw(1, big.subarray(1000, 2000), 1));
  sock.recv(drw(2, big.subarray(2000), 1));
  const a = xzyh(1351, Buffer.from('{"cmd":1,"payload":{}}'));
  const b = xzyh(1351, Buffer.from('{"cmd":2,"payload":{}}'));
  const packed = Buffer.concat([a, b]);

  sock.recv(drw(0, packed.subarray(0, a.length + 5))); // b's header cut after 5 bytes
  sock.recv(drw(1, packed.subarray(a.length + 5)));
  assert.deepEqual(got, [
    [1300, 3000],
    [1351, a.length - 16],
    [1351, b.length - 16],
  ]);
  s.close();
});

test('commands reject ENOTCONN before connect; connect times out', async () => {
  const s = new P2PSession({
    station: STATION,
    lanOnly: true,
    socketFactory: () => new FakeSocket(),
    timing: { connectTimeoutMs: 30 },
  });

  await assert.rejects(s.sendJson(1, {}), (e) => e.code === 'ENOTCONN');
  await assert.rejects(
    s.connect(),
    (e) => e instanceof P2PCommandError && e.code === 'ETIMEDOUT',
  );
});

test('decodeVideoFrame unwraps an RSA-wrapped AES key', async () => {
  const { publicEncrypt, createCipheriv, createPublicKey, constants } =
    await import('node:crypto');
  const s = new P2PSession({
    station: STATION,
    socketFactory: () => new FakeSocket(),
  });
  const modHex = s.rsaModulus();

  assert.equal(modHex.length, 256);
  const aes = Buffer.alloc(16, 9);
  const pub = createPublicKey({
    key: {
      kty: 'RSA',
      n: Buffer.from(modHex, 'hex').toString('base64url'),
      e: 'AQAB',
    },
    format: 'jwk',
  });
  const wrapped = publicEncrypt(
    { key: pub, padding: constants.RSA_PKCS1_PADDING },
    aes,
  );
  const es = Buffer.alloc(200, 5);
  const c = createCipheriv('aes-128-ecb', aes, null);

  c.setAutoPadding(false);
  const enc = Buffer.concat([c.update(es.subarray(0, 128)), c.final()]);
  const head = Buffer.alloc(22);

  head.writeUInt32LE(es.length, 0);
  const frame = Buffer.concat([
    head,
    wrapped,
    Buffer.alloc(1),
    enc,
    es.subarray(128),
  ]);

  assert.deepEqual(s.decodeVideoFrame(frame, 1), es);
  const clear = Buffer.concat([head, es]);

  assert.deepEqual(s.decodeVideoFrame(clear, 0), es);
});
