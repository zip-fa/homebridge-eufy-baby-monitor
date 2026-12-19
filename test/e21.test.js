import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import { EVENT_LABELS } from '../src/e21/commands.js';
import { E21Device, CMD, EVENTS } from '../src/e21/index.js';
import { EVENT_NAMES } from '../src/push/decode.js';

class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.connected = false;
    this.sent = [];
  }
  async connect() {
    this.connected = true;
  }
  close() {
    this.connected = false;
    this.emit('close');
  }
  async sendJson(sub, data) {
    this.sent.push(['json', sub, data]);

    if (sub === CMD.PRESET_QUERY) {
      setImmediate(() =>
        this.emit('notify', {
          cmd: 6034,
          payload: {
            points: [
              { index: 0, enable: 1, zoom: 1, isdefault: 1 },
              { index: 1, enable: 0, zoom: 1, isdefault: 0 },
            ],
          },
        }),
      );
    }
  }
  async sendPayload(sub, payload) {
    this.sent.push(['payload', sub, payload]);
  }
  async sendParam(id, v) {
    this.sent.push(['param', id, v]);
  }
}

function make(params = {}) {
  const s = new FakeSession();
  const cloud = { getStation: async () => ({}) };
  const log = {
    warns: [],
    debug() {},
    info() {},
    warn(m) {
      this.warns.push(m);
    },
    error() {},
  };
  const dev = new E21Device({
    cloud,
    info: { sn: 'TEST', name: 'Test', params },
    log,
    keepConnected: false,
    sessionFactory: () => s,
  });

  return { dev, s, log };
}

test('seeds state from cloud params', () => {
  const { dev } = make({
    1035: '0',
    6014: '2',
    7001: '86',
    7002: '65',
    6283: '50',
    6027: '8',
    6284: JSON.stringify({
      list: [
        { index: 1, name: 'A' },
        { index: 2, name: 'B' },
      ],
    }),
  });

  assert.equal(dev.state.privacy, false);
  assert.equal(dev.state.led, true);
  assert.equal(dev.state.tempAlarmMax, 86);
  assert.equal(dev.state.tempAlarmMin, 65);
  assert.equal(dev.state.whiteNoiseVolume, 50);
  assert.equal(dev.state.cryDetection, true);
  assert.deepEqual(dev.state.lullabies, [
    { index: 1, name: 'A' },
    { index: 2, name: 'B' },
  ]);
});

test('verified wire commands', async () => {
  const { dev, s } = make();

  await dev.rotate('left');
  await dev.presetGoto(2);
  await dev.setPrivacy(true);
  await dev.whiteNoisePlay(3);
  await dev.whiteNoiseStop();
  await dev.setWhiteNoiseVolume(20);
  await dev.setNightVision(false);
  const cmds = s.sent.filter((c) => c[1] !== CMD.PRESET_QUERY);

  assert.deepEqual(cmds, [
    ['json', 6030, { cmd_type: 1, rotate_type: 1, zoom: 1, ivalue: -1 }],
    ['json', 6035, { value: 2 }],
    ['param', 1035, 1],
    ['json', 7005, { value: 3, type: 1 }],
    ['json', 7005, { value: 0, type: 1 }],
    ['payload', 6283, { volume: 20 }],
    ['payload', 1277, { night_sion: 0, channel: 0 }],
  ]);
  assert.equal(dev.state.privacy, true);
  dev.stop();
});

test('preset save sends thumbnail then save, then refreshes', async () => {
  const { dev, s } = make();

  await dev.presetSave(1);
  const seq = s.sent.map((c) => c[1]);

  assert.deepEqual(seq.slice(-3), [6097, 6032, 6034]);
  assert.equal(dev.state.presets[0].isDefault, true);
  dev.stop();
});

test('notifies update state and emit events', async () => {
  const { dev, s } = make();

  await dev.connect();
  const events = [];

  dev.on('event', (e) => events.push(e.name));
  s.emit('notify', { cmd: 7000, payload: { value: 72 } });
  s.emit('notify', { cmd: 6250, payload: { param_value: 0 } });
  s.emit('notify', { cmd: 6246, payload: { num: 2 } });
  s.emit('notify', { cmd: 3104, payload: {} });
  assert.equal(dev.state.temperatureF, 72);
  assert.equal(dev.state.privacy, true);
  assert.equal(dev.state.liveViewers, 2);
  assert.deepEqual(events, ['crying']);
  dev.stop();
});

test('cry detection preserves other bits of the mask', async () => {
  const { dev, s } = make({ 6027: '9' });

  await dev.setCryDetection(false);
  await dev.setCryDetection(true);
  assert.deepEqual(
    s.sent.filter((c) => c[1] === 6027).map((c) => c[2]),
    [{ onoff: 1 }, { onoff: 9 }],
  );
  dev.stop();
});

