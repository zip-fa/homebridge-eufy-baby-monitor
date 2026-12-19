import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import { CMD, E21Device } from '../src/e21/index.js';
import { paramValue } from '../src/e21/settings-apply.js';
import {
  maskBit,
  numberOf,
  rectsFromParam,
  scheduleFromParam,
  withMaskBit,
} from '../src/e21/settings-codec.js';
import {
  SECTIONS,
  SETTINGS,
  SettingError,
  settingByKey,
} from '../src/e21/settings.js';

const ACCOUNT = 'acct-test';

class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.connected = false;
    this.accountId = ACCOUNT;
    this.sent = [];
    this.code = 0;
  }
  async connect() {
    this.connected = true;
  }
  close() {
    this.connected = false;
  }
  async sendJson(sub, data) {
    // the preset query sent on every connect is not a setting
    if (sub !== CMD.PRESET_QUERY) this.sent.push(['json', sub, data]);

    return { code: this.code };
  }
  async sendPayload(sub, payload) {
    this.sent.push(['payload', sub, payload]);

    return { code: this.code };
  }
  async sendParam(id, v) {
    this.sent.push(['param', id, v]);

    return { code: this.code };
  }
}

function make(params = {}) {
  const s = new FakeSession();
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  const dev = new E21Device({
    cloud: { getStation: async () => ({}) },
    info: { sn: 'TEST', name: 'Test', params },
    log,
    keepConnected: false,
    sessionFactory: () => s,
  });

  return { dev, s };
}

