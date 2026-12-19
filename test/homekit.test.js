import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import { BabyMonitorAccessory } from '../src/homekit/accessory.js';
import {
  buildVideoArgs,
  buildAudioArgs,
  buildReturnAudioSdp,
  buildReturnAudioArgs,
  buildRecordingArgs,
  buildSnapshotArgs,
  chooseAudio,
  chooseVideoEncoder,
  Mp4BoxReader,
  AAC_PROFILE,
} from '../src/homekit/ffmpeg.js';
import {
  fToC,
  TempAlert,
  ExclusiveGroup,
  EchoGuard,
  hkName,
  normalizeConfig,
  privacyToCameraActive,
  cameraActiveToPrivacy,
  ledToIndicator,
  indicatorToLed,
  validTempF,
} from '../src/homekit/logic.js';
import {
  AdtsSplitter,
  hasParamSets,
  StreamingDelegate,
  withParamSets,
} from '../src/homekit/streaming.js';

// ------------------------------------------------------------------ minimal fake HAP

class HapStatusError extends Error {
  constructor(status) {
    super(`HAP ${status}`);
    this.hapStatus = status;
  }
}

class FakeCharacteristic {
  constructor(name) {
    this.name = name;
    this.value = null;
    this.getHandler = null;
    this.setHandler = null;
    this.props = {};
  }
  onGet(fn) {
    this.getHandler = fn;

    return this;
  }
  onSet(fn) {
    this.setHandler = fn;

    return this;
  }
  setProps(p) {
    Object.assign(this.props, p);

    return this;
  }
  updateValue(v) {
    this.value = v;

    return this;
  }
  get() {
    return this.getHandler ? this.getHandler() : this.value;
  }
  set(v, ...rest) {
    const connection = rest.length ? rest[0] : { remoteAddress: 'ios' };

    this.value = v;

    return this.setHandler?.(v, undefined, connection);
  }
}

function charType(name) {
  const t = class {};

  t.charName = name;

  return t;
}

const CHAR_NAMES = [
  'Name',
  'ConfiguredName',
  'On',
  'MotionDetected',
  'OccupancyDetected',
  'CurrentTemperature',
  'BatteryLevel',
  'ChargingState',
  'StatusLowBattery',
  'Brightness',
  'HomeKitCameraActive',
  'NightVision',
  'CameraOperatingModeIndicator',
  'EventSnapshotsActive',
  'Manufacturer',
  'Model',
  'SerialNumber',
  'FirmwareRevision',
];
const Characteristic = Object.fromEntries(
  CHAR_NAMES.map((n) => [n, charType(n)]),
);

class FakeService {
  constructor(displayName, subtype) {
    this.displayName = displayName;
    this.subtype = subtype;
    this.chars = new Map();
  }
  getCharacteristic(T) {
    if (!this.chars.has(T.charName))
      this.chars.set(T.charName, new FakeCharacteristic(T.charName));

    return this.chars.get(T.charName);
  }
  testCharacteristic(T) {
    return this.chars.has(T.charName);
  }
  addOptionalCharacteristic(T) {
    this.getCharacteristic(T);
  }
  setCharacteristic(T, v) {
    this.getCharacteristic(T).value = v;

    return this;
  }
  updateCharacteristic(T, v) {
    this.getCharacteristic(T).updateValue(v);

    return this;
  }
  setPrimaryService() {}
}
function serviceType(name) {
  const t = class extends FakeService {};

  t.UUID = name;

  return t;
}

const Service = Object.fromEntries(
  [
    'AccessoryInformation',
    'Switch',
    'MotionSensor',
    'OccupancySensor',
    'TemperatureSensor',
    'Battery',
    'Lightbulb',
    'CameraOperatingMode',
  ].map((n) => [n, serviceType(n)]),
);

class FakeAccessory {
  constructor(name) {
    this.displayName = name;
    this.services = [new Service.AccessoryInformation(name)];
    this.context = {};
    this.controllers = [];
  }
  getService(T) {
    return this.services.find((s) => s instanceof T);
  }
  getServiceById(T, sub) {
    return this.services.find((s) => s instanceof T && s.subtype === sub);
  }
  addService(T, name, sub) {
    const s = new T(name, sub);

    this.services.push(s);

    return s;
  }
  removeService(s) {
    this.services = this.services.filter((x) => x !== s);
  }
  configureController(c) {
    this.controllers.push(c);
  }
}

