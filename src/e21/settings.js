// The E21 (T8354) settings table: every setting of the eufy app's E21 settings screen that the
// plugin can show and change, as data. Each entry says where the current value is read from (cloud
// param id, also matched against 1351 notifies with the same id), how a value is written (1700
// sendJson, 1350 sendPayload, or a direct param) and the exact payload. Payload shapes come from
// the settings catalogue summarised in docs/CONTRACTS.md; nothing here is vendor code.
//
// `liveVerified: false` marks a write whose wire format has not been exercised against a real
// camera yet. Destructive commands (format storage 1029, factory reset 1037, remove device) are
// deliberately absent: setSetting() cannot send them.

import { ALERT_SETTINGS } from './settings-alerts.js';
import { CAMERA_SETTINGS } from './settings-camera.js';
import { SECTIONS, SettingError } from './settings-defs.js';
import { GENERAL_SETTINGS } from './settings-general.js';

export { SECTIONS, SettingError };

/** @typedef {import('./settings-defs.js').SettingEntry} SettingEntry */
/** @typedef {import('./settings-defs.js').SettingWrite} SettingWrite */

/** Every entry, in the app's screen order. @type {readonly SettingEntry[]} */
export const SETTINGS = Object.freeze([
  ...ALERT_SETTINGS,
  ...CAMERA_SETTINGS,
  ...GENERAL_SETTINGS,
]);

/** Command ids the generic setter refuses whatever the table says: format, factory reset. */
export const FORBIDDEN_COMMANDS = new Set([1029, 1037]);

const BY_KEY = new Map(SETTINGS.map((e) => [e.key, e]));

/** @param {string} key */
export function settingByKey(key) {
  return BY_KEY.get(key);
}

/** Entries that read a given param id (as cloud param or 1351 notify). @param {number|string} id */
export function settingsForParam(id) {
  const n = Number(id);

  return SETTINGS.filter(
    (e) => e.read && (e.read.param === n || e.read.alt?.includes(n)),
  );
}

/** @param {SettingWrite} w */
function wireOf(w) {
  if (w.via === 'param') return `param ${w.cmd}`;

  return `${w.via === 'json' ? 1700 : 1350}/${w.cmd}`;
}

/**
 * Table metadata for the settings page (no functions).
 * @param {SettingEntry} e
 */
export function settingMeta(e) {
  return {
    key: e.key,
    label: e.label,
    section: e.section,
    type: e.type,
    options: e.options,
    min: e.min,
    max: e.max,
    step: e.step,
    unit: e.unit,
    hint: e.hint,
    warning: e.warning,
    confidence: e.confidence,
    liveVerified: e.liveVerified,
    confirm: e.confirm === true,
    wire: wireOf(e.write),
  };
}
