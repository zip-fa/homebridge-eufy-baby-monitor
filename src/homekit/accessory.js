// Portions adapted from homebridge-eufy (Apache-2.0): camera controls / operating mode, motion and
// battery adapters. See NOTICE.
//
// Binds one E21Device to HomeKit. Layout (see README / report):
//  * Camera accessory: camera (RTP + mic + speaker + optional HKSV), CameraOperatingMode, and the
//    event sensors Motion / Crying / Sound (MotionSensor, so Home notifications carry a snapshot and
//    HKSV can trigger).
//  * Controls: temperature, Too Hot / Too Cold, battery, pan/tilt, presets, lullabies, lullaby
//    volume, detection switches, camera on/off. They live on the camera accessory (so the Home app
//    shows them under the live view) unless `companionAccessory: true` moves them to a separate
//    bridged "Controls" accessory.

import { setupCamera, setupOperatingMode } from './camera.js';
import { PREFIX, RESOLUTIONS } from './constants.js';
import {
  presetLabel,
  reconcilePresets,
  setPreset,
  reconcileLullabies,
  setLullaby,
  renderLullabies,
  setupLullabyVolume,
} from './lists.js';
import { TempAlert, ExclusiveGroup, EchoGuard, hkName } from './logic.js';
import { setupBattery, setupTempAlerts, setupTemperature } from './sensors.js';

export { RESOLUTIONS };

const OFFLINE_GRACE = 30_000;
const PTZ_RESET = 1_000;

const PTZ_SWITCHES = [
  ['left', 'Pan Left'],
  ['right', 'Pan Right'],
  ['up', 'Tilt Up'],
  ['down', 'Tilt Down'],
];

export class BabyMonitorAccessory {
  /**
   * @param {{ api: any, log: any, device: any, config: any, camera: any, controls?: any,
   *   ffmpegPath: string, audio?: { codec: any, encoder: any } }} o
   *   `camera` / `controls` are PlatformAccessory instances (controls may equal camera).
   */
  constructor({
    api,
    log,
    device,
    config,
    camera,
    controls,
    ffmpegPath,
    audio,
  }) {
    this.api = api;
    this.hap = api.hap;
    this.log = log;
    this.device = device;
    this.config = config;
    this.camera = camera;
    this.controls = controls ?? camera;
    this.ffmpegPath = ffmpegPath;
    this.audio = audio ?? { codec: null, encoder: null };
    this.label = device.name;
    this.guard = new EchoGuard();
    this.tempAlert = new TempAlert();
    this.presetGroup = new ExclusiveGroup();
    this.lullabyGroup = new ExclusiveGroup();
    /** @type {Map<string, Function[]>} state key → updaters */
    this.updaters = new Map();
    this.used = new Set();
    this.timers = new Map();
    this.presetServices = new Map();
    this.lullabyServices = new Map();
    this.offlineSince = device.state.online ? 0 : Date.now();
    this.lastFailure = 0;
    /** @type {any} */ this.controller = null;
    /** @type {any} */ this.streaming = null;
    /** @type {any} */ this.recording = null;
    /** @type {any} */ this.opmode = null;
    /** @type {any} */ this.motion = null;
    /** @type {any} */ this.crying = null;
    /** @type {any} */ this.sound = null;
    /** @type {any} */ this.volumeBulb = null;
    /** @type {number | undefined} */ this.lastTrack = undefined;
    /** @type {(() => void) | null} */ this.renderTempAlerts = null;
    this._onState = (k, v) => this.onState(k, v);
    this._onEvent = (e) => this.onEvent(e);
  }

  // ================================================================== setup

  setup() {
    const x = this.config.extras;

    this.info(this.camera);

    if (this.controls !== this.camera) this.info(this.controls);

    // event sensors live on the camera accessory (snapshot in notifications, HKSV trigger)
    this.motion = this.sensor(this.camera, 'motion', 'Motion');

    if (x.cryingSensor)
      this.crying = this.sensor(this.camera, 'crying', 'Crying');

    if (x.soundSensor) this.sound = this.sensor(this.camera, 'sound', 'Sound');

    this.setupCamera();
    this.setupOperatingMode();
    this.setupControls(this.controls);
    this.prune();
    this.device.on('state', this._onState);
    this.device.on('event', this._onEvent);

    return this;
  }