class FakeCameraController extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.mic = null;
    this.spk = null;
    this.vol = null;
    this.forced = [];
  }
  static generateSynchronisationSource() {
    return 1234;
  }
  setMicrophoneMuted(m) {
    this.mic = m;
  }
  setSpeakerMuted(m) {
    this.spk = m;
  }
  setSpeakerVolume(v) {
    this.vol = v;
  }
  forceStopStreamingSession(id) {
    this.forced.push(id);
  }
}

const hap = {
  Service,
  Characteristic,
  HapStatusError,
  HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
  CameraController: FakeCameraController,
  H264Profile: { BASELINE: 0, MAIN: 1, HIGH: 2 },
  H264Level: { LEVEL3_1: 0, LEVEL3_2: 1, LEVEL4_0: 2 },
  SRTPCryptoSuites: { AES_CM_128_HMAC_SHA1_80: 0 },
  AudioStreamingCodecType: { OPUS: 'OPUS', AAC_ELD: 'AAC-eld' },
  AudioStreamingSamplerate: { KHZ_8: 8, KHZ_16: 16, KHZ_24: 24 },
};
const quietLog = { debug() {}, info() {}, warn() {}, error() {} };

class FakeDevice extends EventEmitter {
  constructor(state = {}) {
    super();
    this.sn = 'T8354TEST0001';
    this.name = 'Nursery';
    this.info = { model: 'T8354', firmware: '2.4.4.4' };
    this.calls = [];
    this.state = {
      online: true,
      privacy: false,
      led: true,
      nightVision: true,
      mic: true,
      speaker: true,
      speakerVolume: 80,
      tracking: false,
      cruise: false,
      motionDetection: true,
      soundDetection: true,
      cryDetection: true,
      temperatureF: 72,
      tempAlarmMin: 65,
      tempAlarmMax: 86,
      battery: 95,
      charging: true,
      whiteNoise: { index: 0, name: '', mode: 1, remaining: 0 },
      whiteNoiseVolume: 50,
      presets: [],
      lullabies: [
        { index: 1, name: 'Brahms Lullaby' },
        { index: 2, name: 'White Noise' },
        { index: 3, name: 'Rain' },
      ],
      ...state,
    };
    const rec =
      (n) =>
      async (...a) => {
        this.calls.push([n, ...a]);
      };

    for (const n of [
      'rotate',
      'presetGoto',
      'setPrivacy',
      'setLed',
      'setNightVision',
      'setMic',
      'setSpeaker',
      'setSpeakerVolume',
      'setTracking',
      'setCruise',
      'setMotionDetection',
      'setSoundDetection',
      'setCryDetection',
      'whiteNoisePlay',
      'whiteNoiseStop',
      'setWhiteNoiseVolume',
    ])
      this[n] = rec(n);
  }
  _set(k, v) {
    this.state[k] = v;
    this.emit('state', k, v, this.state);
  }
}

function makeBinding({ state, config } = {}) {
  const device = new FakeDevice(state);
  const camera = new FakeAccessory('Nursery');
  const controls = new FakeAccessory('Nursery Controls');
  const b = new BabyMonitorAccessory({
    api: { hap },
    log: quietLog,
    device,
    config: normalizeConfig({ email: 'x', password: 'y', ...config }),
    camera,
    controls,
    ffmpegPath: 'ffmpeg',
    audio: { codec: 'opus', encoder: 'libopus' },
  }).setup();
  const find = (acc, sub) =>
    acc.services.find((s) => s.subtype === `e21-${sub}`);

  return { b, device, camera, controls, find };
}

const tick = () => new Promise((r) => setImmediate(r));

// ------------------------------------------------------------------ ffmpeg args

const KEY = Buffer.alloc(16, 1);
const SALT = Buffer.alloc(14, 2);