/** The value to send per key, and the exact message it must produce. */
const WIRE = {
  motionDetection: [true, ['json', 6040, { status: 1 }]],
  motionSensitivity: [3, ['json', 6041, { value: 3, channel: 0 }]],
  tracking: [false, ['json', 6016, { value: 0 }]],
  soundDetection: [true, ['json', 6043, { status: 1 }]],
  soundType: [256, ['json', 6046, { type: 256 }]],
  soundSensitivity: [5, ['json', 6044, { index: 5 }]],
  turnToSound: [true, ['payload', 6208, { onoff: 1 }]],
  notifyCrying: [true, ['payload', 6027, { onoff: 8 }]],
  notifySound: [true, ['payload', 6027, { onoff: 16 }]],
  notifyMotion: [true, ['payload', 6027, { onoff: 1 }]],
  notifyPerson: [true, ['payload', 6027, { onoff: 2 }]],
  notifyPet: [true, ['payload', 6027, { onoff: 4 }]],
  notificationInterval: [120, ['param', 1250, 120]],
  notificationType: [2, ['json', 6020, { value: 2 }]],
  continuousRecording: [true, ['json', 6010, { enable: 1 }]],
  continuousRecordingTime: [1, ['json', 6011, { type: 1 }]],
  continuousSchedule: [
    [{ start: '22:30', end: '06:00', days: [0, 6, 6] }],
    [
      'json',
      6013,
      {
        account_id: ACCOUNT,
        schedules: {
          loop: [
            {
              cross_day: 1,
              enable: 1,
              start_h: 22,
              start_m: 30,
              end_h: 6,
              end_m: 0,
              week: [{ day: 0 }, { day: 6 }],
            },
          ],
        },
      },
    ],
  ],
  audioRecording: [false, ['json', 6012, { enable: 0 }]],
  recordQuality: [
    3,
    ['payload', 2731, { quality: 3, mode: -1, primary_view: -1 }],
  ],
  nasStream: [true, ['param', 1145, 1]],
  rotateSpeed: [
    2,
    [
      'json',
      6015,
      {
        enable: 0,
        index: 0,
        status: 0,
        type: 0,
        value: 2,
        voiceID: 0,
        zonecount: 0,
        ivalue: -1,
      },
    ],
  ],
  cruise: [true, ['json', 6031, { value: 1 }]],
  cruiseSchedule: [
    [{ enable: false, start: '09:00', end: '17:15', days: [1] }],
    [
      'json',
      6037,
      {
        account_id: ACCOUNT,
        schedules: {
          loop: [
            {
              cross_day: 0,
              enable: 0,
              start_h: 9,
              start_m: 0,
              end_h: 17,
              end_m: 15,
              week: [{ day: 1 }],
            },
          ],
        },
      },
    ],
  ],
  autoCalibration: [true, ['json', 6099, { onoff: 1 }]],
  defaultAngleIdle: [60, ['json', 6094, { value: 60 }]],
  setDefaultAngle: [null, ['json', 6092, { value: 0 }]],
  setPrivacyAngle: [null, ['json', 6091, { value: 0 }]],
  ptzCalibrate: [null, ['json', 6017, {}]],
  look360: [null, ['json', 6038, { curise_type: 10 }]],
  nightVision: [true, ['payload', 1277, { night_sion: 1, channel: 0 }]],
  liveQuality: [
    2,
    ['payload', 2730, { quality: 2, mode: 0, primary_view: 0, channel: 0 }],
  ],
  viewMode: [12, ['payload', 6243, { restore: 1, video_type: 12 }]],
  watermark: [2, ['param', 1214, 2]],
  flip: [true, ['param', 1207, 1]],
  privacyZones: [
    [{ x1: 0.1, y1: 0.2, x2: 0.5, y2: 0.75 }],
    [
      'payload',
      1295,
      {
        account: ACCOUNT,
        DetSensitivity: 500,
        MoveDetStatus: 1,
        Normalized: 1,
        points: [
          {
            LeftPointX: 100,
            LeftPointY: 200,
            RightPointX: 500,
            RightPointY: 750,
          },
        ],
      },
    ],
  ],
  privacyZonePtzLock: [true, ['payload', 6248, { PrivacyZoneSwitch: 1 }]],
  activityZones: [
    [
      [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 0.5, y: 0.5 },
      ],
    ],
    [
      'payload',
      6201,
      {
        activezone: {
          account: ACCOUNT,
          DetSensitivity: 500,
          MoveDetStatus: 1,
          Normalized: 1,
          zonecount: 1,
          polygens: [
            {
              points: [
                { x: 0, y: 0 },
                { x: 1000, y: 0 },
                { x: 500, y: 500 },
              ],
            },
          ],
          points: [
            { x: 0, y: 0 },
            { x: 1000, y: 0 },
            { x: 500, y: 500 },
          ],
        },
      },
    ],
  ],
  tempMonitor: [true, ['payload', 7004, { value: 1 }]],
  tempUnit: [1, ['payload', 7003, { value: 1 }]],
  tempAlarmMax: [86, ['json', 7001, { value: 86 }]],
  tempAlarmMin: [60, ['json', 7002, { value: 60 }]],
  lullabyVolume: [40, ['payload', 6283, { volume: 40 }]],
  lullabyTimer: [1800, ['payload', 6282, { time_sec: 1800 }]],
  cameraOn: [false, ['param', 1035, 1]],
  led: [true, ['json', 6014, { value: 1 }]],
  mic: [false, ['param', 1240, 0]],
  speaker: [true, ['param', 1241, 1]],
  speakerVolume: [75, ['param', 1230, 75]],
  timeFormat: [1, ['param', 1253, 1]],
  autoUpdate: [true, ['payload', 6287, { enable: 1 }]],
  restart: [{ confirm: true }, ['param', 1034, 0]],
};

test('the table covers every section, has unique keys and a wire case each', () => {
  const keys = SETTINGS.map((e) => e.key);

  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(new Set(SETTINGS.map((e) => e.section)), new Set(SECTIONS));
  assert.deepEqual(keys.toSorted(), Object.keys(WIRE).toSorted());
  for (const e of SETTINGS) {
    assert.ok(
      ['doc+bundle', 'bundle-only', 'guessed'].includes(e.confidence),
      e.key,
    );
    assert.equal(typeof e.liveVerified, 'boolean', e.key);
    // no destructive commands: format 1029, factory reset 1037
    assert.ok(![1029, 1037].includes(e.write.cmd), e.key);
  }
});

for (const [key, [value, wire]] of Object.entries(WIRE)) {
  test(`setSetting ${key} sends ${wire[0]} ${wire[1]}`, async () => {
    const { dev, s } = make();

    await dev.setSetting(key, value);
    assert.deepEqual(s.sent.at(-1), wire);
    dev.stop();
  });
}

