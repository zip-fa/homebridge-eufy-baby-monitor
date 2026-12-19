import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  EUFY_MEGA_LOCAL_KEY_HEX,
  decryptBody,
  encryptBody,
  encryptLoginPassword,
  finishKeyExchange,
  gtoken,
  prepareKeyExchange,
  signRequest,
  signedHeaders,
  unwrapPublicKey,
  withoutTokenEcho,
  wrapPublicKey,
} from '../src/cloud/crypto.js';
import {
  EufyCloud,
  RELOGIN_HOLD_MAX_MS,
  RELOGIN_HOLD_MIN_MS,
  SessionExpiredError,
  normaliseDevice,
  normaliseParams,
  serviceOf,
  tokenRejected,
} from '../src/cloud/index.js';

import { fakeGateway } from './fake-gateway.js';

const SHARE = '00112233445566778899aabbccddeeff';

test('body encryption round-trips and uses IV prefix', () => {
  const pt = JSON.stringify({ hello: 'world', n: 1 });
  const enc = encryptBody(pt, SHARE);
  const raw = Buffer.from(enc, 'base64');

  assert.equal((raw.length - 16) % 16, 0);
  assert.equal(decryptBody(enc, SHARE).toString('utf8'), pt);
  const iv = Buffer.alloc(16, 7);

  assert.equal(encryptBody(pt, SHARE, iv), encryptBody(pt, SHARE, iv));
  assert.notEqual(encryptBody(pt, SHARE), encryptBody(pt, SHARE));
});

test('request signature = HMAC-SHA256(shareKey utf8, ts+once+body)', () => {
  const expect = createHmac('sha256', Buffer.from(SHARE, 'utf8'))
    .update('1700000000+abc+Ym9keQ==')
    .digest('hex');

  assert.equal(signRequest(SHARE, '1700000000', 'abc', 'Ym9keQ=='), expect);
  const noBody = createHmac('sha256', Buffer.from(SHARE, 'utf8'))
    .update('1+x')
    .digest('hex');

  assert.equal(signRequest(SHARE, '1', 'x'), noBody);
  const h = signedHeaders({ keyIdent: 'kid', shareKey: SHARE }, 'Ym9keQ==', {
    ts: '1700000000',
    once: 'abc',
  });

  assert.deepEqual(h, {
    'x-encryption-info': 'algo_ecdh',
    'x-key-ident': 'kid',
    'x-request-ts': '1700000000',
    'x-request-once': 'abc',
    'x-signature': expect,
  });
});

test('key exchange: client and server derive the same shareKey', () => {
  const prep = prepareKeyExchange();
  // Header signature verifies under the localKey hex string.
  const sig = createHmac('sha256', Buffer.from(EUFY_MEGA_LOCAL_KEY_HEX, 'utf8'))
    .update(
      `${prep.headers['x-request-ts']}+${prep.headers['x-request-once']}+${prep.encryptedClientPublicKey}`,
    )
    .digest('hex');

  assert.equal(prep.headers['x-signature'], sig);
  // Server side.
  const clientPubHex = unwrapPublicKey(
    prep.encryptedClientPublicKey,
    Buffer.from(EUFY_MEGA_LOCAL_KEY_HEX, 'hex'),
  );

  assert.match(clientPubHex, /^04[0-9a-f]{128}$/);
  const server = createECDH('prime256v1');

  server.generateKeys();
  const serverShare = server
    .computeSecret(Buffer.from(clientPubHex, 'hex'))
    .toString('hex')
    .slice(0, 32);
  const entry = finishKeyExchange(
    prep,
    wrapPublicKey(server.getPublicKey('hex', 'uncompressed')),
  );

  assert.equal(entry.shareKey, serverShare);
  assert.equal(entry.keyIdent, prep.keyIdent);
});

test('login password is decryptable by the holder of the server private key', () => {
  const server = createECDH('prime256v1');

  server.generateKeys();
  const { clientPublicKeyHex, encryptedPassword } = encryptLoginPassword(
    's3cret!',
    server.getPublicKey('hex', 'uncompressed'),
  );
  const shared = server.computeSecret(Buffer.from(clientPublicKeyHex, 'hex'));
  const d = createDecipheriv('aes-256-cbc', shared, shared.subarray(0, 16));
  const pt = Buffer.concat([
    d.update(Buffer.from(encryptedPassword, 'base64')),
    d.final(),
  ]).toString('utf8');

  assert.equal(pt, 's3cret!');
});

test('helpers: gtoken, token echo, service mapping, token rejection', () => {
  assert.equal(gtoken('abc'), '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(
    withoutTokenEcho('token not exist, token = abcdef1234567890'),
    'token not exist, token = <redacted>',
  );
  assert.equal(serviceOf('/app/house/get_devs_list'), 'house');
  assert.equal(serviceOf('/app/sendmsg/verify_code'), 'push');
  assert.equal(serviceOf('/passport/login'), 'passport');
  assert.equal(serviceOf('/app/devicerelation/get_dsk_keys'), 'devicerelation');
  assert.ok(tokenRejected(26084, ''));
  assert.ok(tokenRejected(401, 'token error'));
  assert.ok(!tokenRejected(401, 'gtoken not equal userid error'));
});

