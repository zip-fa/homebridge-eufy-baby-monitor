import { EventEmitter } from 'node:events';

import { startLive, startTalkback } from '../media/index.js';
import { P2PSession } from '../p2p/index.js';
import { maskSerial } from '../util/log.js';

import {
  CMD,
  NOTIFY,
  EVENTS,
  EVENT_LABELS,
  ROTATE,
  PARAM_STATE,
} from './commands.js';
import {
  applySetting,
  listSettings,
  reconcileParam,
  setValue,
} from './device-settings.js';
import { clamp, lanIpOf, paramScalar, parseJson } from './params.js';
import { SETTINGS, settingsForParam } from './settings.js';

export { CMD, NOTIFY, EVENTS, ROTATE } from './commands.js';
export const E21 = { CMD, NOTIFY, EVENTS, ROTATE };

const RECONNECT_MIN = 2_000;
const RECONNECT_MAX = 60_000;
const IDLE_CLOSE = 60_000;
/** Inbound P2P command carrying a device params list. */
const P2P_PARAMS = 1103;

/** Settings whose value mirrors a state key (state key → entry), kept in step by `_set`. */
const STATE_SETTINGS = new Map(
  SETTINGS.filter((e) => e.state?.from).map((e) => [e.state.key, e]),
);

/**
 * 1351 notify handlers by `cmd` (strict-equality lookup, as the former switch).
 * @type {Map<number, (dev: E21Device, p: any) => void>}
 */
const NOTIFY_HANDLERS = new Map([
  [
    NOTIFY.TEMPERATURE,
    (dev, p) => {
      if (p.value != null) dev._set('temperatureF', Number(p.value));
    },
  ],
  [
    NOTIFY.BATTERY,
    (dev, p) => {
      if (p.value != null) dev._set('battery', Number(p.value));
    },
  ],
  [
    NOTIFY.CAMERA_ON,
    (dev, p) => {
      if (p.param_value != null)
        dev._set('privacy', Number(p.param_value) === 0);
    },
  ],
  [
    NOTIFY.VIEWERS,
    (dev, p) => {
      if (p.num != null) dev._set('liveViewers', Number(p.num));
    },
  ],
  [
    NOTIFY.PRESETS,
    (dev, p) => {
      if (!Array.isArray(p.points)) return;
      dev._set(
        'presets',
        p.points.map((x) => ({
          index: Number(x.index),
          enabled: !!x.enable,
          isDefault: !!x.isdefault,
        })),
      );
      dev._presetWaiter?.();
    },
  ],
  [
    NOTIFY.LULLABY,
    (dev, p) => {
      const index = Number(p.index ?? 0);

      // On stop (index 0) the camera sends uninitialised bytes as the name: ignore it.
      dev._set('whiteNoise', {
        index,
        name: index === 0 ? '' : String(p.name ?? ''),
        mode: Number(p.mode ?? 1),
        remaining: Number(p.remaining_time ?? 0),
      });
    },
  ],
]);

/**
 * High-level facade for one eufy Baby Monitor E21 (T8354). Owns the P2P session, keeps a state
 * model fed by notifies and cloud params, and exposes typed setters. See docs/CONTRACTS.md.
 */
export class E21Device extends EventEmitter {
  /**
   * @param {{ cloud: any, info: any, log?: any, keepConnected?: boolean, sessionFactory?: (station:any)=>any,
   *           eventLog?: import('../util/log.js').EventLog }} opts
   */
  constructor({
    cloud,
    info,
    log = console,
    keepConnected = true,
    sessionFactory,
    eventLog,
  }) {
    super();
    this.cloud = cloud;
    this.info = info;
    this.sn = info.sn;
    this.name = info.name;
    this.log = log;
    this.eventLog = eventLog;
    /** log prefix: the device name, else the masked serial (never the full serial) */
    this.tag = `[${info.name || maskSerial(info.sn)}]`;
    this.keepConnected = keepConnected;
    this.sessionFactory =
      sessionFactory ??
      ((station) =>
        new P2PSession({
          station,
          cloud,
          log,
          eventLog,
          lanIp: lanIpOf(this.info),
        }));
    /** @type {any} */ this.session = null;
    this._connecting = null;
    this._stopped = true;
    this._backoff = RECONNECT_MIN;
    this._reconnectTimer = null;
    this._idleTimer = null;
    this._live = null;
    this._liveRefs = 0;
    this.state = {
      online: false,
      privacy: false,
      led: true,
      nightVision: true,
      mic: true,
      speaker: true,
      speakerVolume: 80,
      tracking: false,
      cruise: false,
      motionDetection: false,
      soundDetection: false,
      cryDetection: false,
      temperatureF: null,
      tempAlarmMin: null,
      tempAlarmMax: null,
      tempUnit: 1,
      tempMonitor: true,
      battery: null,
      charging: null,
      powerSource: null,
      powerCharge: null,
      rotateSpeed: null,
      flip: null,
      whiteNoise: { index: 0, name: '', mode: 1, remaining: 0 },
      whiteNoiseVolume: 50,
      whiteNoiseTimer: 900,
      presets: [],
      liveViewers: 0,
      lullabies: [],
    };
    /** raw cloud param / notify payload by param id, for settings that read it */
    this._params = {};
    /** current settings-table values by key (null/absent = unknown) */
    this._values = {};
    this.applyParams(info.params ?? {});
  }