test('video args: HEVC stdin → libx264 SRTP with requested geometry/bitrate', () => {
  const a = buildVideoArgs({
    encoder: 'libx264',
    width: 1280,
    height: 720,
    fps: 15,
    kbps: 800,
    profile: 1,
    level: 2,
    address: '10.0.0.5',
    port: 5000,
    key: KEY,
    salt: SALT,
    payloadType: 99,
    ssrc: 1234,
    mtu: 1378,
  });
  const at = (flag) => a[a.indexOf(flag) + 1];

  assert.equal(at('-f'), 'hevc');
  assert.equal(at('-i'), 'pipe:0');
  assert.equal(at('-c:v'), 'libx264');
  assert.equal(at('-profile:v'), 'main');
  assert.equal(at('-level:v'), '4.0');
  assert.equal(at('-b:v'), '800k');
  assert.equal(at('-fpsmax'), '15');
  assert.match(at('-vf'), /^scale=1280:720/);
  assert.equal(at('-payload_type'), '99');
  assert.equal(at('-ssrc'), '1234');
  assert.equal(
    at('-srtp_out_params'),
    Buffer.concat([KEY, SALT]).toString('base64'),
  );
  assert.equal(a.at(-1), 'srtp://10.0.0.5:5000?rtcpport=5000&pkt_size=1378');
  assert.ok(a.includes('-an'));
  assert.equal(at('-preset'), 'veryfast');
  assert.match(
    at('-x264-params'),
    /sliced-threads=0/,
    'iOS discards frames split into sliced-thread slices',
  );
  assert.ok(
    !a[a.indexOf('-fflags') + 1].includes('nobuffer'),
    'nobuffer breaks the raw HEVC parser on a pipe',
  );
});

test('full quality live view overrides the negotiated size and bitrate', () => {
  const request = {
    width: 1280,
    height: 720,
    fps: 30,
    max_bit_rate: 299,
    pt: 99,
  };
  const delegate = (video) =>
    new StreamingDelegate({
      config: normalizeConfig({ email: 'x', password: 'y', video }),
    });

  const full = delegate({ maxBitrate: 3000 });
  const target = full._videoTarget(request);

  assert.equal(full.config.video.fullQuality, true, 'on by default');
  assert.deepEqual(
    [target.width, target.height, target.max_bit_rate, target.pt],
    [1920, 1080, 3000, 99],
  );
  assert.deepEqual(full._videoRate(target), { kbps: 3000, fps: 15 });

  const negotiated = delegate({ fullQuality: false });

  assert.equal(negotiated._videoTarget(request), request);
  assert.deepEqual(negotiated._videoRate(request), { kbps: 299, fps: 15 });
});

test('video args: encoder variants', () => {
  const base = {
    width: 640,
    height: 360,
    fps: 15,
    kbps: 300,
    profile: 0,
    level: 0,
    address: 'a',
    port: 1,
    key: KEY,
    salt: SALT,
    payloadType: 99,
    ssrc: 1,
  };
  const vt = buildVideoArgs({ ...base, encoder: 'h264_videotoolbox' });

  assert.equal(vt[vt.indexOf('-c:v') + 1], 'h264_videotoolbox');
  assert.equal(vt[vt.indexOf('-profile:v') + 1], 'baseline');
  const va = buildVideoArgs({ ...base, encoder: 'h264_vaapi' });

  assert.equal(va[va.indexOf('-vaapi_device') + 1], '/dev/dri/renderD128');
  assert.match(va[va.indexOf('-vf') + 1], /hwupload,scale_vaapi=w=640:h=360/);
  assert.equal(va[va.indexOf('-profile:v') + 1], 'constrained_baseline');
  // copy cannot work for HEVC → H.264 HomeKit
  assert.equal(chooseVideoEncoder('copy', 'h265'), 'libx264');
  assert.equal(chooseVideoEncoder('copy', 'h264'), 'copy');
  const cp = buildVideoArgs({ ...base, encoder: 'copy', sourceCodec: 'h264' });

  assert.equal(cp[cp.indexOf('-c:v') + 1], 'copy');
  assert.equal(cp[cp.indexOf('-f') + 1], 'h264');
});

