// The platform's side of the camera-settings bridge (see src/util/bridge.js): watch the settings
// page's request file, apply each new request over the device's own P2P session, and publish the
// current settings plus a result per request.

import { unwatchFile, watchFile } from 'node:fs';

import {
  HEARTBEAT_MS,
  MAX_RESULTS,
  REQUEST_TTL_MS,
  readJsonFile,
  requestsOf,
  writeJsonFile,
} from '../util/bridge.js';

export const OFFLINE_ERROR =
  'The camera is offline, so the change was not applied (changes are not queued).';
export const EXPIRED_ERROR =
  'The request arrived too late and was not applied (changes are not queued).';

/** How often the request file is checked for changes. */
const WATCH_MS = 1000;

/** Coalesce bursts of setting/state changes into one write. */
const WRITE_DEBOUNCE_MS = 250;

/**
 * @typedef {{ settingsReq: (sn: string) => string, settings: (sn: string) => string }} BridgePaths
 * @typedef {{ id: string, key: string, ok: boolean, code?: number|null, error?: string, at: number }} BridgeResult
 */

export class SettingsBridge {
  /**
   * @param {{ device: any, paths: BridgePaths, log: any, eventLog?: any, now?: () => number,
   *   watchMs?: number }} opts
   */
  constructor({
    device,
    paths,
    log,
    eventLog,
    now = Date.now,
    watchMs = WATCH_MS,
  }) {
    this.device = device;
    this.log = log;
    this.eventLog = eventLog;
    this.now = now;
    this.watchMs = watchMs;
    this.reqFile = paths.settingsReq(device.sn);
    this.resultFile = paths.settings(device.sn);
    /** @type {Map<string, BridgeResult>} */
    this.results = new Map();
    /** request ids already answered or being applied */
    this.handled = new Set();
    this.queue = Promise.resolve();
    this._onChange = () => this.scheduleWrite();
    this._onState = (/** @type {string} */ key) => {
      if (key === 'online') this.scheduleWrite();
    };

    this._onFile = () => {
      void this.poll();
    };
  }

  start() {
    const prev = readJsonFile(this.resultFile);

    for (const r of Object.values(prev?.results ?? {})) {
      if (r?.id) this.handled.add(String(r.id));
    }

    this.device.on('setting', this._onChange);
    this.device.on('state', this._onState);
    watchFile(
      this.reqFile,
      { interval: this.watchMs, persistent: false },
      this._onFile,
    );
    this.heartbeat = setInterval(() => this.write(), HEARTBEAT_MS);
    this.heartbeat.unref();
    this.write();
    void this.poll();

    return this;
  }

  stop() {
    unwatchFile(this.reqFile, this._onFile);
    clearInterval(this.heartbeat);
    clearTimeout(this.writeTimer);
    this.device.off('setting', this._onChange);
    this.device.off('state', this._onState);
    this.write(false);
  }

  scheduleWrite() {
    if (this.writeTimer) return;

    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      this.write();
    }, WRITE_DEBOUNCE_MS);
    this.writeTimer.unref();
  }

  /** Publish the current settings and results. @param {boolean} [running] */
  write(running = true) {
    const d = this.device;

    try {
      writeJsonFile(this.resultFile, {
        at: this.now(),
        running,
        online: d.state?.online === true,
        keepConnected: d.keepConnected === true,
        settings: d.getSettings(),
        results: Object.fromEntries(this.results),
      });
    } catch (e) {
      this.log.debug(`could not write the camera settings file: ${e.message}`);
    }
  }

  /** Pick up new requests; resolves once they are applied. */
  poll() {
    const fresh = requestsOf(readJsonFile(this.reqFile)).filter(
      (r) => r?.id && !this.handled.has(String(r.id)),
    );

    for (const r of fresh) {
      this.handled.add(String(r.id));
      this.queue = this.queue.then(() => this.apply(r));
    }

    return this.queue;
  }

  /** Apply one request and record its result. @param {{ id: string, key: string, value: unknown, at: number }} r */
  async apply(r) {
    const base = { id: String(r.id), key: String(r.key) };
    let result;

    if (this.now() - Number(r.at) > REQUEST_TTL_MS)
      result = { ...base, ok: false, error: EXPIRED_ERROR };
    else if (this.device.keepConnected && !this.device.state?.online)
      result = { ...base, ok: false, error: OFFLINE_ERROR };
    else result = await this.send(base, r.value);
    this.record(result, r.value);
  }

  /** @param {{ id: string, key: string }} base @param {unknown} value */
  async send(base, value) {
    try {
      const { code } = await this.device.setSetting(base.key, value);

      return { ...base, ok: true, code };
    } catch (e) {
      const code = typeof e?.code === 'number' ? e.code : null;

      return { ...base, ok: false, code, error: String(e?.message ?? e) };
    }
  }

  /** @param {Omit<BridgeResult, 'at'>} result @param {unknown} value */
  record(result, value) {
    const entry = { ...result, at: this.now() };
    const answer = entry.ok ? `code ${entry.code ?? '?'}` : entry.error;

    this.log.debug(
      `settings.set ${entry.key} = ${JSON.stringify(value)} → ${answer}`,
    );
    this.eventLog?.write('settings.set', {
      key: entry.key,
      value,
      ok: entry.ok,
      code: entry.code ?? null,
      error: entry.error,
    });
    this.results.set(entry.id, entry);

    while (this.results.size > MAX_RESULTS)
      this.results.delete(this.results.keys().next().value);
    this.write();
  }
}