  // ---------------------------------------------------------------- lifecycle

  async start() {
    this._stopped = false;

    if (this.keepConnected)
      await this.connect().catch((e) => this._scheduleReconnect(e));
  }

  stop() {
    this._stopped = true;
    clearTimeout(this._reconnectTimer);
    clearTimeout(this._idleTimer);
    this._live?.stop();
    this._live = null;
    this.session?.close();
    this.session = null;
    this._set('online', false);
  }

  /** Ensure a connected session (shared by every caller). */
  async connect() {
    if (this.session?.connected) return this.session;

    if (this._connecting) return this._connecting;
    this._connecting = (async () => {
      const station = await this.cloud.getStation(this.sn);
      const s = this.sessionFactory(station);

      s.on('notify', (n) => this._onNotify(n));
      s.on('message', (m) => this._onMessage(m));
      s.on('close', (err) => this._onClose(s, err));
      await s.connect();
      this.session = s;
      this._backoff = RECONNECT_MIN;
      this._set('online', true);
      this.refreshPresets().catch((e) =>
        this.log.debug(`${this.tag} preset query: ${e.message}`),
      );

      return s;
    })().finally(() => {
      this._connecting = null;
    });

    return this._connecting;
  }

  _onClose(s, err) {
    if (this.session !== s) return;
    this.session = null;
    this._live = null;
    this._liveRefs = 0;
    this._set('online', false);

    if (err) this.log.warn(`${this.tag} P2P closed: ${err.message ?? err}`);

    if (!this._stopped && this.keepConnected) this._scheduleReconnect(err);
  }

  _scheduleReconnect(err) {
    if (this._stopped) return;

    if (err)
      this.log.debug(
        `${this.tag} reconnect in ${this._backoff} ms (${err.message ?? err})`,
      );
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = setTimeout(() => {
      this.connect().catch((e) => this._scheduleReconnect(e));
    }, this._backoff);
    this._backoff = Math.min(this._backoff * 2, RECONNECT_MAX);
  }

  /** When not keepConnected, close the session after a quiet period. */
  _touch() {
    if (this.keepConnected) return;
    clearTimeout(this._idleTimer);
    this._idleTimer = setTimeout(() => {
      if (this._liveRefs > 0) return this._touch();
      this.session?.close();
    }, IDLE_CLOSE);
  }

  async _s() {
    const s = await this.connect();

    this._touch();

    return s;
  }

  // ---------------------------------------------------------------- state

  _set(key, value) {
    const prev = this.state[key];

    if (typeof value !== 'object' && prev === value) return;
    this.state[key] = value;
    this.log.debug(`${this.tag} state ${key} = ${JSON.stringify(value)}`);
    this.eventLog?.write('state', { key, value });
    this.emit('state', key, value, this.state);
    const e = STATE_SETTINGS.get(key);

    if (e) this._setValue(e.key, e.state.from(value));
  }

  /** @param {string} key @param {unknown} value */
  _setValue(key, value) {
    setValue(this, key, value);
  }

  /** Store a raw param / notify payload and update the settings that read it. */
  _reconcile(id, raw) {
    reconcileParam(this, id, raw);
  }

  /** Seed/refresh state from a cloud params map `{ [paramId]: string }`. */
  applyParams(params) {
    for (const [id, raw] of Object.entries(params)) {
      if (id === String(CMD.LULLABY_LIST)) this._applyLullabyList(raw);
      else this._applyParam(id, raw);
      this._reconcile(id, raw);
    }
  }

  /** @param {string} raw */
  _applyLullabyList(raw) {
    const list = parseJson(raw)?.list;

    if (Array.isArray(list))
      this._set(
        'lullabies',
        list.map((t) => ({ index: Number(t.index), name: String(t.name) })),
      );
  }