test('audio args: AAC-ELD and Opus outputs', () => {
  const base = {
    sampleRate: 16,
    kbps: 24,
    address: 'a',
    port: 2,
    key: KEY,
    salt: SALT,
    payloadType: 110,
    ssrc: 9,
  };
  const eld = buildAudioArgs({ ...base, codec: 'aac-eld', encoder: 'aac_at' });

  assert.equal(eld[eld.indexOf('-f') + 1], 'aac');
  assert.equal(eld[eld.indexOf('-c:a') + 1], 'aac_at');
  assert.equal(eld[eld.indexOf('-profile:a') + 1], String(AAC_PROFILE.ELD));
  assert.equal(eld[eld.indexOf('-ar') + 1], '16k');
  assert.ok(eld.at(-1).endsWith('pkt_size=188'));
  const opus = buildAudioArgs({
    ...base,
    codec: 'opus',
    encoder: 'libopus',
    sampleRate: 24,
    packetTime: 20,
  });

  assert.equal(opus[opus.indexOf('-c:a') + 1], 'libopus');
  assert.equal(opus[opus.indexOf('-frame_duration') + 1], '20');
  assert.equal(opus[opus.indexOf('-ar') + 1], '24k');
});

test('audio codec selection', () => {
  assert.deepEqual(chooseAudio('auto', new Set(['libfdk_aac', 'libopus'])), {
    codec: 'aac-eld',
    encoder: 'libfdk_aac',
  });
  assert.deepEqual(chooseAudio('auto', new Set(['aac_at', 'libopus'])), {
    codec: 'aac-eld',
    encoder: 'aac_at',
  });
  assert.deepEqual(chooseAudio('auto', new Set(['aac', 'libopus'])), {
    codec: 'opus',
    encoder: 'libopus',
  });
  assert.deepEqual(chooseAudio('auto', new Set(['aac'])), {
    codec: null,
    encoder: null,
  });
  assert.equal(chooseAudio('none', new Set(['libopus'])).codec, null);
});

test('return audio SDP + args', () => {
  const sdp = buildReturnAudioSdp({
    codec: 'aac-eld',
    port: 40000,
    payloadType: 110,
    sampleRate: 16,
    key: KEY,
    salt: SALT,
  });

  assert.match(sdp, /m=audio 40000 RTP\/AVP 110/);
  assert.match(sdp, /a=rtpmap:110 MPEG4-GENERIC\/16000\/1/);
  assert.match(sdp, /config=F8F02000/);
  assert.match(
    sdp,
    new RegExp(
      `inline:${Buffer.concat([KEY, SALT]).toString('base64').replaceAll(/[+/]/g, '\\$&')}`,
    ),
  );
  assert.match(
    buildReturnAudioSdp({
      codec: 'opus',
      port: 1,
      payloadType: 111,
      sampleRate: 24,
      key: KEY,
      salt: SALT,
      ipv6: true,
    }),
    /c=IN IP6 ::[\s\S]*a=rtpmap:111 opus\/48000\/2/,
  );
  const a = buildReturnAudioArgs();

  assert.equal(a[a.indexOf('-f') + 1], 'sdp');
  assert.equal(a[a.indexOf('-ar') + 1], '16000');
  assert.equal(a[a.indexOf('-ac') + 1], '1');
  assert.deepEqual(a.slice(-3), ['-f', 'adts', 'pipe:1']);
});

test('recording + snapshot args', () => {
  const r = buildRecordingArgs({
    encoder: 'libx264',
    width: 1920,
    height: 1080,
    fps: 15,
    kbps: 2000,
    profile: 2,
    level: 2,
    iFrameIntervalMs: 4000,
    audio: { sampleRate: 32000, channels: 1, kbps: 32 },
  });

  assert.ok(r.includes('pipe:3'));
  assert.equal(
    r[r.indexOf('-movflags') + 1],
    'frag_keyframe+empty_moov+default_base_moof+skip_trailer',
  );
  assert.equal(r[r.indexOf('-ar') + 1], '32000');
  assert.equal(r.at(-1), 'pipe:1');
  const noAudio = buildRecordingArgs({
    encoder: 'copy',
    width: 640,
    height: 360,
    fps: 15,
    kbps: 500,
    profile: 1,
    level: 0,
    iFrameIntervalMs: 4000,
  });

  assert.ok(noAudio.includes('-an') && !noAudio.includes('pipe:3'));
  assert.equal(noAudio[noAudio.indexOf('-c:v') + 1], 'libx264');
  const s = buildSnapshotArgs({ width: 1280, height: 720 });

  assert.equal(s[s.indexOf('-frames:v') + 1], '1');
  assert.equal(s[s.indexOf('-c:v') + 1], 'mjpeg');
});