  /** Everything on the companion "Controls" accessory (or the camera when it is disabled). */
  setupControls(c) {
    const x = this.config.extras;

    this.setupControlSensors(c);

    if (x.cameraSwitch) {
      this.boolSwitch(c, {
        subtype: 'camera',
        name: 'Camera',
        key: 'privacy',
        setter: (on) => this.device.setPrivacy(!on),
        invert: true,
      });
    }

    if (x.ptz)
      for (const [dir, name] of PTZ_SWITCHES) this.ptzSwitch(c, dir, name);

    if (x.detectionSwitches) this.setupDetectionSwitches(c);

    if (x.presets > 0) this.reconcilePresets(true);

    if (x.lullabies > 0) this.reconcileLullabies(true);

    if (x.lullabyVolume) this.setupLullabyVolume(c);

    if (this.controls !== this.camera) this.markPrimaryService();
  }

  setupControlSensors(c) {
    const x = this.config.extras;

    if (x.temperature) this.setupTemperature(c);

    if (x.tempAlerts) this.setupTempAlerts(c);

    if (x.battery) this.setupBattery(c);
  }

  /** The temperature sensor is the companion accessory's primary service. */
  markPrimaryService() {
    const primary = this.controls.getServiceById(
      this.hap.Service.TemperatureSensor,
      PREFIX + 'temperature',
    );

    if (primary) primary.setPrimaryService?.(true);
  }

  setupDetectionSwitches(c) {
    const d = this.device;

    this.boolSwitch(c, {
      subtype: 'tracking',
      name: 'Tracking',
      key: 'tracking',
      setter: (v) => d.setTracking(v),
    });
    this.boolSwitch(c, {
      subtype: 'cruise',
      name: 'Auto Cruise',
      key: 'cruise',
      setter: (v) => d.setCruise(v),
    });
    this.boolSwitch(c, {
      subtype: 'motion-detect',
      name: 'Motion Detection',
      key: 'motionDetection',
      setter: (v) => d.setMotionDetection(v),
    });
    this.boolSwitch(c, {
      subtype: 'sound-detect',
      name: 'Sound Detection',
      key: 'soundDetection',
      setter: (v) => d.setSoundDetection(v),
    });
    this.boolSwitch(c, {
      subtype: 'cry-detect',
      name: 'Cry Detection',
      key: 'cryDetection',
      setter: (v) => d.setCryDetection(v),
    });
  }

  destroy() {
    this.device.off('state', this._onState);
    this.device.off('event', this._onEvent);
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.streaming?.stopAll('shutdown');
    this.recording?.stop();
  }

  // ================================================================== helpers

  get C() {
    return this.hap.Characteristic;
  }

  info(acc) {
    const C = this.C;
    const svc = acc.getService(this.hap.Service.AccessoryInformation);

    svc
      ?.setCharacteristic(C.Manufacturer, 'eufy')
      .setCharacteristic(C.Model, this.device.info?.model || 'T8354')
      .setCharacteristic(
        C.SerialNumber,
        this.device.sn + (acc === this.camera ? '' : '-C'),
      )
      .setCharacteristic(
        C.FirmwareRevision,
        String(this.device.info?.firmware || '1.0.0').replaceAll(
          /[^\d.]/g,
          '',
        ) || '1.0.0',
      );
  }

  /** Get or create a service by subtype; set Name + ConfiguredName on creation only (user renames stick). */
  service(acc, Type, subtype, name) {
    const C = this.C;
    const sub = PREFIX + subtype;
    const display = hkName(name);
    let s = acc.getServiceById(Type, sub);

    if (!s) {
      s = acc.addService(Type, display, sub);
      s.addOptionalCharacteristic?.(C.ConfiguredName);
      s.setCharacteristic(C.ConfiguredName, display);
    } else if (!s.testCharacteristic?.(C.ConfiguredName)) {
      s.addOptionalCharacteristic?.(C.ConfiguredName);
      s.setCharacteristic(C.ConfiguredName, display);
    }

    s.setCharacteristic(C.Name, display);
    this.used.add(s);

    return s;
  }

  /** Remove our own services from cached accessories that are no longer configured. */
  prune() {
    for (const acc of new Set([this.camera, this.controls])) {
      const stale = acc.services.filter(
        (s) =>
          typeof s.subtype === 'string' &&
          s.subtype.startsWith(PREFIX) &&
          !this.used.has(s),
      );

      for (const s of stale) {
        this.log.debug(
          `[${this.label}] removing stale service ${s.displayName ?? s.subtype}`,
        );
        acc.removeService(s);
      }
    }
  }