test('only the live-verified writes are marked verified', () => {
  const verified = SETTINGS.filter((e) => e.liveVerified).map((e) => e.key);

  assert.deepEqual(verified.toSorted(), [
    'cameraOn',
    'cruise',
    'flip',
    'led',
    'lullabyVolume',
    'mic',
    'motionDetection',
    'nightVision',
    'notifyCrying',
    'rotateSpeed',
    'soundDetection',
    'speaker',
    'speakerVolume',
    'tempAlarmMax',
    'tempAlarmMin',
    'tracking',
    'watermark',
  ]);
  assert.match(settingByKey('flip').warning, /pan & tilt/);
});

test('notification mask: read with the −32 offset, written raw and whole', async () => {
  // raw 32+8+1 = 41: the app reads 41 − 32 = 9 → crying and motion on
  assert.equal(maskBit(41, 8), true);
  assert.equal(maskBit(41, 1), true);
  assert.equal(maskBit(41, 16), false);
  // low bits are unaffected by the offset
  for (let raw = 0; raw < 128; raw++)
    for (const bit of [1, 2, 4, 8, 16])
      assert.equal(maskBit(raw, bit), (raw & bit) !== 0);
  assert.equal(withMaskBit(41, 16, true), 57);
  assert.equal(withMaskBit(41, 8, false), 33);
  // higher bits (doorbell 256, package …) survive a write untouched
  assert.equal(withMaskBit(393_216 + 256 + 8, 8, false), 393_216 + 256);

  const { dev, s } = make({ 6027: '297' }); // 256 + 32 + 8 + 1
  const values = Object.fromEntries(
    dev.getSettings().map((e) => [e.key, e.value]),
  );

  assert.equal(values.notifyCrying, true);
  assert.equal(values.notifyMotion, true);
  assert.equal(values.notifySound, false);
  assert.equal(dev.state.cryDetection, true);

  await dev.setSetting('notifySound', true);
  await dev.setSetting('notifyMotion', false);
  await dev.setCryDetection(false);
  assert.deepEqual(
    s.sent.map((c) => c[2]),
    [{ onoff: 313 }, { onoff: 312 }, { onoff: 304 }],
  );
  assert.equal(dev.state.cryDetection, false);
  assert.equal(
    dev.getSettings().find((e) => e.key === 'notifySound').value,
    true,
  );
  dev.stop();
});

test('getSettings reads values from cloud params and notifies', async () => {
  const sched = Buffer.from(
    JSON.stringify({
      data: {
        schedules: {
          loop: [
            {
              enable: 1,
              start_h: 8,
              start_m: 5,
              end_h: 20,
              end_m: 0,
              week: [{ day: 1 }, { day: 2 }],
            },
          ],
        },
      },
    }),
  ).toString('base64');
  const quality = Buffer.from(
    JSON.stringify({ cur_mode: 0, mode_0: { quality: 3 } }),
  ).toString('base64');
  const { dev, s } = make({
    1035: '0',
    6014: '2',
    6015: '{"value":3}',
    6046: '{"type":384}',
    6013: sched,
    2731: quality,
    1240: '1',
    2003: '40',
  });
  const v = () =>
    Object.fromEntries(dev.getSettings().map((e) => [e.key, e.value]));

  assert.equal(v().cameraOn, true);
  assert.equal(v().led, true); // 2 reads as on
  assert.equal(v().rotateSpeed, 3);
  assert.equal(v().soundType, 128);
  assert.equal(v().recordQuality, 3);
  assert.equal(v().mic, true);
  assert.equal(v().speakerVolume, 40); // fallback param 2003
  assert.equal(v().motionSensitivity, null); // unknown yet
  assert.equal(v().restart, null);
  assert.deepEqual(v().continuousSchedule, [
    { enable: true, start: '08:05', end: '20:00', days: [1, 2] },
  ]);

  const changes = [];

  dev.on('setting', (k, val) => changes.push([k, val]));
  await dev.connect();
  s.emit('notify', { cmd: 6041, payload: { value: 4, channel: 0 } });
  s.emit('notify', { cmd: 6250, payload: { param_value: 0 } }); // privacy on
  assert.equal(v().motionSensitivity, 4);
  assert.equal(v().cameraOn, false);
  assert.deepEqual(changes, [
    ['motionSensitivity', 4],
    ['cameraOn', false],
  ]);
  const meta = dev.getSettings().find((e) => e.key === 'led');

  assert.equal(meta.section, 'General');
  assert.equal(meta.type, 'toggle');
  assert.equal(meta.wire, '1700/6014');
  dev.stop();
});

