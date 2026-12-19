import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { E21Device } from '../src/e21/index.js';
import { UiError, UiHandlers } from '../src/homebridge-ui/handlers.js';
import {
  NOT_RUNNING,
  OFFLINE,
  readCameraSettings,
  requestCameraSetting,
} from '../src/homebridge-ui/settings-handlers.js';
import {
  EXPIRED_ERROR,
  OFFLINE_ERROR,
  SettingsBridge,
} from '../src/homekit/settings-bridge.js';
import { STALE_MS, readJsonFile, writeJsonFile } from '../src/util/bridge.js';
import { storePaths } from '../src/util/paths.js';

const SN = 'T8354ABCDEF01234'; // fake test serial
const dirs = [];

after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function storage() {
  const dir = mkdtempSync(join(tmpdir(), 'eufy-bridge-'));

  dirs.push(dir);

  return { dir, paths: storePaths(dir) };
}

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

/** A device double: records setSetting calls, answers with `code` or throws `fail`. */
class FakeDevice extends EventEmitter {
  constructor({ online = true, keepConnected = true } = {}) {
    super();
    this.sn = SN;
    this.keepConnected = keepConnected;
    this.state = { online };
    this.values = { motionDetection: false };
    this.calls = [];
    this.fail = null;
  }
  getSettings() {
    return Object.entries(this.values).map(([key, value]) => ({ key, value }));
  }
  async setSetting(key, value) {
    this.calls.push([key, value]);

    if (this.fail) throw this.fail;
    this.values[key] = value;
    this.emit('setting', key, value);

    return { key, value, code: 0 };
  }
}

function bridgeFor(device, paths, extra = {}) {
  const events = [];
  const eventLog = { write: (source, data) => events.push([source, data]) };
  const bridge = new SettingsBridge({
    device,
    paths,
    log: quiet,
    eventLog,
    watchMs: 60_000,
    ...extra,
  }).start();

  return { bridge, events };
}

test('round trip: page request → platform applies → page reads the result', async () => {
  const { paths } = storage();
  const device = new FakeDevice();

  assert.throws(
    () =>
      requestCameraSetting(paths, SN, { key: 'motionDetection', value: true }),
    (e) => e instanceof UiError && e.message === NOT_RUNNING,
  );
  const { bridge, events } = bridgeFor(device, paths);
  const before = readCameraSettings(paths, SN);

  assert.equal(before.running, true);
  assert.equal(before.online, true);
  assert.deepEqual(before.settings, [{ key: 'motionDetection', value: false }]);
  assert.equal(statSync(paths.settings(SN)).mode & 0o777, 0o600);

  const { id } = requestCameraSetting(paths, SN, {
    key: 'motionDetection',
    value: true,
  });

  await bridge.poll();
  const after1 = readCameraSettings(paths, SN);

  assert.deepEqual(device.calls, [['motionDetection', true]]);
  assert.equal(after1.results[id].ok, true);
  assert.equal(after1.results[id].code, 0);
  assert.deepEqual(after1.settings, [{ key: 'motionDetection', value: true }]);
  assert.deepEqual(events, [
    [
      'settings.set',
      {
        key: 'motionDetection',
        value: true,
        ok: true,
        code: 0,
        error: undefined,
      },
    ],
  ]);

  // the same request is never applied twice, also not by a restarted bridge
  await bridge.poll();
  bridge.stop();
  assert.equal(readCameraSettings(paths, SN).running, false);
  const again = bridgeFor(device, paths).bridge;

  await again.poll();
  assert.equal(device.calls.length, 1);
  again.stop();
});

test('camera errors come back per request with their code', async () => {
  const { paths } = storage();
  const device = new FakeDevice();
  const { bridge, events } = bridgeFor(device, paths);

  device.fail = Object.assign(new Error('camera answered -103'), {
    code: -103,
  });
  const { id } = requestCameraSetting(paths, SN, { key: 'tempUnit', value: 1 });

  await bridge.poll();
  const r = readCameraSettings(paths, SN).results[id];

  assert.equal(r.ok, false);
  assert.equal(r.code, -103);
  assert.match(r.error, /-103/);
  assert.equal(events[0][1].ok, false);
  bridge.stop();
});

test('offline camera: the page rejects, and so does the platform (nothing queued)', async () => {
  const { paths } = storage();
  const device = new FakeDevice({ online: false });
  const { bridge } = bridgeFor(device, paths);

  assert.throws(
    () => requestCameraSetting(paths, SN, { key: 'tracking', value: true }),
    (e) => e instanceof UiError && e.message === OFFLINE,
  );
  // went offline after the page checked
  device.state.online = true;
  bridge.write();
  const { id } = requestCameraSetting(paths, SN, {
    key: 'tracking',
    value: true,
  });

  device.state.online = false;
  await bridge.poll();
  assert.deepEqual(device.calls, []);
  assert.equal(readCameraSettings(paths, SN).results[id].error, OFFLINE_ERROR);
  bridge.stop();
});

