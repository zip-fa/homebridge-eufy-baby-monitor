import { maskSerial } from '../util/log.js';
// Pure helpers for the HomeKit layer (no HAP, no network) — unit-tested in test/homekit.test.js.

/** °F → °C rounded to 0.1, clamped to HAP CurrentTemperature range (-270..100). */
export function fToC(f) {
  if (f === null || f === undefined || !Number.isFinite(Number(f))) return null;
  const c = Math.round((((Number(f) - 32) * 5) / 9) * 10) / 10;

  return Math.max(-270, Math.min(100, c));
}

/** Plausible nursery range for a camera reading, °F. Outside it (or 0) the reading is a sentinel. */
export const TEMP_VALID_MIN_F = 14;
export const TEMP_VALID_MAX_F = 122;

/**
 * A camera temperature reading in °F, or null when it is unknown: null, 0 (the camera's "no reading"),
 * non-numeric, or outside {@link TEMP_VALID_MIN_F}..{@link TEMP_VALID_MAX_F}.
 * @param {unknown} f
 * @returns {number|null}
 */
export function validTempF(f) {
  if (f === null || f === undefined || f === '') return null;
  const n = Number(f);

  if (!Number.isFinite(n) || n === 0) return null;

  return n >= TEMP_VALID_MIN_F && n <= TEMP_VALID_MAX_F ? n : null;
}

/** HomeKitCameraActive (1 = on) ⇄ E21 privacy (true = camera off). */
export const privacyToCameraActive = (privacy) => (privacy ? 0 : 1);
export const cameraActiveToPrivacy = (active) => Number(active) !== 1;

/** CameraOperatingModeIndicator (1 = enabled) ⇄ LED. */
export const ledToIndicator = (led) => (led ? 1 : 0);
export const indicatorToLed = (v) => Number(v) === 1 || v === true;

/**
 * Local "too hot" / "too cold" state from the camera's thresholds (°F), with 1 °F hysteresis so the
 * sensor does not flap around the threshold. Push events 3298/3299 latch the alert until a temperature
 * reading clears it (or `latchMs` passes without readings).
 */
export class TempAlert {
  constructor({
    hysteresisF = 1,
    latchMs = 10 * 60_000,
    now = () => Date.now(),
  } = {}) {
    this.hysteresisF = hysteresisF;
    this.latchMs = latchMs;
    this.now = now;
    this.hot = false;
    this.cold = false;
    this._pushHotAt = null;
    this._pushColdAt = null;
  }

  /**
   * @param {{ temperatureF: number|null, tempAlarmMin: number|null, tempAlarmMax: number|null }} s
   * @returns {{ hot: boolean, cold: boolean }}
   */
  update({ temperatureF, tempAlarmMin, tempAlarmMax }) {
    const t = validTempF(temperatureF);
    const now = this.now();

    if (t !== null) {
      this._updateHot(t, tempAlarmMax, now);
      this._updateCold(t, tempAlarmMin, now);
    } else {
      this._expireLatches(now);
    }

    return { hot: this.hot, cold: this.cold };
  }

  /** @param {number|null} at */
  _latchExpired(at, now) {
    return at !== null && now - at > this.latchMs;
  }

  /** @param {number} t @param {number|null} max */
  _updateHot(t, max, now) {
    if (max == null) {
      if (this._latchExpired(this._pushHotAt, now)) this.hot = false;

      return;
    }

    if (t >= max) this.hot = true;
    else if (t <= max - this.hysteresisF) this.hot = false;

    if (!this.hot) this._pushHotAt = null;
  }

  /** @param {number} t @param {number|null} min */
  _updateCold(t, min, now) {
    if (min == null) {
      if (this._latchExpired(this._pushColdAt, now)) this.cold = false;

      return;
    }

    if (t <= min) this.cold = true;
    else if (t >= min + this.hysteresisF) this.cold = false;

    if (!this.cold) this._pushColdAt = null;
  }