  on(key, fn) {
    if (!this.updaters.has(key)) this.updaters.set(key, []);
    this.updaters.get(key).push(fn);
  }

  isOffline() {
    if (this.device.state.online) return false;

    if (!this.config.keepConnected)
      return !!this.lastFailure && Date.now() - this.lastFailure < 60_000;

    return (
      !!this.offlineSince && Date.now() - this.offlineSince > OFFLINE_GRACE
    );
  }

  noResponse() {
    return new this.hap.HapStatusError(
      this.hap.HAPStatus?.SERVICE_COMMUNICATION_FAILURE ?? -70402,
    );
  }

  /**
   * Register a HomeKit write handler that logs the request (debug) and a synchronous failure such as
   * No Response (warn). Asynchronous device failures are reported by `run`.
   * @param {any} ch  characteristic
   * @param {(value: any, context?: any, connection?: any) => any} fn
   */
  handleSet(ch, fn) {
    const name = ch.displayName ?? ch.name ?? 'characteristic';

    ch.onSet((value, ...rest) => {
      this.log.debug(
        `[${this.label}] HomeKit set ${name} = ${JSON.stringify(value)}`,
      );
      try {
        return fn(value, ...rest);
      } catch (e) {
        this.log.warn(
          `[${this.label}] HomeKit set ${name} = ${JSON.stringify(value)} failed: ${e?.message ?? e}`,
        );
        throw e;
      }
    });

    return ch;
  }

  /** Wrap a getter: serve cached state, never touch the network; "No Response" when offline. */
  getter(fn) {
    return () => {
      if (this.isOffline()) throw this.noResponse();

      return fn();
    };
  }

  /**
   * Fire-and-forget device write: HomeKit gets an immediate answer, the command runs in the background,
   * a failure reverts the tile. Throws No Response when the camera is known offline.
   */
  run(key, value, action, revert) {
    if (this.isOffline()) throw this.noResponse();

    if (key) this.guard.wrote(key, value);
    Promise.resolve()
      .then(action)
      .then(
        () => {
          this.lastFailure = 0;
        },
        (e) => {
          this.lastFailure = Date.now();

          if (key) this.guard.clear(key);
          this.log.warn(
            `[${this.label}] ${key ?? 'command'} failed: ${e?.message ?? e}`,
          );
          try {
            revert?.();
          } catch {
            /* ignore */
          }
        },
      );
  }

  /** Bind a boolean switch to a state key + setter. */
  /**
   * @param {any} acc
   * @param {{ subtype: string, name: string, key: string, setter: (on: boolean) => any, invert?: boolean }} o
   */
  boolSwitch(acc, { subtype, name, key, setter, invert = false }) {
    const C = this.C;
    const s = this.service(acc, this.hap.Service.Switch, subtype, name);
    const read = () =>
      invert ? !this.device.state[key] : !!this.device.state[key];
    const ch = s.getCharacteristic(C.On);

    ch.onGet(this.getter(read));
    this.handleSet(ch, (v) => {
      const want = !!v;
      const dev = invert ? !want : want;

      this.run(
        key,
        dev,
        () => setter(want),
        () => ch.updateValue(read()),
      );
    });
    this.on(key, () => ch.updateValue(read()));

    return s;
  }

  sensor(acc, subtype, name) {
    const C = this.C;
    const s = this.service(acc, this.hap.Service.MotionSensor, subtype, name);

    s.getCharacteristic(C.MotionDetected).onGet(() =>
      this.timers.has(`sensor:${subtype}`),
    );
    s.updateCharacteristic(C.MotionDetected, false);

    return s;
  }

  /** Pulse an event sensor; it resets after `sensorResetSeconds` (re-triggers extend it). */
  pulse(service, id) {
    if (!service) return;
    const C = this.C;
    const k = `sensor:${id}`;

    clearTimeout(this.timers.get(k));

    if (!this.timers.has(k))
      service.updateCharacteristic(C.MotionDetected, true);
    this.timers.set(
      k,
      setTimeout(() => {
        this.timers.delete(k);
        service.updateCharacteristic(C.MotionDetected, false);
      }, this.config.sensorResetSeconds * 1000),
    );
  }

  // ================================================================== camera

  setupCamera() {
    setupCamera(this);
  }

  setupOperatingMode() {
    setupOperatingMode(this);
  }

  // ================================================================== sensors

  setupTemperature(acc) {
    setupTemperature(this, acc);
  }

  setupTempAlerts(acc) {
    setupTempAlerts(this, acc);
  }

