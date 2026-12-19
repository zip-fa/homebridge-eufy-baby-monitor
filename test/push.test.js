import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  EufyPush,
  decodeEufyPush,
  envelopeFromAppData,
  eventName,
  maskSecret,
  pushRegistrationCalls,
} from '../src/push/index.js';
import { McsClient } from '../src/push/mcs.js';
import {
  types,
  encode,
  decode,
  MCS_TAG,
  McsFrameParser,
  frameMcs,
  encodeLoginRequest,
  decodeLoginResponse,
  encodeHeartbeat,
  decodeHeartbeat,
  decodeDataMessageStanza,
  encodeCheckinRequest,
  decodeCheckinResponse,
} from '../src/push/proto.js';

const b64 = (obj) => Buffer.from(JSON.stringify(obj) + '\0').toString('base64');

/** @param {Record<string, unknown>} m */
const encodeStanza = (m) => encode(types.DataMessageStanza, m);
const loginOk = () => encode(types.LoginResponse, { id: 'x', streamId: 1 });

test('checkin request encodes expected fields; response decodes fixed64 ids', () => {
  const req = decode(types.AndroidCheckinRequest, encodeCheckinRequest());

  assert.equal(req.androidId, '0');
  assert.equal(req.version, 3);
  assert.equal(req.fragment, 0);
  assert.equal(req.locale, 'en');
  assert.equal(req.securityToken, undefined);
  assert.equal(req.checkin.build.clientId, 'android-google');
  assert.equal(req.checkin.lastCheckinMsec, '0');

  const androidId = 4_611_686_018_427_387_905n; // > 2^53
  const securityToken = 18_000_000_000_000_000_001n; // > 2^63 (unsigned fixed64)
  const res = decodeCheckinResponse(
    encode(types.AndroidCheckinResponse, {
      statsOk: true,
      androidId: androidId.toString(),
      securityToken: securityToken.toString(),
    }),
  );

  assert.deepEqual(res, {
    statsOk: true,
    androidId: androidId.toString(),
    securityToken: securityToken.toString(),
  });
  const again = decode(
    types.AndroidCheckinRequest,
    encodeCheckinRequest({ androidId, securityToken }),
  );

  assert.equal(again.securityToken, securityToken.toString());
});

test('checkin request bytes are stable (golden prefix)', () => {
  const buf = encodeCheckinRequest();

  // field 2 (android_id) varint 0, then field 4 (checkin) length-delimited
  assert.deepEqual([...buf.subarray(0, 3)], [0x10, 0x00, 0x22]);
  assert.equal(buf.length, 128);
});

test('LoginRequest carries creds, hex device id, persistent ids', () => {
  const r = decode(
    types.LoginRequest,
    encodeLoginRequest({
      androidId: '5000000000000000001',
      securityToken: '123',
      persistentIds: ['p1', 'p2'],
    }),
  );

  assert.equal(r.id, 'chrome-63.0.3234.0');
  assert.equal(r.domain, 'mcs.android.com');
  assert.equal(r.user, '5000000000000000001');
  assert.equal(r.resource, '5000000000000000001');
  assert.equal(r.authToken, '123');
  assert.equal(r.deviceId, 'android-' + 5000000000000000001n.toString(16));
  assert.deepEqual(r.setting, [{ name: 'new_vc', value: '1' }]);
  assert.deepEqual(r.receivedPersistentId, ['p1', 'p2']);
  assert.equal(r.adaptiveHeartbeat, false);
  assert.equal(r.useRmq2, true);
  assert.equal(r.authService, 2);
  assert.equal(r.networkType, 1);
});

test('LoginResponse with and without error', () => {
  assert.equal(decodeLoginResponse(loginOk()).error, undefined);
  const bad = decodeLoginResponse(
    encode(types.LoginResponse, {
      id: 'x',
      error: { code: 401, message: 'wrong_secret' },
    }),
  );

  assert.deepEqual(
    { code: bad.error?.code, message: bad.error?.message },
    { code: 401, message: 'wrong_secret' },
  );
});