  _expireLatches(now) {
    if (this._latchExpired(this._pushHotAt, now)) {
      this.hot = false;
      this._pushHotAt = null;
    }

    if (this._latchExpired(this._pushColdAt, now)) {
      this.cold = false;
      this._pushColdAt = null;
    }
  }

  /** Push event from the camera ('tempHigh' / 'tempLow'). */
  event(name) {
    if (name === 'tempHigh') {
      this.hot = true;
      this.cold = false;
      this._pushHotAt = this.now();
    }

    if (name === 'tempLow') {
      this.cold = true;
      this.hot = false;
      this._pushColdAt = this.now();
    }

    return { hot: this.hot, cold: this.cold };
  }
}

/**
 * Radio-group of switches: at most one member on. Pure state; the accessory layer renders it.
 */
export class ExclusiveGroup {
  constructor() {
    this.active = null;
  }
  /** Turn member `id` on → returns ids that must be turned off. */
  select(id) {
    const off = this.active !== null && this.active !== id ? [this.active] : [];

    this.active = id;

    return off;
  }
  /** Turn member `id` off. Returns true if it was the active one (so the device action should run). */
  deselect(id) {
    if (this.active !== id) return false;
    this.active = null;

    return true;
  }
  clear() {
    const was = this.active;

    this.active = null;

    return was;
  }
  isOn(id) {
    return this.active === id;
  }
}

/**
 * Ignore device echoes that contradict a HomeKit write for a short window, so a stale notify or a
 * cloud param refresh arriving just after a write does not bounce the tile back.
 */
export class EchoGuard {
  constructor({ windowMs = 3000, now = () => Date.now() } = {}) {
    this.windowMs = windowMs;
    this.now = now;
    /** @type {Map<string, { value: any, until: number }>} */
    this.pending = new Map();
  }
  wrote(key, value) {
    this.pending.set(key, { value, until: this.now() + this.windowMs });
  }
  clear(key) {
    this.pending.delete(key);
  }
  /** Should a device-reported value for `key` be applied to HomeKit? */
  accept(key, value) {
    const p = this.pending.get(key);

    if (!p) return true;

    if (this.now() > p.until) {
      this.pending.delete(key);

      return true;
    }

    if (sameValue(p.value, value)) {
      this.pending.delete(key);

      return true;
    }

    return false;
  }
}

function sameValue(a, b) {
  if (typeof a === 'object' || typeof b === 'object')
    return JSON.stringify(a) === JSON.stringify(b);

  return a === b;
}