  /** @param {string} id @param {string} raw */
  _applyParam(id, raw) {
    const map = PARAM_STATE[id];

    if (!map) return;
    const scalar = paramScalar(raw);

    if (scalar === undefined || scalar === null || scalar === '') return;
    this._set(map[0], map[1](scalar));
  }

  /**
   * Periodic P2P 1103 (about every 6 min): `{main_sw_version, params: [{param_type, param_value}]}`,
   * the same params as the cloud list. The only place a cable plug/unplug (2111) shows up live.
   * @param {{ commandId: number, json?: any }} m
   */
  _onMessage(m) {
    const list = m.commandId === P2P_PARAMS ? m.json?.params : undefined;

    if (!Array.isArray(list)) return;
    const params = Object.fromEntries(
      list
        .filter((p) => p?.param_type !== undefined)
        .map((p) => [String(p.param_type), p.param_value]),
    );

    this.eventLog?.write('p2p.params', params);
    this.applyParams(params);
  }

  _onNotify({ cmd, payload }) {
    const p = payload ?? {};
    const handler = NOTIFY_HANDLERS.get(cmd);

    if (handler) handler(this, p);
    else if (EVENTS[cmd]) this._emitEvent(Number(cmd), p);
    else if (settingsForParam(cmd).length) {
      this.log.debug(`${this.tag} setting notify ${cmd} ${JSON.stringify(p)}`);
      this._reconcile(cmd, p);
    } else if (!NOTIFY.NOISE.includes(cmd)) {
      this.log.debug(`${this.tag} notify ${cmd} ${JSON.stringify(p)}`);
      this.eventLog?.write('notify.unknown', { cmd, payload: p });
    }
  }

  _emitEvent(type, raw = {}) {
    this._publishEvent({
      name: EVENTS[type] ?? `event${type}`,
      type,
      time: Date.now(),
      raw,
    });
  }

  /** Log, record and emit one device event. @param {{name: string, type: number, time: number, raw: any}} ev */
  _publishEvent(ev) {
    this.log.info(`${this.tag} ${EVENT_LABELS[ev.name] ?? `Event ${ev.name}`}`);
    this.eventLog?.write('event', ev);
    this.emit('event', ev);
  }

  /** Feed a push event (from EufyPush) that belongs to this device. */
  handlePush(ev) {
    if (ev.sn && ev.sn !== this.sn) return;
    this.eventLog?.write('push', ev);
    this._publishEvent({
      name: ev.name,
      type: ev.type,
      time: ev.time ?? Date.now(),
      raw: ev.raw,
    });
  }

  // ---------------------------------------------------------------- PTZ

  async rotate(direction) {
    const rotate_type = ROTATE[direction];

    if (!rotate_type) throw new Error(`bad direction ${direction}`);
    await (
      await this._s()
    ).sendJson(CMD.ROTATE, { cmd_type: 1, rotate_type, zoom: 1, ivalue: -1 });
  }

  async presetSave(i) {
    const s = await this._s();

    await s.sendJson(CMD.PRESET_PIC, { value: i });
    await s.sendJson(CMD.PRESET_SAVE, { settingstate: 0, value: i });
    await this.refreshPresets().catch(() => {});
  }

  async presetGoto(i) {
    await (await this._s()).sendJson(CMD.PRESET_GOTO, { value: i });
  }

  async presetDelete(i) {
    await (await this._s()).sendJson(CMD.PRESET_DELETE, { value: i });
    await this.refreshPresets().catch(() => {});
  }

  /** Query preset slots; resolves when the 6034 notify arrives (or after 5 s). */
  async refreshPresets() {
    const s = await this._s();
    const got = new Promise((resolve) => {
      const t = setTimeout(resolve, 5000);

      this._presetWaiter = () => {
        clearTimeout(t);
        this._presetWaiter = null;
        resolve();
      };
    });

    await s.sendJson(CMD.PRESET_QUERY, {});
    await got;

    return this.state.presets;
  }

  // ---------------------------------------------------------------- settings

  /** Every settings-table entry with its current value (null when not known yet). */
  getSettings() {
    return listSettings(this);
  }

  /**
   * Validate and send one setting (see src/e21/settings.js); state follows once the camera
   * accepts it, and the next cloud refresh or notify reconciles it.
   * @param {string} key @param {unknown} value
   * @returns {Promise<{ key: string, value: unknown, code: number|null }>}
   */
  setSetting(key, value) {
    return applySetting(this, key, value);
  }