test('a camera connected on demand is not treated as offline', async () => {
  const { paths } = storage();
  const device = new FakeDevice({ online: false, keepConnected: false });
  const { bridge } = bridgeFor(device, paths);
  const { id } = requestCameraSetting(paths, SN, { key: 'flip', value: true });

  await bridge.poll();
  assert.equal(readCameraSettings(paths, SN).results[id].ok, true);
  bridge.stop();
});

test('old requests are answered as expired, not applied', async () => {
  const { paths } = storage();
  const device = new FakeDevice();

  writeJsonFile(paths.settingsReq(SN), {
    requests: [
      { id: 'old', key: 'flip', value: true, at: Date.now() - 120_000 },
    ],
  });
  const { bridge } = bridgeFor(device, paths);

  await bridge.poll();
  assert.deepEqual(device.calls, []);
  assert.equal(readCameraSettings(paths, SN).results.old.error, EXPIRED_ERROR);
  bridge.stop();
});

test('a stale result file means Homebridge is not running', () => {
  const { paths } = storage();

  writeJsonFile(paths.settings(SN), {
    at: Date.now() - STALE_MS - 1,
    running: true,
    online: true,
    settings: [],
    results: {},
  });
  assert.equal(readCameraSettings(paths, SN).running, false);
  assert.throws(
    () => requestCameraSetting(paths, SN, { key: 'flip', value: true }),
    /not running/,
  );
});

test('the request file keeps only fresh requests, bounded', () => {
  const { paths } = storage();
  const device = new FakeDevice();
  const { bridge } = bridgeFor(device, paths);

  writeJsonFile(paths.settingsReq(SN), {
    requests: [{ id: 'gone', key: 'flip', value: 1, at: 0 }],
  });
  for (let i = 0; i < 25; i++)
    requestCameraSetting(paths, SN, { key: 'speakerVolume', value: i });
  const reqs = readJsonFile(paths.settingsReq(SN)).requests;

  assert.equal(reqs.length, 20);
  assert.ok(reqs.every((r) => r.id !== 'gone'));
  assert.equal(reqs.at(-1).value, 24);
  bridge.stop();
});

test('UI handlers: /camera-settings and /camera-setting', async () => {
  const { dir, paths } = storage();
  const h = new UiHandlers({ storagePath: dir, log: quiet });

  assert.throws(() => h.cameraSettings({ serial: '../x' }), UiError);
  const idle = h.cameraSettings({ serial: SN });

  // not running: the whole table without values, so the page can still show it
  assert.equal(idle.running, false);
  assert.equal(idle.settings.length, 51);
  assert.ok(idle.settings.every((s) => s.value === null));
  assert.ok(idle.settings.some((s) => s.liveVerified === false));

  const device = new FakeDevice();
  const { bridge } = bridgeFor(device, paths);

  assert.throws(
    () => h.setCameraSetting({ serial: SN, key: 'formatSd', value: true }),
    /Unknown setting/,
  );
  assert.throws(
    () =>
      h.setCameraSetting({ serial: SN, key: 'motionSensitivity', value: 9 }),
    (e) => e instanceof UiError && e.message.includes('1 to 5'),
  );
  assert.throws(
    () => h.setCameraSetting({ serial: SN, key: 'restart', value: {} }),
    /confirm/,
  );
  const { id } = h.setCameraSetting({
    serial: SN,
    key: 'motionSensitivity',
    value: 4,
  });

  await bridge.poll();
  const view = h.cameraSettings({ serial: SN });

  assert.equal(view.results[id].ok, true);
  assert.equal(view.running, true);
  bridge.stop();
});

test('real device over the bridge: the camera answer and new value are published', async () => {
  const { paths } = storage();
  const s = Object.assign(new EventEmitter(), {
    connected: false,
    accountId: 'acct',
    /** @type {unknown[]} */ sent: [],
    async connect() {
      s.connected = true;
    },
    close() {},
    async sendJson(sub, data) {
      s.sent.push([sub, data]);

      return { code: 0 };
    },
  });
  const device = new E21Device({
    cloud: { getStation: async () => ({}) },
    info: { sn: SN, name: 'Test', params: { 6016: '{"value":0}' } },
    log: quiet,
    keepConnected: false,
    sessionFactory: () => s,
  });
  const { bridge } = bridgeFor(device, paths);
  const { id } = requestCameraSetting(paths, SN, {
    key: 'tracking',
    value: true,
  });

  await bridge.poll();
  const file = JSON.parse(readFileSync(paths.settings(SN), 'utf8'));
  const tracking = file.settings.find((e) => e.key === 'tracking');

  assert.equal(file.results[id].code, 0);
  assert.equal(tracking.value, true);
  assert.deepEqual(s.sent.at(-1), [6016, { value: 1 }]);
  bridge.stop();
  device.stop();
});
