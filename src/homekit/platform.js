// Portions adapted from homebridge-eufy (Apache-2.0): dynamic platform lifecycle. See NOTICE.

import {
  mkdirSync,
  writeFileSync,
  renameSync,
  watchFile,
  unwatchFile,
} from 'node:fs';

import { child, createLogger, EventLog } from '../util/log.js';
import { storePaths } from '../util/paths.js';

import { BabyMonitorAccessory } from './accessory.js';
import { probeFfmpeg, chooseAudio } from './ffmpeg.js';
import {
  normalizeConfig,
  maskSn,
  hkName,
  selectDevices,
  resolveDeviceConfig,
} from './logic.js';
import { SettingsBridge } from './settings-bridge.js';

export const PLUGIN_NAME = 'homebridge-eufy-baby-monitor';
export const PLATFORM_NAME = 'EufyBabyMonitor';
const PARAM_REFRESH_MS = 5 * 60_000;

/**
 * Homebridge dynamic platform for eufy Baby Monitor E21 (T8354).
 * Cloud / device / push modules are loaded lazily so a missing optional module never prevents
 * Homebridge from starting (and keeps unit tests offline).
 */
export class EufyBabyPlatform {
  constructor(log, config, api) {
    this.config = normalizeConfig(config ?? {});
    this.log = createLogger(log, { debug: this.config.debug });
    this.api = api;
    this.hap = api.hap;
    this.rawConfig = config ?? {};
    /** @type {Map<string, any>} */ this.cached = new Map();
    /** @type {Map<string, any>} sn → E21Device */ this.devices = new Map();
    /** @type {BabyMonitorAccessory[]} */ this.bindings = [];
    /** @type {SettingsBridge[]} settings page ↔ camera, one per device */ this.bridges =
      [];
    this.external = [];
    this.timers = [];
    this.paths = storePaths(api.user?.storagePath?.() ?? '.');
    this.storageDir = this.paths.dir;
    /** @type {Map<string, EventLog>} sn → event log (when `eventLog` is on) */
    this.eventLogs = new Map();
    // dependencies overridable for tests
    this.modules = null;

    if (!config) return;
    api.on('didFinishLaunching', () => {
      this.launch().catch((e) =>
        this.log.error(`Startup failed: ${e?.stack ?? e}`),
      );
    });
    api.on('shutdown', () => this.shutdown());
  }

  configureAccessory(accessory) {
    this.cached.set(accessory.UUID, accessory);
  }

  async loadModules() {
    if (this.modules) return this.modules;
    const [{ EufyCloud }, { E21Device }] = await Promise.all([
      import('../cloud/index.js'),
      import('../e21/index.js'),
    ]);
    let EufyPush = null;

    if (this.config.push) {
      try {
        ({ EufyPush } = await import('../push/index.js'));
      } catch (e) {
        this.log.warn(`Push module unavailable: ${e.message}`);
      }
    }

    this.modules = { EufyCloud, E21Device, EufyPush };

    return this.modules;
  }

  async launch() {
    const cfg = this.config;

    if (!cfg.email) {
      this.log.error(
        'Not signed in. Open the plugin settings (Plugins → eufy Baby Monitor → Settings) to sign in.',
      );

      return;
    }

    mkdirSync(this.storageDir, { recursive: true });
    await this.loadModules();
    const cloud = this.makeCloud();

    this.cloud = cloud;

    if (!(await this.authenticate(cloud))) return;
    await this.afterLogin();
  }

  makeCloud() {
    const cfg = this.config;

    return new this.modules.EufyCloud({
      email: cfg.email,
      password: cfg.password,
      country: cfg.country,
      storePath: this.paths.session,
      log: this.log,
    });
  }

  /**
   * Reuse the stored session or log in with the password. Captcha / 2FA steps are finished in the
   * plugin settings; meanwhile the session file is watched and the platform continues on its own.
   * @returns {Promise<boolean>} true when logged in
   */
  async authenticate(cloud) {
    if (cloud.loggedIn) return true;
    let result = cloud.pending;

    if (!result && !this.config.password) {
      this.log.warn(
        'Not signed in. Open the plugin settings to sign in to your eufy account.',
      );
      this.waitForSignIn();

      return false;
    }

    try {
      result ??= await cloud.login();
    } catch (e) {
      this.log.error(`eufy login failed: ${e.message}`);
      this.scheduleRetry();

      return false;
    }

    if (result.status === 'ok') return true;
    const step =
      result.status === 'captcha' ? 'a captcha' : 'a verification code';

    this.log.warn(
      `eufy needs ${step} to finish sign-in. Open the plugin settings (Plugins → eufy Baby Monitor → Settings) to finish sign-in; the plugin continues by itself afterwards.`,
    );
    this.waitForSignIn();

    return false;
  }