test('power source / charge, flip and rotate speed come from cloud params', () => {
  const { dev } = make({
    6445: JSON.stringify({ power_source: 2 }),
    1293: '1',
    1207: '1',
    6015: '3',
  });

  assert.equal(dev.state.powerSource, 2);
  assert.equal(dev.state.powerCharge, 1);
  assert.equal(dev.state.flip, true);
  assert.equal(dev.state.rotateSpeed, 3);
});

test('power params are emitted as state changes (event log records them)', () => {
  const { dev } = make();
  const seen = [];
  const written = [];

  assert.equal(dev.state.powerSource, null);
  assert.equal(dev.state.powerCharge, null);
  assert.equal(dev.state.rotateSpeed, null);
  assert.equal(dev.state.flip, null);
  dev.eventLog = { write: (kind, rec) => written.push([kind, rec]) };
  dev.on('state', (k, v) => seen.push([k, v]));
  dev.applyParams({ 6445: '{"power_source":1}', 1293: '0' });
  assert.deepEqual(seen, [
    ['powerCharge', 0],
    ['powerSource', 1],
  ]);
  assert.deepEqual(written, [
    ['state', { key: 'powerCharge', value: 0 }],
    ['state', { key: 'powerSource', value: 1 }],
  ]);
});

test('setRotateSpeed (1700/6015) and setFlip (param 1207)', async () => {
  const { dev, s } = make();

  await dev.setRotateSpeed(4);
  await dev.setFlip(true);
  await dev.setFlip(false);
  await assert.rejects(dev.setRotateSpeed(0), RangeError);
  await assert.rejects(dev.setRotateSpeed(6), RangeError);
  await assert.rejects(dev.setRotateSpeed(2.5), RangeError);
  const cmds = s.sent.filter((c) => c[1] !== CMD.PRESET_QUERY);

  assert.deepEqual(cmds, [
    [
      'json',
      6015,
      {
        enable: 0,
        index: 0,
        status: 0,
        type: 0,
        value: 4,
        voiceID: 0,
        zonecount: 0,
        ivalue: -1,
      },
    ],
    ['param', 1207, 1],
    ['param', 1207, 0],
  ]);
  assert.equal(dev.state.rotateSpeed, 4);
  assert.equal(dev.state.flip, false);
  dev.stop();
});

test('talkback warns when the speaker is off but still proceeds', async () => {
  const { dev, log } = make({ 1241: '0' });
  let liveCalled = false;

  assert.equal(dev.state.speaker, false);
  dev.live = async () => {
    liveCalled = true;
    throw new Error('no live in this test');
  };

  await assert.rejects(dev.talkback(), /no live/);
  assert.equal(liveCalled, true);
  assert.equal(log.warns.length, 1);
  assert.match(log.warns[0], /speaker off/);

  const on = make();

  on.dev.live = dev.live;
  await assert.rejects(on.dev.talkback(), /no live/);
  assert.equal(on.log.warns.length, 0);
});

test('one event-name map for push and P2P, with labels', () => {
  assert.equal(EVENT_NAMES, EVENTS);
  assert.equal(EVENTS[3601], 'careArea');
  assert.equal(EVENTS[3602], 'careAreaEntered');
  assert.equal(EVENTS[3603], 'babyActivity');
  assert.equal(EVENTS[3100], 'backgroundActivity');
  assert.equal(EVENTS[3102], 'person');
  assert.equal(EVENTS[3111], 'person');
  assert.equal(EVENTS[3112], 'person');
  for (const name of Object.values(EVENTS))
    assert.ok(EVENT_LABELS[name], `label for ${name}`);
});

test('P2P alarm notify 3603 is emitted as babyActivity', async () => {
  const { dev, s } = make();

  await dev.connect();
  const events = [];

  dev.on('event', (e) => events.push(e.name));
  s.emit('notify', { cmd: 3602, payload: {} });
  s.emit('notify', { cmd: 3603, payload: {} });
  assert.deepEqual(events, ['careAreaEntered', 'babyActivity']);
  dev.stop();
});

test('charging comes from param 2111, in cloud params and in P2P 1103', async () => {
  const { dev, s } = make({ 2111: '0', 1293: '0' });
  const logged = [];

  dev.eventLog = { write: (source, data) => logged.push([source, data]) };
  assert.equal(dev.state.charging, false);
  await dev.connect();
  // synthetic periodic params message (the camera sends no notify on plug / unplug)
  s.emit('message', {
    commandId: 1103,
    json: {
      main_sw_version: '0.0.0',
      params: [
        { param_type: 2111, param_value: '1', dev_type: 0 },
        { param_type: 7000, param_value: '74', dev_type: 0 },
        { param_value: 'no type' },
      ],
    },
  });
  assert.equal(dev.state.charging, true);
  assert.equal(dev.state.temperatureF, 74);
  assert.ok(
    logged.some(
      ([src, d]) =>
        src === 'p2p.params' && d['2111'] === '1' && d['7000'] === '74',
    ),
  );
  // other commands and non-JSON bodies are ignored
  s.emit('message', { commandId: 1351, json: { params: [] } });
  s.emit('message', { commandId: 1103 });
  assert.equal(dev.state.charging, true);
  dev.stop();
});
