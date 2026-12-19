// The settings page's side of the camera-settings bridge (see src/util/bridge.js): read what the
// platform last wrote, and append a change request for it to apply.

import { randomUUID } from 'node:crypto';

import { validateSetting } from '../e21/settings-apply.js';
import { SETTINGS, settingByKey, settingMeta } from '../e21/settings.js';
import {
  MAX_REQUESTS,
  REQUEST_TTL_MS,
  isRunning,
  readJsonFile,
  requestsOf,
  writeJsonFile,
} from '../util/bridge.js';

import { UiError } from './errors.js';

/** @typedef {ReturnType<typeof import('../util/paths.js').storePaths>} Paths */

export const NOT_RUNNING =
  'Homebridge is not running (or this camera is not set up in it), so settings cannot be changed now. Changes are not queued.';

export const OFFLINE =
  'The camera is offline, so the change was not applied. Changes are not queued: try again once it is back.';

/** The table with no values, for a page shown while the platform is not running. */
const blankSettings = () =>
  SETTINGS.map((e) => ({ ...settingMeta(e), value: null }));

/**
 * @param {Paths} paths @param {string} sn @param {number} [now]
 */
export function readCameraSettings(paths, sn, now = Date.now()) {
  const doc = readJsonFile(paths.settings(sn));
  const running = isRunning(doc, now);

  return {
    running,
    online: running ? doc.online === true : false,
    keepConnected: doc?.keepConnected === true,
    at: typeof doc?.at === 'number' ? doc.at : null,
    settings: Array.isArray(doc?.settings) ? doc.settings : blankSettings(),
    results: doc?.results && typeof doc.results === 'object' ? doc.results : {},
  };
}

/** @param {string} key @param {unknown} value */
function checkedValue(key, value) {
  const e = typeof key === 'string' ? settingByKey(key) : undefined;

  if (!e) throw new UiError('Unknown setting');

  try {
    validateSetting(e, value);
  } catch (err) {
    throw new UiError(err instanceof Error ? err.message : 'Invalid value');
  }

  return e;
}

/**
 * Append one change request for the platform. Rejected (not queued) when the platform is not
 * running or reports the always-connected camera offline.
 * @param {Paths} paths @param {string} sn
 * @param {{ key?: string, value?: unknown }} q @param {number} [now]
 * @returns {{ id: string }}
 */
export function requestCameraSetting(paths, sn, q, now = Date.now()) {
  checkedValue(q.key, q.value);
  const state = readCameraSettings(paths, sn, now);

  if (!state.running) throw new UiError(NOT_RUNNING);

  if (state.keepConnected && !state.online) throw new UiError(OFFLINE);
  const file = paths.settingsReq(sn);
  const fresh = requestsOf(readJsonFile(file)).filter(
    (r) => now - Number(r?.at) < REQUEST_TTL_MS,
  );
  const id = randomUUID();

  fresh.push({ id, key: q.key, value: q.value ?? null, at: now });
  writeJsonFile(file, { requests: fresh.slice(-MAX_REQUESTS) });

  return { id };
}