test('Mp4BoxReader splits boxes across chunk boundaries', () => {
  const box = (type, n) => {
    const b = Buffer.alloc(8 + n);

    b.writeUInt32BE(8 + n, 0);
    b.write(type, 4, 'latin1');

    return b;
  };
  const all = Buffer.concat([
    box('ftyp', 4),
    box('moov', 10),
    box('moof', 3),
    box('mdat', 20),
  ]);
  const r = new Mp4BoxReader();
  const out = [
    ...r.push(all.subarray(0, 15)),
    ...r.push(all.subarray(15, 40)),
    ...r.push(all.subarray(40)),
  ];

  assert.deepEqual(
    out.map((b) => b.type),
    ['ftyp', 'moov', 'moof', 'mdat'],
  );
});

test('ADTS splitter and parameter-set prefixing', () => {
  const frame = (n) => {
    const f = Buffer.alloc(n);

    f[0] = 0xff;
    f[1] = 0xf1;
    f[3] = (n >> 11) & 3;
    f[4] = (n >> 3) & 0xff;
    f[5] = (n & 7) << 5;

    return f;
  };
  const s = new AdtsSplitter();
  const data = Buffer.concat([frame(20), frame(30)]);

  assert.equal(s.push(data.subarray(0, 25)).length, 1);
  assert.equal(s.push(data.subarray(25)).length, 1);
  const idr = Buffer.from([0, 0, 0, 1, 0x26, 0x01, 0xaa]); // HEVC IDR_W_RADL

  assert.equal(hasParamSets(idr), false);
  const vps = Buffer.from([0x40, 0x01, 0x0c]);
  const out = withParamSets(
    { keyframe: true, data: idr, codec: 'h265' },
    { vps: [vps], sps: [], pps: [] },
  );

  assert.equal(hasParamSets(out), true);
  assert.ok(out.subarray(-idr.length).equals(idr));
});

// ------------------------------------------------------------------ logic

test('°F → °C conversion', () => {
  assert.equal(fToC(32), 0);
  assert.equal(fToC(72), 22.2);
  assert.equal(fToC(86), 30);
  assert.equal(fToC(65), 18.3);
  assert.equal(fToC(null), null);
});

test('temperature alert hysteresis', () => {
  const t = new TempAlert();
  const th = { tempAlarmMin: 65, tempAlarmMax: 86 };

  assert.deepEqual(t.update({ ...th, temperatureF: 75 }), {
    hot: false,
    cold: false,
  });
  assert.equal(t.update({ ...th, temperatureF: 86 }).hot, true);
  assert.equal(
    t.update({ ...th, temperatureF: 85.5 }).hot,
    true,
    'within hysteresis stays hot',
  );
  assert.equal(t.update({ ...th, temperatureF: 85 }).hot, false);
  assert.equal(t.update({ ...th, temperatureF: 65 }).cold, true);
  assert.equal(t.update({ ...th, temperatureF: 65.5 }).cold, true);
  assert.equal(t.update({ ...th, temperatureF: 66 }).cold, false);
});

test('temperature alert push events latch until a reading clears them', () => {
  let now = 0;
  const t = new TempAlert({ now: () => now });

  assert.equal(t.event('tempHigh').hot, true);
  assert.equal(
    t.update({ temperatureF: null, tempAlarmMin: 65, tempAlarmMax: 86 }).hot,
    true,
  );
  assert.equal(
    t.update({ temperatureF: 80, tempAlarmMin: 65, tempAlarmMax: 86 }).hot,
    false,
  );
  t.event('tempLow');
  now = 11 * 60_000;
  assert.equal(
    t.update({ temperatureF: null, tempAlarmMin: null, tempAlarmMax: null })
      .cold,
    false,
    'latch expires',
  );
});