test('heartbeat + DataMessageStanza round trips', () => {
  assert.deepEqual(
    decodeHeartbeat(encodeHeartbeat({ lastStreamIdReceived: 7 })),
    { streamId: undefined, lastStreamIdReceived: 7 },
  );
  assert.equal(encodeHeartbeat().length, 0);
  const m = decodeDataMessageStanza(
    encodeStanza({
      id: 'i',
      from: '348804314802',
      category: 'com.oceanwing.battery.cam',
      appData: [{ key: 'a', value: 'b' }],
      persistentId: '0:1',
      ttl: 60,
      sent: '1700000000000',
      rawData: Buffer.from([1, 2]),
    }),
  );

  assert.equal(m.from, '348804314802');
  assert.deepEqual(m.appData, [{ key: 'a', value: 'b' }]);
  assert.equal(m.persistentId, '0:1');
  assert.equal(m.ttl, 60);
  assert.equal(m.sent, '1700000000000');
  assert.deepEqual(m.rawData, Buffer.from([1, 2]));
});

test('MCS frame parser: version byte, split chunks, multiple frames, zero-length', () => {
  const frames = [];
  const p = new McsFrameParser((tag, body) =>
    frames.push([tag, body.toString('hex')]),
  );
  const login = loginOk();
  const big = Buffer.alloc(300, 0xab); // 2-byte size varint
  const stream = Buffer.concat([
    frameMcs(MCS_TAG.LoginResponse, login, true),
    frameMcs(MCS_TAG.HeartbeatPing, Buffer.alloc(0)),
    frameMcs(MCS_TAG.DataMessageStanza, big),
  ]);

  assert.equal(stream[0], 41);
  for (let i = 0; i < stream.length; i++) p.push(stream.subarray(i, i + 1)); // byte by byte
  assert.deepEqual(
    frames.map((f) => f[0]),
    [3, 0, 8],
  );
  assert.equal(frames[0][1], login.toString('hex'));
  assert.equal(frames[1][1], '');
  assert.equal(frames[2][1], big.toString('hex'));
  const bad = new McsFrameParser(() => {});

  assert.throws(() => bad.push(Buffer.from([5, 0, 0])), /version/);
  const huge = new McsFrameParser(() => {});

  assert.throws(
    () => huge.push(Buffer.from([41, 8, 0xff, 0xff, 0xff, 0xff, 0x0f])),
    /too large/,
  );
  const bogus = new McsFrameParser(() => {});

  assert.throws(
    () => bogus.push(Buffer.from([41, 8, 0xff, 0xff, 0xff, 0xff, 0xff])),
    /bad frame size/,
  );
});

test('envelope + decode: E21 crying push with nested payload', () => {
  const env = envelopeFromAppData([
    { key: 'device_sn', value: 'T8354P0000000001' },
    { key: 'title', value: 'Nursery' },
    {
      key: 'payload',
      value: b64({
        device_sn: 'T8354P0000000001',
        payload: JSON.stringify({ event_type: 3104, event_time: 1766150000 }),
      }),
    },
  ]);
  const ev = decodeEufyPush(env, { persistentId: '0:x' });

  assert.equal(ev.sn, 'T8354P0000000001');
  assert.equal(ev.type, 3104);
  assert.equal(ev.name, 'crying');
  assert.equal(ev.time, 1766150000 * 1000);
  assert.equal(ev.raw.persistentId, '0:x');
  assert.equal(ev.raw.payload.title, 'Nursery');
});