  setupBattery(acc) {
    setupBattery(this, acc);
  }

  // ================================================================== PTZ / presets

  ptzSwitch(acc, dir, name) {
    const C = this.C;
    const s = this.service(acc, this.hap.Service.Switch, `ptz-${dir}`, name);
    const ch = s.getCharacteristic(C.On);

    ch.onGet(this.getter(() => this.timers.has(`ptz:${dir}`)));
    this.handleSet(ch, (v) => {
      if (!v) return;
      this.run(null, null, () => this.device.rotate(dir));
      this.clearPresetSelection();
      clearTimeout(this.timers.get(`ptz:${dir}`));
      this.timers.set(
        `ptz:${dir}`,
        setTimeout(() => {
          this.timers.delete(`ptz:${dir}`);
          ch.updateValue(false);
        }, PTZ_RESET),
      );
    });
  }

  clearPresetSelection() {
    const was = this.presetGroup.clear();

    if (was !== null)
      this.presetServices.get(was)?.updateCharacteristic(this.C.On, false);
  }

  /** Display label for a preset slot (1-based for humans). */
  presetLabel(index, all) {
    return presetLabel(index, all);
  }

  /**
   * Add/remove preset switches to match enabled camera presets (capped by config). `initial` keeps cached
   * switches until the camera reports its list (avoids churn at startup).
   */
  reconcilePresets(initial = false) {
    reconcilePresets(this, initial);
  }

  setPreset(i, on) {
    setPreset(this, i, on);
  }

  // ================================================================== lullabies

  reconcileLullabies(initial = false) {
    reconcileLullabies(this, initial);
  }

  setLullaby(i, on) {
    setLullaby(this, i, on);
  }

  renderLullabies() {
    renderLullabies(this);
  }

  setupLullabyVolume(acc) {
    setupLullabyVolume(this, acc);
  }

  // ================================================================== device → HomeKit

  onState(key, value) {
    if (key === 'online') {
      this.onOnline(value);

      return;
    }

    if (
      !this.guard.accept(
        key,
        key === 'whiteNoise' ? (value?.index ?? 0) : value,
      )
    ) {
      this.log.debug(
        `[${this.label}] ignoring echo ${key}=${JSON.stringify(value)}`,
      );

      return;
    }

    const handlers = this.stateHandlers;
    const special = Object.hasOwn(handlers, key) ? handlers[key] : null;

    if (special) {
      special(value);

      return;
    }

    if (key === 'cruise' && value) this.clearPresetSelection();
    this.runUpdaters(key, value);
  }

  onOnline(value) {
    this.offlineSince = value ? 0 : Date.now();

    if (!value) return;
    this.lastFailure = 0;
    this.refreshAll();
  }

  /** State keys that are rendered by dedicated handlers instead of per-key updaters. */
  get stateHandlers() {
    return {
      presets: () => {
        if (!(this.config.extras.presets > 0)) return;
        this.reconcilePresets();
        this.prune();
      },
      lullabies: () => {
        if (!(this.config.extras.lullabies > 0)) return;
        this.reconcileLullabies();
        this.prune();
      },
      whiteNoise: (value) => {
        if (value?.index) this.lastTrack = value.index;
        this.renderLullabies();
      },
    };
  }

  runUpdaters(key, value) {
    for (const fn of this.updaters.get(key) ?? []) {
      try {
        fn(value);
      } catch (e) {
        this.log.debug(`update ${key}: ${e.message}`);
      }
    }
  }

  refreshAll() {
    for (const [key, fns] of this.updaters)
      for (const fn of fns) {
        try {
          fn(this.device.state[key]);
        } catch {
          /* ignore */
        }
      }

    this.renderLullabies();
  }

  onEvent({ name }) {
    const trig = this.config.hksv ? this.config.hksvTriggers : ['motion'];

    switch (name) {
      case 'motion':
        this.pulse(this.motion, 'motion');
        break;
      case 'crying':
        this.pulse(this.crying, 'crying');

        if (trig.includes('crying')) this.pulse(this.motion, 'motion');
        break;
      case 'sound':
        this.pulse(this.sound, 'sound');

        if (trig.includes('sound')) this.pulse(this.motion, 'motion');
        break;
      case 'tempHigh':
      case 'tempLow':
        this.tempAlert.event(name);
        this.renderTempAlerts?.();
        break;
      default:
        this.log.debug(`[${this.label}] event ${name}`);
    }
  }
}