test('param normalisation', () => {
  const p = normaliseParams([
    { param_type: 1035, param_value: '1', update_time: 1 },
    { param_type: 6284, param_value: { list: [{ index: 1, name: 'x' }] } },
    { param_type: 1101, param_value: 95 },
    { param_type: 7, param_value: null },
    null,
  ]);

  assert.deepEqual(p, {
    1035: '1',
    6284: '{"list":[{"index":1,"name":"x"}]}',
    1101: '95',
  });
  assert.deepEqual(normaliseParams(undefined), {});
  const d = normaliseDevice({
    device_sn: 'T8354TESTSERIAL0',
    parent_sn: 'T8354TESTSERIAL0',
    device_name: 'Nursery',
    device_model: 'T8354',
    device_type: 86,
    main_sw_version: '1.2.3',
    params: [{ param_type: 1035, param_value: '0' }],
  });

  assert.equal(d.sn, 'T8354TESTSERIAL0');
  assert.equal(d.stationSn, 'T8354TESTSERIAL0');
  assert.equal(d.name, 'Nursery');
  assert.equal(d.deviceType, 86);
  assert.equal(d.firmware, '1.2.3');
  assert.deepEqual(d.params, { 1035: '0' });
});

test('end-to-end against a fake gateway: login, persist, list, station, re-login on kick', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloudtest-'));

  try {
    const gw = fakeGateway();
    const storePath = join(dir, 'store.json');
    const c = new EufyCloud({
      email: 'a@b.c',
      password: 'pw',
      country: 'DE',
      storePath,
      fetch: gw.fetch,
    });

    assert.deepEqual(await c.login(), { status: 'ok' });
    assert.equal(c.region, 'eu-pr');
    assert.equal(c.authToken, 'tok1');
    assert.equal(c.userId, 'u1');
    const stored = JSON.parse(readFileSync(storePath, 'utf8'));

    assert.equal(stored.session.authToken, 'tok1');
    assert.ok(!JSON.stringify(stored).includes('a@b.c'));

    const devs = await c.listDevices();

    assert.equal(devs.length, 1);
    assert.deepEqual(devs[0].params, { 1035: '1' });
    const st = await c.getStation('T8354TESTSERIAL0');

    assert.equal(st.p2p_did, 'TEST-000000-ABCDEF');
    assert.equal(st.dsk_key, 'DSKKEY');

    // Restart: restored session makes no login call.
    gw.calls.length = 0;
    const c2 = new EufyCloud({
      email: 'a@b.c',
      password: 'pw',
      country: 'DE',
      storePath,
      fetch: gw.fetch,
    });

    assert.deepEqual(await c2.login(), { status: 'ok' });
    assert.equal(gw.calls.length, 0);
    await c2.listDevices();
    assert.ok(!gw.calls.includes('/passport/login'));

    // Token kicked → transparent re-login and retry.
    gw.state.tokenValid = false;
    gw.calls.length = 0;
    const again = await c2.listDevices();

    assert.equal(again.length, 1);
    assert.ok(gw.calls.includes('/passport/login'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('captcha then 2FA flow', async () => {
  const gw = fakeGateway({ captcha: true, twoFactor: true });
  const c = new EufyCloud({
    email: 'a@b.c',
    password: 'pw',
    country: 'US',
    fetch: gw.fetch,
  });
  const r1 = await c.login();

  assert.equal(r1.status, 'captcha');
  assert.equal(r1.captchaId, 'cap1');
  assert.match(r1.image, /^data:image/);
  const r2 = await c.solveCaptcha(r1.captchaId, 'ABCD');

  assert.equal(r2.status, '2fa');
  assert.ok(gw.calls.includes('/app/sendmsg/verify_code'));
  assert.equal(c.loggedIn, false);
  await assert.rejects(c.request('/app/house/get_house_list', {}));
  const r3 = await c.submitVerifyCode('123456');

  assert.deepEqual(r3, { status: 'ok' });
  assert.equal(c.authToken, 'tok1');
  assert.equal((await c.listDevices()).length, 1);
});

test('automatic re-login hold-off: 60 s doubling to 30 min, reset after 10 healthy minutes', async () => {
  let now = 1_700_000_000_000;
  const warns = [];
  const gw = fakeGateway();
  const c = new EufyCloud({
    email: 'a@b.c',
    password: 'pw',
    country: 'DE',
    fetch: gw.fetch,
    now: () => now,
    log: { debug() {}, info() {}, warn: (m) => warns.push(m), error() {} },
  });
  const logins = () => gw.calls.filter((p) => p === '/passport/login').length;
  const kickedCall = () => {
    gw.state.tokenValid = false;

    return c.request('/app/house/get_house_list', {});
  };

  await c.login();
  assert.equal(logins(), 1);

  // First rejection: re-login right away, then a 60 s hold.
  await kickedCall();
  assert.equal(logins(), 2);
  assert.equal(c.reloginHoldMs, RELOGIN_HOLD_MIN_MS);

  // Kicked again 10 s later (another client on the same account): held off, warned once.
  now += 10_000;
  await assert.rejects(
    kickedCall(),
    (e) =>
      e instanceof SessionExpiredError &&
      e.message.includes('held off for another 50 s'),
  );
  now += 20_000;
  await assert.rejects(kickedCall(), SessionExpiredError);
  assert.equal(logins(), 2, 'no login while held off');
  assert.equal(warns.length, 1);
  assert.match(warns[0], /another app or Homebridge/i);
  assert.match(warns[0], /openudid/);

  // Hold expired: re-login again; the hold doubles because the session was not healthy.
  now += 31_000;
  await kickedCall();
  assert.equal(logins(), 3);
  assert.equal(c.reloginHoldMs, 2 * RELOGIN_HOLD_MIN_MS);
  now += 60_000;
  await assert.rejects(kickedCall(), /held off for another 60 s/);
  now += 60_000;
  await kickedCall();
  assert.equal(c.reloginHoldMs, 4 * RELOGIN_HOLD_MIN_MS);

  // Capped at 30 min.
  c.reloginHoldMs = 20 * 60_000;
  c.lastReloginAt = now - c.reloginHoldMs;
  c.lastAuthTroubleAt = now - 1000;
  await kickedCall();
  assert.equal(c.reloginHoldMs, RELOGIN_HOLD_MAX_MS);

  // 30 min later with no trouble since: back to 60 s, and the warning re-arms.
  now += RELOGIN_HOLD_MAX_MS;
  await kickedCall();
  assert.equal(c.reloginHoldMs, RELOGIN_HOLD_MIN_MS);
  assert.equal(c.contentionWarned, false);
});

/** Cloud client with a stubbed device list and get_dsk_keys; `answers` are returned in order. */
function dskCloud(station, answers) {
  const nowMs = 1_700_000_000_000;
  const c = new EufyCloud({
    email: 'a@b.c',
    password: 'pw',
    now: () => nowMs,
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  const bodies = [];

  c.listRawDevices = async () => [{ ...station }];
  c.request = async (path, body) => {
    assert.equal(path, '/app/devicerelation/get_dsk_keys');
    bodies.push(body);

    return { device_dsks: [answers[bodies.length - 1]] };
  };

  return { c, bodies, nowS: nowMs / 1000 };
}

test('getStation keeps a DSK key that is far from expiry, or whose expiry is unknown', async () => {
  const sn = 'TESTSN0001';

  for (const exp of [1_700_000_000 + 3600, 0, undefined]) {
    const { c, bodies } = dskCloud(
      { device_sn: sn, dsk_key: 'OLD', dsk_expiration: exp },
      [],
    );
    const st = await c.getStation(sn);

    assert.equal(st.dsk_key, 'OLD');
    assert.equal(bodies.length, 0);
  }
});

test('getStation refreshes a DSK key that expires within 5 min or already expired', async () => {
  const sn = 'TESTSN0001';

  for (const delta of [299, 0, -3600]) {
    const fresh = { device_sn: sn, dsk_key: 'NEW', expiration: 1_700_086_400 };
    const { c, bodies, nowS } = dskCloud(
      { device_sn: sn, dsk_key: 'OLD', dsk_expiration: 1_700_000_000 + delta },
      [fresh],
    );
    const st = await c.getStation(sn);

    assert.ok(nowS === 1_700_000_000);
    assert.equal(st.dsk_key, 'NEW');
    assert.equal(st.dsk_expiration, 1_700_086_400);
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].device_dsks[0].invalid_dsk, '');
    assert.deepEqual(bodies[0].invalid_dsks, { [sn]: '' });
  }
});

test('an expiring key from get_dsk_keys is rotated by asking again with it as invalid_dsk', async () => {
  const sn = 'TESTSN0001';
  const { c, bodies } = dskCloud({ device_sn: sn, category: 'eufy_mega' }, [
    { device_sn: sn, dsk_key: 'STALE', expiration: 1_700_000_060 },
    { device_sn: sn, dsk_key: 'ROTATED', expiration: 1_700_086_400 },
  ]);
  const st = await c.getStation(sn);

  assert.equal(st.dsk_key, 'ROTATED');
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1].device_dsks, [
    { invalid_dsk: 'STALE', device_sn: sn, category: 'eufy_mega' },
  ]);
  assert.deepEqual(bodies[1].invalid_dsks, { [sn]: 'STALE' });
});

test('getDskKeys takes an optional per-station invalid key', async () => {
  const { c, bodies } = dskCloud({}, [
    { device_sn: 'TESTSN0001', dsk_key: 'A', expiration: 1 },
  ]);

  await c.getDskKeys([
    { sn: 'TESTSN0001', invalidDsk: 'X' },
    { sn: 'TESTSN0002' },
  ]);
  assert.deepEqual(
    bodies[0].device_dsks.map((d) => d.invalid_dsk),
    ['X', ''],
  );
  assert.deepEqual(bodies[0].invalid_dsks, { TESTSN0001: 'X', TESTSN0002: '' });
});