test('temperature sentinels: null, 0 and out-of-range readings are unknown', () => {
  assert.equal(validTempF(72), 72);
  assert.equal(validTempF('73'), 73);
  assert.equal(validTempF(14), 14);
  assert.equal(validTempF(122), 122);
  assert.equal(validTempF(null), null);
  assert.equal(validTempF(undefined), null);
  assert.equal(validTempF(0), null);
  assert.equal(validTempF(13.9), null);
  assert.equal(validTempF(123), null);
  assert.equal(validTempF(-40), null);
  assert.equal(validTempF('x'), null);
});

test('temperature alert ignores unknown readings', () => {
  const t = new TempAlert();
  const th = { tempAlarmMin: 65, tempAlarmMax: 86 };

  for (const temperatureF of [0, 200, 5, null])
    assert.deepEqual(t.update({ ...th, temperatureF }), {
      hot: false,
      cold: false,
    });
  assert.equal(t.update({ ...th, temperatureF: 90 }).hot, true);
  assert.equal(
    t.update({ ...th, temperatureF: 0 }).hot,
    true,
    'a sentinel does not clear a real alert either',
  );
});

test('privacy ⇄ operating mode mapping', () => {
  assert.equal(privacyToCameraActive(true), 0);
  assert.equal(privacyToCameraActive(false), 1);
  assert.equal(cameraActiveToPrivacy(1), false);
  assert.equal(cameraActiveToPrivacy(0), true);
  assert.equal(ledToIndicator(true), 1);
  assert.equal(indicatorToLed(0), false);
  assert.equal(indicatorToLed(1), true);
});

test('exclusive group + echo guard + names', () => {
  const g = new ExclusiveGroup();

  assert.deepEqual(g.select(1), []);
  assert.deepEqual(g.select(2), [1]);
  assert.equal(g.deselect(1), false);
  assert.equal(g.deselect(2), true);
  let now = 0;
  const e = new EchoGuard({ now: () => now });

  e.wrote('privacy', true);
  assert.equal(e.accept('privacy', false), false, 'contradicting echo ignored');
  assert.equal(e.accept('privacy', true), true);
  assert.equal(
    e.accept('privacy', false),
    true,
    'guard cleared after confirmation',
  );
  e.wrote('led', true);
  now = 5000;
  assert.equal(e.accept('led', false), true, 'window expired');
  assert.equal(hkName("  Brahms' Lullaby #1! "), "Brahms' Lullaby 1");
  assert.equal(hkName('***'), 'Item');
});

// ------------------------------------------------------------------ accessory binding

test('accessory: services, layout and friendly names', () => {
  const { camera, controls, find, b } = makeBinding();

  for (const sub of ['motion', 'crying', 'sound', 'opmode'])
    assert.ok(find(camera, sub), sub);
  for (const sub of [
    'temperature',
    'too-hot',
    'too-cold',
    'battery',
    'ptz-left',
    'ptz-down',
    'tracking',
    'cruise',
    'cry-detect',
    'lullaby-1',
    'lullaby-3',
    'lullaby-volume',
    'camera',
  ])
    assert.ok(find(controls, sub), sub);
  assert.equal(
    find(controls, 'ptz-left').getCharacteristic(Characteristic.ConfiguredName)
      .value,
    'Pan Left',
  );
  assert.equal(
    find(controls, 'lullaby-1').getCharacteristic(Characteristic.ConfiguredName)
      .value,
    'Brahms Lullaby',
  );
  assert.equal(
    find(controls, 'temperature')
      .getCharacteristic(Characteristic.CurrentTemperature)
      .get(),
    22.2,
  );
  assert.equal(camera.controllers.length, 1);
  const opts = b.controller.options;

  assert.equal(opts.streamingOptions.audio.codecs[0].type, 'OPUS');
  assert.equal(opts.streamingOptions.audio.twoWayAudio, true);
  assert.equal(b.controller.mic, false);
  b.destroy();
});