  /** Watch the session file until the settings UI completes the sign-in, then carry on. */
  waitForSignIn() {
    if (this.watchingSession) return;
    this.watchingSession = true;
    const file = this.paths.session;
    const onChange = () => {
      const cloud = this.makeCloud();

      if (!cloud.loggedIn) return;
      unwatchFile(file, onChange);
      this.watchingSession = false;
      this.cloud = cloud;
      this.log.info('Signed in from the plugin settings.');
      this.afterLogin().catch((e) =>
        this.log.error(`Startup failed: ${e?.stack ?? e}`),
      );
    };

    watchFile(file, { interval: 5000, persistent: false }, onChange);
    this.unwatch = () => unwatchFile(file, onChange);
  }

  /** The device list the settings UI shows. */
  writeSnapshot(list) {
    const devices = list.map((d) => ({
      sn: d.sn,
      name: d.name,
      model: d.model,
      firmware: d.firmware ?? d.mainSwVersion ?? null,
      online: this.devices.get(d.sn)?.state?.online ?? null,
    }));

    try {
      const tmp = `${this.paths.devices}.tmp`;

      writeFileSync(tmp, JSON.stringify({ at: Date.now(), devices }), {
        mode: 0o600,
      });
      renameSync(tmp, this.paths.devices);
    } catch (e) {
      this.log.debug(`could not write the device snapshot: ${e.message}`);
    }
  }

  eventLogFor(sn) {
    if (!this.config.eventLog) return undefined;
    let log = this.eventLogs.get(sn);

    if (!log) {
      log = new EventLog({ file: this.paths.events(sn), log: this.log });
      this.eventLogs.set(sn, log);
    }

    return log;
  }

  async afterLogin() {
    const cfg = this.config;
    let probe, list;

    try {
      [probe, list] = await Promise.all([
        probeFfmpeg(cfg.ffmpegPath),
        this.cloud.listDevices(),
      ]);
    } catch (e) {
      this.log.error(`Could not list devices: ${e.message}`);
      this.later(5 * 60_000, () => this.afterLogin());

      return;
    }

    const audio = this.checkFfmpeg(probe);
    const devices = selectDevices(cfg, list);

    if (!devices.length) {
      this.log.warn(
        `No eufy Baby Monitor E21 found on this account (${list.length} device(s) total).`,
      );
    }

    const wanted = new Set();

    for (const found of devices) this.addDevice(found, { audio, wanted });
    this.writeSnapshot(list);
    for (const d of this.devices.values()) {
      d.on('state', (key) => {
        if (key === 'online') this.writeSnapshot(list);
      });
    }

    this.publish(wanted);
    await this.startPush();
    this.startRefresh();
  }

  /** Run `fn` once after `ms`, logging a failure. */
  later(ms, fn) {
    const t = setTimeout(() => {
      fn().catch((err) => this.log.error(`Startup failed: ${err.message}`));
    }, ms);

    t.unref();
    this.timers.push(t);
  }

  /** Warn about a missing ffmpeg or encoder, and choose the audio codec. */
  checkFfmpeg(probe) {
    const { ffmpegPath, video } = this.config;
    const audio = chooseAudio(video.audio, probe.encoders);

    if (!probe.ok) {
      this.log.error(
        `ffmpeg not found at "${ffmpegPath}" — live video and snapshots will not work. Install ffmpeg or set "ffmpegPath".`,
      );

      return audio;
    }

    if (!audio.codec && video.audio !== 'none') {
      this.log.warn(
        'ffmpeg has no AAC-ELD (libfdk_aac / aac_at) or Opus (libopus) encoder — streaming without audio.',
      );
    }

    const custom = video.encoder !== 'libx264' && video.encoder !== 'copy';

    if (custom && !probe.encoders.has(video.encoder)) {
      this.log.warn(
        `ffmpeg lacks encoder ${video.encoder}; streams will likely fail. Use libx264.`,
      );
    }

    return audio;
  }

  /** Create the device, its accessory binding, and connect. */
  addDevice(found, { audio, wanted }) {
    const { E21Device } = this.modules;
    const dcfg = resolveDeviceConfig(this.config, found.sn);
    const info = dcfg.displayName
      ? { ...found, name: dcfg.displayName }
      : found;
    const dlog = child(this.log, info.name || maskSn(info.sn));
    const device = new E21Device({
      cloud: this.cloud,
      info,
      log: this.log,
      keepConnected: dcfg.keepConnected,
      eventLog: this.eventLogFor(info.sn),
    });

    this.devices.set(info.sn, device);
    this.startBridge(device, dlog);
    const { camera, controls } = this.accessoriesFor(info, wanted);
    const binding = new BabyMonitorAccessory({
      api: this.api,
      log: dlog,
      device,
      config: dcfg,
      camera,
      controls,
      ffmpegPath: this.config.ffmpegPath,
      audio,
    }).setup();

    this.bindings.push(binding);
    this.log.info(
      `Added ${info.name} (${maskSn(info.sn)}); audio ${audio.codec ?? 'off'}, encoder ${dcfg.video.encoder}${dcfg.hksv ? ', HKSV on' : ''}`,
    );
    device
      .start()
      .catch((e) =>
        dlog.warn(`initial connect failed: ${e.message} (will retry)`),
      );
  }