test('setSetting validates before sending anything', async () => {
  const { dev, s } = make();
  const bad = [
    ['nope', 1],
    ['motionDetection', 1],
    ['motionSensitivity', 6],
    ['motionSensitivity', 2.5],
    ['notificationInterval', 30],
    ['led', 1],
    ['tempAlarmMax', 101],
    ['lullabyTimer', -1],
    ['continuousSchedule', [{ start: '25:00', end: '01:00', days: [1] }]],
    ['continuousSchedule', [{ start: '01:00', end: '02:00', days: [7] }]],
    ['continuousSchedule', 'x'],
    ['privacyZones', [{ x1: 0.5, y1: 0, x2: 0.4, y2: 1 }]],
    ['activityZones', [[{ x: 0, y: 0 }]]],
    ['restart', true],
    ['restart', { confirm: false }],
  ];

  for (const [key, value] of bad)
    await assert.rejects(dev.setSetting(key, value), SettingError, key);
  assert.deepEqual(s.sent, []);
  dev.stop();
});

test('select and range accept numeric strings from the settings page', async () => {
  const { dev, s } = make();

  await dev.setSetting('notificationInterval', '60');
  await dev.setSetting('motionSensitivity', '2');
  assert.deepEqual(s.sent, [
    ['param', 1250, 60],
    ['json', 6041, { value: 2, channel: 0 }],
  ]);
  dev.stop();
});

test('setSetting resolves the camera answer code and keeps old setters working', async () => {
  const { dev, s } = make();

  assert.deepEqual(await dev.setSetting('watermark', 1), {
    key: 'watermark',
    value: 1,
    code: 0,
  });
  await dev.setLed(true);
  await dev.setPrivacy(true);
  await dev.setTempAlarm({ min: 60.4, max: 85.6 });
  await dev.setWhiteNoiseTimer(99_999);
  await dev.setMic(true);
  await dev.setSpeakerVolume(150);
  assert.deepEqual(s.sent.slice(1), [
    ['json', 6014, { value: 1 }],
    ['param', 1035, 1],
    ['json', 7001, { value: 86 }],
    ['json', 7002, { value: 60 }],
    ['payload', 6282, { time_sec: 7200 }],
    ['param', 1240, 1],
    ['param', 1230, 100],
  ]);
  assert.equal(dev.state.led, true);
  assert.equal(dev.state.privacy, true);
  assert.equal(dev.state.tempAlarmMax, 86);
  dev.stop();
});

test('codec helpers', () => {
  assert.equal(numberOf('{"index":3}', 'index'), 3);
  assert.equal(numberOf('{"value":true}'), 1);
  assert.equal(numberOf('{"other":1}'), undefined);
  assert.equal(paramValue({ enable: true }), 1);
  assert.equal(paramValue({}), 0);
  assert.deepEqual(scheduleFromParam('garbage'), []);
  assert.deepEqual(
    rectsFromParam(
      JSON.stringify({
        points: [
          {
            LeftPointX: 0,
            LeftPointY: 250,
            RightPointX: 1000,
            RightPointY: 500,
          },
        ],
      }),
    ),
    [{ x1: 0, y1: 0.25, x2: 1, y2: 0.5 }],
  );
});

test('temperature alarms go over 1700 {value} (1350 is refused live)', async () => {
  const { dev, s } = make();

  await dev.setTempAlarm({ max: 80 });
  await dev.setSetting('tempAlarmMin', 55);
  assert.deepEqual(s.sent, [
    ['json', 7001, { value: 80 }],
    ['json', 7002, { value: 55 }],
  ]);
  dev.stop();
});

test('lullaby stop notify (index 0) drops the garbage name', async () => {
  const { dev, s } = make();

  await dev.connect();
  s.emit('notify', {
    cmd: 7005,
    payload: { index: 2, name: 'Rain', mode: 1, remaining_time: 60 },
  });
  assert.equal(dev.state.whiteNoise.name, 'Rain');
  s.emit('notify', {
    cmd: 7005,
    payload: { index: 0, name: '\u0001\uFFFD\u0007x', mode: 1 },
  });
  assert.deepEqual(dev.state.whiteNoise, {
    index: 0,
    name: '',
    mode: 1,
    remaining: 0,
  });
  dev.stop();
});