test('accessory: HomeKitCameraActive ⇄ privacy (inverted), LED, night vision', async () => {
  const { b, device, camera, find } = makeBinding();
  const opm = find(camera, 'opmode');
  const active = opm.getCharacteristic(Characteristic.HomeKitCameraActive);

  assert.equal(active.get(), 1);
  active.set(0);
  await tick();
  assert.deepEqual(device.calls.at(-1), ['setPrivacy', true]);
  // device reports privacy on → characteristic follows
  device._set('privacy', true);
  assert.equal(active.value, 0);
  // internal (connection-less) writes do not reach the camera
  const n = device.calls.length;

  active.set(1, undefined);
  await tick();
  assert.equal(device.calls.length, n);

  opm.getCharacteristic(Characteristic.CameraOperatingModeIndicator).set(0);
  opm.getCharacteristic(Characteristic.NightVision).set(false);
  await tick();
  assert.deepEqual(device.calls.slice(-2), [
    ['setLed', false],
    ['setNightVision', false],
  ]);
  b.destroy();
});

test('accessory: preset switches are exclusive and pan/tilt clears them', async () => {
  const { b, device, controls, find } = makeBinding();

  device._set('presets', [
    { index: 0, enabled: true, isDefault: true },
    { index: 1, enabled: true, isDefault: false },
    { index: 2, enabled: false, isDefault: false },
  ]);
  const p0 = find(controls, 'preset-0');
  const p1 = find(controls, 'preset-1');

  assert.ok(p0 && p1);
  assert.equal(
    find(controls, 'preset-2'),
    undefined,
    'disabled presets not exposed',
  );
  assert.equal(
    p0.getCharacteristic(Characteristic.ConfiguredName).value,
    'Preset 1',
  );
  p0.getCharacteristic(Characteristic.On).set(true);
  await tick();
  assert.deepEqual(device.calls.at(-1), ['presetGoto', 0]);
  p1.getCharacteristic(Characteristic.On).set(true);
  await tick();
  assert.deepEqual(device.calls.at(-1), ['presetGoto', 1]);
  assert.equal(p0.getCharacteristic(Characteristic.On).value, false);
  assert.equal(p1.getCharacteristic(Characteristic.On).get(), true);
  // pan → preset selection cleared; pan switch auto-resets
  const left = find(controls, 'ptz-left').getCharacteristic(Characteristic.On);

  left.set(true);
  await tick();
  assert.deepEqual(device.calls.at(-1), ['rotate', 'left']);
  assert.equal(p1.getCharacteristic(Characteristic.On).value, false);
  assert.equal(left.get(), true);
  // presets removed on the camera → switches go away
  device._set('presets', [{ index: 1, enabled: true, isDefault: false }]);
  assert.equal(find(controls, 'preset-0'), undefined);
  b.destroy();
});

test('accessory: lullaby switches are exclusive; off stops; volume bulb', async () => {
  const { b, device, controls, find } = makeBinding();
  const l1 = find(controls, 'lullaby-1').getCharacteristic(Characteristic.On);
  const l2 = find(controls, 'lullaby-2').getCharacteristic(Characteristic.On);
  const bulb = find(controls, 'lullaby-volume');

  l1.set(true);
  await tick();
  assert.deepEqual(device.calls.at(-1), ['whiteNoisePlay', 1]);
  assert.equal(bulb.getCharacteristic(Characteristic.On).value, true);
  l2.set(true);
  await tick();
  assert.deepEqual(device.calls.at(-1), ['whiteNoisePlay', 2]);
  assert.equal(l1.value, false);
  // turning off a track that is not playing does nothing
  const n = device.calls.length;

  l1.set(false);
  await tick();
  assert.equal(device.calls.length, n);
  l2.set(false);
  await tick();
  assert.deepEqual(device.calls.at(-1), ['whiteNoiseStop']);
  device._set('whiteNoise', { index: 0, name: '', mode: 1, remaining: 0 }); // camera confirms the stop
  // device-side change (e.g. from the app) is reflected
  device._set('whiteNoise', {
    index: 3,
    name: 'Rain',
    mode: 1,
    remaining: 900,
  });
  assert.equal(
    find(controls, 'lullaby-3').getCharacteristic(Characteristic.On).value,
    true,
  );
  assert.equal(l2.value, false);
  bulb.getCharacteristic(Characteristic.Brightness).set(30);
  await tick();
  assert.deepEqual(device.calls.at(-1), ['setWhiteNoiseVolume', 30]);
  b.destroy();
});