  /** Register new accessories, refresh kept ones, and drop stale ones. */
  publish(wanted) {
    const fresh = this.registeredNow ?? [];

    if (fresh.length)
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, fresh);
    const kept = [...this.cached.values()].filter((a) => wanted.has(a.UUID));

    if (kept.length) this.api.updatePlatformAccessories?.(kept);
    const stale = [...this.cached.values()].filter((a) => !wanted.has(a.UUID));

    if (stale.length) {
      this.log.info(`Removing ${stale.length} stale accessory(ies).`);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    }

    if (this.external.length)
      this.api.publishExternalAccessories(PLUGIN_NAME, this.external);
  }

  /** Push events (crying, motion …) from the eufy cloud. */
  async startPush() {
    const { EufyPush } = this.modules;

    if (!EufyPush) return;
    try {
      const push = new EufyPush({
        cloud: this.cloud,
        storePath: this.paths.push,
        log: this.log,
        eventLog: this.pushEventLog(),
      });

      push.on('event', (ev) => {
        const dev = this.devices.get(ev.sn);

        if (dev) dev.handlePush(ev);
        else
          this.log.debug(
            `push event for unknown device ${maskSn(ev.sn)}: ${ev.name}`,
          );
      });
      this.push = push;
      await push.start();
      this.log.info('Push notifications connected.');
    } catch (e) {
      this.log.warn(
        `Push notifications unavailable: ${e.message}. Events will only arrive over P2P.`,
      );
    }
  }

  /** Periodic cloud param refresh (lullaby list, settings changed in the app). */
  startRefresh() {
    const t = setInterval(() => {
      this.cloud
        .listDevices()
        .then((l) => {
          this.writeSnapshot(l);
          for (const d of l) this.devices.get(d.sn)?.applyParams(d.params);
        })
        .catch((e) => this.log.debug(`param refresh failed: ${e.message}`));
    }, PARAM_REFRESH_MS);

    t.unref();
    this.timers.push(t);
  }

  /** Create or restore the camera (and companion) accessory for a device. */
  accessoriesFor(info, wanted) {
    const { uuid, Categories } = this.hap;
    const name = hkName(info.name, 'Baby Monitor');

    this.registeredNow ??= [];
    const get = (id, displayName, category, external) => {
      const u = uuid.generate(id);

      if (external) {
        const acc = new this.api.platformAccessory(displayName, u, category);

        this.external.push(acc);

        return acc;
      }

      wanted.add(u);
      let acc = this.cached.get(u);

      if (!acc) {
        acc = new this.api.platformAccessory(displayName, u, category);
        this.registeredNow.push(acc);
      }

      acc.context = { ...acc.context, sn: info.sn };

      return acc;
    };
    const camera = get(
      `eufy-baby-monitor:${info.sn}`,
      name,
      Categories.IP_CAMERA,
      this.config.unbridgeCamera,
    );
    const controls = this.config.companionAccessory
      ? get(
          `eufy-baby-monitor:${info.sn}:controls`,
          `${name} Controls`,
          Categories.SENSOR ?? Categories.OTHER,
          false,
        )
      : camera;

    return { camera, controls };
  }

  /** Push is per account: its events go to every device's event log. */
  pushEventLog() {
    if (!this.eventLogs.size) return undefined;
    const logs = [...this.eventLogs.values()];

    return {
      write: (source, data) => logs.forEach((l) => l.write(source, data)),
    };
  }

  scheduleRetry() {
    this.later(5 * 60_000, () => this.launch());
    this.log.warn(
      'Will retry login in 5 minutes. Cached accessories are kept meanwhile.',
    );
  }

  /** Let the settings page change this camera's settings (see src/util/bridge.js). */
  startBridge(device, log) {
    try {
      this.bridges.push(
        new SettingsBridge({
          device,
          paths: this.paths,
          log,
          eventLog: this.eventLogFor(device.sn),
        }).start(),
      );
    } catch (e) {
      log.warn(`camera settings page link unavailable: ${e.message}`);
    }
  }

  shutdown() {
    this.unwatch?.();
    for (const b of this.bridges) b.stop();
    for (const t of this.timers) {
      clearTimeout(t);
      clearInterval(t);
    }

    for (const b of this.bindings) {
      try {
        b.destroy();
      } catch {
        /* ignore */
      }
    }

    for (const d of this.devices.values()) {
      try {
        d.stop();
      } catch {
        /* ignore */
      }
    }

    try {
      this.push?.stop();
    } catch {
      /* ignore */
    }

    for (const l of this.eventLogs.values()) l.flush().catch(() => {});
  }
}