test('decode: CusPush short keys, string types, station fallback, names', () => {
  const ev = decodeEufyPush({
    payload: { a: '3101', s: 'T8354P0000000002', create_time: 1766150000123 },
  });

  assert.deepEqual(
    [ev.sn, ev.type, ev.name, ev.time],
    ['T8354P0000000002', 3101, 'motion', 1766150000123],
  );
  const t = decodeEufyPush({ station_sn: 'S1', payload: { type: 3298 } });

  assert.deepEqual([t.sn, t.name], ['S1', 'tempHigh']);
  assert.equal(
    decodeEufyPush({ payload: { type: 5 } }),
    null,
    'non-camera `type` is not an event',
  );
  assert.equal(decodeEufyPush({ title: 'hello' }), null);
  assert.equal(eventName(3105), 'sound');
  assert.equal(eventName(3299), 'tempLow');
  assert.equal(eventName(3107), 'babyLeft');
  assert.equal(eventName(3108), 'babyEntered');
  assert.equal(eventName(3601), 'careArea');
  assert.equal(eventName(3602), 'careAreaEntered');
  assert.equal(eventName(3603), 'babyActivity');
  assert.equal(eventName(3100), 'backgroundActivity');
  assert.equal(eventName(3111), 'person');
  assert.equal(eventName(4242), 'event4242');
  // plain-JSON payload entry (not base64) is tolerated
  assert.equal(
    envelopeFromAppData([{ key: 'payload', value: '{"event_type":3105}' }])
      .payload.event_type,
    3105,
  );
});

test('pushRegistrationCalls mirrors the reference', () => {
  const calls = pushRegistrationCalls('tok');

  assert.deepEqual(
    calls.map((c) => c.endpoint),
    [
      '/app/push/register_push_token',
      '/v1/apppush/register_push_token',
      '/v1/app/review/app_push_check',
    ],
  );
  assert.deepEqual(calls[0].body, {
    is_notification_enable: true,
    token: 'tok',
    voip_token: '',
  });
});

/** Fake TLS socket that records writes and lets the test inject server frames. */
function fakeSocketFactory() {
  const sockets = [];
  const connectFn = () => {
    const s = new EventEmitter();

    s.writes = [];
    s.destroyed = false;
    s.write = (b) => s.writes.push(Buffer.from(b));
    s.destroy = () => {
      if (s.destroyed) return;
      s.destroyed = true;
      queueMicrotask(() => s.emit('close'));
    };

    s.setKeepAlive = () => {};

    s.setTimeout = () => {};

    sockets.push(s);
    queueMicrotask(() => s.emit('secureConnect'));

    return s;
  };

  return { sockets, connectFn };
}

test('McsClient: login, data stanza, dedupe, persistent-id ack on next login, heartbeat ack', async () => {
  const { sockets, connectFn } = fakeSocketFactory();
  const c = new McsClient(
    { androidId: '1', securityToken: '2' },
    { connectFn, persistentIds: ['old'] },
  );
  const got = [];

  c.on('data', (m) => got.push(m.persistentId));
  const connected = new Promise((r) => c.once('connect', r));

  c.connect();
  await new Promise((r) => setImmediate(r));
  const s = sockets[0];

  // login request framed with version 41, tag 2, includes 'old'
  assert.equal(s.writes[0][0], 41);
  assert.equal(s.writes[0][1], MCS_TAG.LoginRequest);
  const p = new McsFrameParser(() => {});
  let loginBody;

  p.onFrame = (tag, body) => (loginBody = body);
  p.push(s.writes[0]);
  assert.deepEqual(decode(types.LoginRequest, loginBody).receivedPersistentId, [
    'old',
  ]);

  s.emit('data', frameMcs(MCS_TAG.LoginResponse, loginOk(), true));
  await connected;
  assert.deepEqual(
    c.getPersistentIds(),
    [],
    'reported ids acknowledged by login',
  );

  const stanza = encodeStanza({
    from: 'f',
    category: 'c',
    persistentId: 'p1',
    appData: [],
  });

  s.emit('data', frameMcs(MCS_TAG.DataMessageStanza, stanza));
  s.emit('data', frameMcs(MCS_TAG.DataMessageStanza, stanza)); // re-delivery dropped
  assert.deepEqual(got, ['p1']);
  assert.deepEqual(c.getPersistentIds(), ['p1']);

  s.emit(
    'data',
    frameMcs(
      MCS_TAG.HeartbeatPing,
      encodeHeartbeat({ lastStreamIdReceived: 3 }),
    ),
  );
  const last = s.writes.at(-1);

  assert.equal(last[0], MCS_TAG.HeartbeatAck);
  c.close();
});