test('accessory: events pulse sensors; temperature alerts from readings and push', () => {
  const { b, device, camera, controls, find } = makeBinding();

  device.emit('event', { name: 'crying', type: 3104, time: Date.now() });
  assert.equal(
    find(camera, 'crying').getCharacteristic(Characteristic.MotionDetected)
      .value,
    true,
  );
  assert.equal(
    find(camera, 'motion').getCharacteristic(Characteristic.MotionDetected)
      .value,
    false,
    'HKSV off: crying does not trip Motion',
  );
  const hot = find(controls, 'too-hot').getCharacteristic(
    Characteristic.OccupancyDetected,
  );

  device._set('temperatureF', 90);
  assert.equal(hot.value, 1);
  assert.equal(
    find(controls, 'temperature').getCharacteristic(
      Characteristic.CurrentTemperature,
    ).value,
    32.2,
  );
  device._set('temperatureF', 84);
  assert.equal(hot.value, 0);
  device.emit('event', { name: 'tempLow', type: 3299 });
  assert.equal(
    find(controls, 'too-cold').getCharacteristic(
      Characteristic.OccupancyDetected,
    ).value,
    1,
  );
  b.destroy();
});

test('accessory: temperature keeps the last good reading over sentinels', () => {
  const { b, device, controls, find } = makeBinding({
    state: { temperatureF: 0 },
  });
  const ch = find(controls, 'temperature').getCharacteristic(
    Characteristic.CurrentTemperature,
  );
  const cold = find(controls, 'too-cold').getCharacteristic(
    Characteristic.OccupancyDetected,
  );

  assert.equal(ch.get(), 0, 'HAP-safe value before the first reading');
  assert.equal(cold.get(), 0, 'raw 0 °F does not trip Too Cold');
  device._set('temperatureF', 73);
  assert.equal(ch.value, 22.8);
  device._set('temperatureF', 0);
  device._set('temperatureF', null);
  device._set('temperatureF', 500);
  assert.equal(ch.value, 22.8, 'no update pushed for unknown readings');
  assert.equal(ch.get(), 22.8, 'onGet returns the last good reading');
  assert.equal(cold.get(), 0);
  b.destroy();
});

test('accessory: offline → No Response; echo debounce', async () => {
  const { b, device, controls, find } = makeBinding();
  const tracking = find(controls, 'tracking').getCharacteristic(
    Characteristic.On,
  );

  tracking.set(true);
  device._set('tracking', false); // stale echo within the window
  assert.equal(tracking.value, true);
  await tick();
  device._set('online', false);
  b.offlineSince = Date.now() - 60_000;
  assert.throws(
    () => tracking.get(),
    (e) => e instanceof HapStatusError && e.hapStatus === -70402,
  );
  assert.throws(() => tracking.set(false), HapStatusError);
  device._set('online', true);
  assert.equal(typeof tracking.get(), 'boolean');
  b.destroy();
});

test('accessory: single-accessory mode and disabled extras', () => {
  const device = new FakeDevice();
  const camera = new FakeAccessory('Nursery');
  const b = new BabyMonitorAccessory({
    api: { hap },
    log: quietLog,
    device,
    camera,
    config: normalizeConfig({
      extras: { ptz: false, lullabies: 0, lullabyVolume: false },
    }),
    ffmpegPath: 'ffmpeg',
    audio: { codec: null, encoder: null },
  }).setup();
  const subs = camera.services.map((s) => s.subtype).filter(Boolean);

  assert.equal(
    b.config.companionAccessory,
    false,
    'single accessory by default',
  );
  assert.ok(subs.includes('e21-temperature'));
  assert.ok(
    !subs.some((s) => s.startsWith('e21-ptz') || s.startsWith('e21-lullaby')),
  );
  assert.equal(b.controller.options.streamingOptions.audio, undefined);
  b.destroy();
});

test('accessory: battery ChargingState follows state.charging (param 2111)', () => {
  const { b, device, controls, find } = makeBinding({
    state: { charging: false },
  });
  const ch = find(controls, 'battery').getCharacteristic(
    Characteristic.ChargingState,
  );

  assert.equal(ch.get(), 0, 'NOT_CHARGING');
  device._set('charging', true);
  assert.equal(ch.value, 1, 'CHARGING');
  device._set('charging', false);
  assert.equal(ch.value, 0, 'NOT_CHARGING');
  b.destroy();
});