  /** Stop the shared live stream (privacy on). */
  _dropLive() {
    this._live?.stop();
    this._live = null;
    this._liveRefs = 0;
  }

  async setPrivacy(on) {
    await this.setSetting('cameraOn', !on);
  }

  /** Status light: 1700/6014 {value: 1|0} (live-verified). */
  async setLed(on) {
    await this.setSetting('led', !!on);
  }
  /** Pan/tilt speed, 1 (slow) .. 5 (fast). @param {number} n */
  async setRotateSpeed(n) {
    await this.setSetting('rotateSpeed', n);
  }
  async setTracking(on) {
    await this.setSetting('tracking', !!on);
  }
  async setCruise(on) {
    await this.setSetting('cruise', !!on);
  }
  async setMotionDetection(on) {
    await this.setSetting('motionDetection', !!on);
  }
  async setSoundDetection(on) {
    await this.setSetting('soundDetection', !!on);
  }
  /** Crying notifications: one bit of the 6027 mask; the whole mask is sent. */
  async setCryDetection(on) {
    await this.setSetting('notifyCrying', !!on);
  }
  async setNightVision(on) {
    await this.setSetting('nightVision', !!on);
  }
  async setMic(on) {
    await this.setSetting('mic', !!on);
  }
  async setSpeaker(on) {
    await this.setSetting('speaker', !!on);
  }
  /** Image flip (direct param 1207). @param {boolean} on */
  async setFlip(on) {
    await this.setSetting('flip', !!on);
  }
  async setSpeakerVolume(v) {
    await this.setSetting('speakerVolume', clamp(v));
  }

  /** Temperature alarm thresholds in °F (camera's native unit). */
  async setTempAlarm({ min, max }) {
    if (max != null) await this.setSetting('tempAlarmMax', Math.round(max));

    if (min != null) await this.setSetting('tempAlarmMin', Math.round(min));
  }

  // ---------------------------------------------------------------- lullabies

  async whiteNoisePlay(index, mode = 1) {
    await (await this._s()).sendJson(CMD.LULLABY, { value: index, type: mode });
    const name =
      this.state.lullabies.find((t) => t.index === index)?.name ?? '';

    this._set('whiteNoise', { ...this.state.whiteNoise, index, name, mode });
  }

  async whiteNoiseStop() {
    await (
      await this._s()
    ).sendJson(CMD.LULLABY, {
      value: 0,
      type: this.state.whiteNoise.mode || 1,
    });
    this._set('whiteNoise', {
      ...this.state.whiteNoise,
      index: 0,
      name: '',
      remaining: 0,
    });
  }

  async setWhiteNoiseVolume(v) {
    await this.setSetting('lullabyVolume', clamp(v));
  }

  async setWhiteNoiseTimer(sec) {
    await this.setSetting(
      'lullabyTimer',
      Math.min(7200, Math.max(0, Math.round(sec))),
    );
  }

  // ---------------------------------------------------------------- media

  /**
   * Acquire a shared live stream. Each caller must call `release()` on the returned handle.
   * @returns {Promise<{ stream: import('node:events').EventEmitter, release: () => void }>}
   */
  async live() {
    if (this.state.privacy) throw new Error('camera is in privacy mode');
    const s = await this._s();

    if (!this._live) {
      const live = await startLive(s, { channel: 0 });

      live.setMaxListeners(50);
      live.once('end', () => {
        if (this._live === live) {
          this._live = null;
          this._liveRefs = 0;
        }
      });
      this._live = live;
    }

    const live = this._live;

    this._liveRefs++;
    let released = false;

    return {
      stream: live,
      release: () => {
        if (released) return;
        released = true;

        if (--this._liveRefs <= 0 && this._live === live) {
          this._liveRefs = 0;
          this._live = null;
          live.stop();
        }

        this._touch();
      },
    };
  }

  /**
   * Open talk-back. Holds a live reference for its lifetime (the camera requires an open stream).
   * @returns {Promise<{ write: (adts: Buffer) => void, end: () => void, on: Function }>}
   */
  async talkback() {
    if (!this.state.speaker)
      this.log.warn(
        `${this.tag} talk-back with the camera speaker off: the baby will not hear it`,
      );
    const handle = await this.live();

    try {
      const tb = await startTalkback(this.session, { channel: 0 });
      const end = tb.end.bind(tb);

      tb.end = () => {
        try {
          end();
        } finally {
          handle.release();
        }
      };

      return tb;
    } catch (e) {
      handle.release();
      throw e;
    }
  }
}
