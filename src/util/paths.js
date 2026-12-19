import { join } from 'node:path';

/** Folder (under the Homebridge storage path) that holds everything this plugin persists. */
export const STORE_DIR = 'eufy-baby-monitor';

/**
 * Last 4 characters of a serial, used in per-device file names.
 * @param {string} sn
 */
export function serialTail(sn) {
  return String(sn)
    .slice(-4)
    .replaceAll(/[^A-Za-z0-9]/g, '_');
}

/**
 * The files the platform and the settings UI share.
 * @param {string} storagePath Homebridge storage path (`api.user.storagePath()`)
 */
export function storePaths(storagePath) {
  const dir = join(storagePath, STORE_DIR);

  return {
    dir,
    /** cloud session + pending captcha / 2FA step */
    session: join(dir, 'session.json'),
    /** FCM push credentials */
    push: join(dir, 'push.json'),
    /** device list the platform last saw, for the settings UI */
    devices: join(dir, 'devices.json'),
    /** @param {string} sn */
    events: (sn) => join(dir, `events-${serialTail(sn)}.jsonl`),
    /** settings page → platform: setting change requests (see src/util/bridge.js) @param {string} sn */
    settingsReq: (sn) => join(dir, `settings-req-${serialTail(sn)}.json`),
    /** platform → settings page: current camera settings and request results @param {string} sn */
    settings: (sn) => join(dir, `settings-${serialTail(sn)}.json`),
  };
}