/** Friendly sanitised HomeKit name (letters, digits, spaces, apostrophes; must start/end alphanumeric). */
export function hkName(s, fallback = 'Item') {
  const clean = String(s ?? '')
    .replaceAll(/[^\p{L}\p{N} ']/gu, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim()
    .replaceAll(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

  return clean.slice(0, 64) || fallback;
}

/** Mask a serial for logs (never log full serials at info level). */
export const maskSn = maskSerial;

function clampNum(v, d, lo, hi) {
  const n = Number(v);

  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d;
}

const ENCODERS = new Set([
  'libx264',
  'h264_videotoolbox',
  'h264_vaapi',
  'copy',
]);
const AUDIO_MODES = new Set(['auto', 'aac-eld', 'opus', 'none']);

function normalizeVideo(video) {
  return {
    maxBitrate: clampNum(video.maxBitrate, 2000, 100, 20000),
    encoder: ENCODERS.has(video.encoder) ? video.encoder : 'libx264',
    vaapiDevice: video.vaapiDevice || '/dev/dri/renderD128',
    audio: AUDIO_MODES.has(video.audio) ? video.audio : 'auto',
    twoWayAudio: video.twoWayAudio !== false,
    fullQuality: video.fullQuality !== false,
  };
}

function normalizeExtras(extras) {
  return {
    presets: clampNum(extras.presets, 4, 0, 10),
    lullabies: clampNum(extras.lullabies, 5, 0, 10),
    lullabyVolume: extras.lullabyVolume !== false,
    ptz: extras.ptz !== false,
    detectionSwitches: extras.detectionSwitches !== false,
    cameraSwitch: extras.cameraSwitch !== false,
    cryingSensor: extras.cryingSensor !== false,
    soundSensor: extras.soundSensor !== false,
    temperature: extras.temperature !== false,
    tempAlerts: extras.tempAlerts !== false,
    battery: extras.battery !== false,
  };
}

function normalizeSerials(serials) {
  return Array.isArray(serials)
    ? serials.map((s) => String(s).trim()).filter(Boolean)
    : [];
}

/** Normalise plugin config with defaults. */
export function normalizeConfig(c = {}) {
  return {
    name: c.name || 'Eufy Baby Monitor',
    email: c.email ?? '',
    password: c.password ?? '',
    country: (c.country || 'US').toUpperCase(),
    ffmpegPath: c.ffmpegPath || 'ffmpeg',
    serials: normalizeSerials(c.serials),
    keepConnected: c.keepConnected !== false,
    push: c.push !== false,
    unbridgeCamera: c.unbridgeCamera === true,
    companionAccessory: c.companionAccessory === true,
    debugFfmpeg: c.debugFfmpeg === true,
    video: normalizeVideo(c.video ?? {}),
    hksv: c.hksv === true,
    hksvTriggers: Array.isArray(c.hksvTriggers)
      ? c.hksvTriggers
      : ['motion', 'crying', 'sound'],
    extras: normalizeExtras(c.extras ?? {}),
    sensorResetSeconds: clampNum(c.sensorResetSeconds, 30, 5, 600),
    debug: c.debug === true,
    eventLog: c.eventLog === true,
    devices: normalizeDevices(c.devices),
  };
}

const optBool = (v) => (typeof v === 'boolean' ? v : undefined);
const plainObject = (v) =>
  v && typeof v === 'object' && !Array.isArray(v) ? v : {};

/**
 * Per-device entries (`devices: [{ serial, enabled, name, keepConnected, hksv, extras, video }]`).
 * Unset fields stay undefined so the global options apply.
 */
function normalizeDevices(devices) {
  if (!Array.isArray(devices)) return [];

  return devices
    .filter((d) => d && typeof d === 'object' && String(d.serial ?? '').trim())
    .map((d) => ({
      serial: String(d.serial).trim(),
      enabled: d.enabled !== false,
      name: String(d.name ?? '').trim(),
      keepConnected: optBool(d.keepConnected),
      hksv: optBool(d.hksv),
      extras: plainObject(d.extras),
      video: plainObject(d.video),
    }));
}

/** The `devices[]` entry for a serial, if any. */
export function deviceEntry(cfg, sn) {
  return cfg.devices.find((d) => d.serial === sn);
}

/**
 * Which cloud devices to expose: a `devices[]` entry decides (enabled or not); otherwise the legacy
 * `serials` allow-list, otherwise every E21 (T8354).
 */
export function selectDevices(cfg, list) {
  const allow = new Set(cfg.serials);

  return list.filter((d) => {
    const entry = deviceEntry(cfg, d.sn);

    if (entry) return entry.enabled;

    return allow.size ? allow.has(d.sn) : /T8354/i.test(String(d.model ?? ''));
  });
}

/** The global config with one device's overrides applied (same shape as normalizeConfig's). */
export function resolveDeviceConfig(cfg, sn) {
  const d = deviceEntry(cfg, sn);

  if (!d) return { ...cfg, displayName: '' };

  return {
    ...cfg,
    displayName: d.name,
    keepConnected: d.keepConnected ?? cfg.keepConnected,
    hksv: d.hksv ?? cfg.hksv,
    extras: normalizeExtras({ ...cfg.extras, ...d.extras }),
    video: normalizeVideo({ ...cfg.video, ...d.video }),
  };
}