test('EufyPush: reuses stored creds, registers token via cloud.request, emits decoded events, persists ids', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-test-'));
  const storePath = path.join(dir, 'store.json');

  fs.writeFileSync(
    storePath,
    JSON.stringify({
      cloud: { keep: 1 },
      push: {
        creds: {
          fid: 'f',
          androidId: '11',
          securityToken: '22',
          fcmToken: 'tok123',
          createdAt: 1,
        },
        persistentIds: [],
      },
    }),
  );
  const requests = [];
  const cloud = {
    request: async (endpoint, body, opts) =>
      requests.push({ endpoint, body, opts }),
  };
  const { sockets, connectFn } = fakeSocketFactory();
  const push = new EufyPush({ cloud, storePath, mcsOptions: { connectFn } });
  const events = [];

  push.on('event', (e) => events.push(e));
  const started = push.start();

  await new Promise((r) => setTimeout(r, 10));
  const s = sockets[0];

  s.emit('data', frameMcs(MCS_TAG.LoginResponse, loginOk(), true));
  await started;
  assert.equal(requests.length, 3);
  assert.equal(requests[0].body.token, 'tok123');
  assert.equal(requests[0].opts.service, 'push');

  const stanza = encodeStanza({
    from: '348804314802',
    category: 'com.oceanwing.battery.cam',
    persistentId: '0:abc',
    appData: [
      {
        key: 'payload',
        value: b64({
          device_sn: 'T8354P0000000003',
          event_type: 3105,
          event_time: 1766150001,
        }),
      },
    ],
  });

  s.emit('data', frameMcs(MCS_TAG.DataMessageStanza, stanza));
  assert.equal(events.length, 1);
  assert.deepEqual(
    [events[0].sn, events[0].type, events[0].name],
    ['T8354P0000000003', 3105, 'sound'],
  );
  push.stop();
  const saved = JSON.parse(fs.readFileSync(storePath, 'utf8'));

  assert.deepEqual(saved.cloud, { keep: 1 }, 'other keys preserved');
  assert.deepEqual(saved.push.persistentIds, ['0:abc']);
  assert.equal(saved.push.creds.fcmToken, 'tok123');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('EufyPush: eventLog gets raw + decoded/unknown pushes; logs mask serials and tokens', () => {
  const writes = [];
  const lines = [];
  const rec = (level) => (msg) => lines.push([level, String(msg)]);
  const push = new EufyPush({
    cloud: null,
    eventLog: { write: (source, data) => writes.push({ source, data }) },
    log: {
      debug: rec('debug'),
      info: rec('info'),
      warn: rec('warn'),
      error: rec('error'),
    },
  });
  const events = [];

  push.on('event', (e) => events.push(e));
  push.onStanza(
    decodeDataMessageStanza(
      encodeStanza({
        from: '348804314802',
        persistentId: '0:1',
        appData: [
          {
            key: 'payload',
            value: b64({ device_sn: 'T8354P0000001234', event_type: 3104 }),
          },
        ],
      }),
    ),
  );
  push.onStanza(
    decodeDataMessageStanza(
      encodeStanza({ from: 'x', appData: [{ key: 'title', value: 'hi' }] }),
    ),
  );

  assert.equal(events.length, 1);
  assert.deepEqual(
    writes.map((w) => w.source),
    ['push.raw', 'push.event', 'push.raw', 'push.unknown'],
  );
  assert.equal(writes[0].data.from, '348804314802');
  assert.equal(writes[1].data.name, 'crying');
  const info = lines.filter(([l]) => l === 'info').map(([, m]) => m);

  assert.equal(info.length, 1);
  assert.match(info[0], /crying/);
  assert.doesNotMatch(info[0], /T8354P0000001234/);
  assert.ok(
    lines.some(([l, m]) => l === 'debug' && m.includes('non-event push')),
  );
  assert.equal(maskSecret('abcdefghijklmnopqrstuvwxyz'), 'abcdef…');
  assert.equal(maskSecret(undefined), '***');
});
