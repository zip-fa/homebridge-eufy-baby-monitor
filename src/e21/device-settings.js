// The E21Device side of the settings table: current values (`dev._values`), the raw params they
// are parsed from (`dev._params`), and the generic validated setter. Kept apart from index.js so
// the device class stays small.

import { sendSetting, validateSetting } from './settings-apply.js';
import {
  FORBIDDEN_COMMANDS,
  SETTINGS,
  SettingError,
  settingByKey,
  settingMeta,
  settingsForParam,
} from './settings.js';

/**
 * @typedef {object} SettingsHost
 * @property {Record<string, unknown>} _params
 * @property {Record<string, unknown>} _values
 * @property {(key: string, value: unknown) => void} _set
 * @property {(event: string, ...args: unknown[]) => boolean} emit
 * @property {() => Promise<any>} _s
 * @property {() => void} _dropLive
 */

/** Set one setting value and emit `setting` when it changed. @param {SettingsHost} dev @param {string} key @param {unknown} value */
export function setValue(dev, key, value) {
  if (JSON.stringify(dev._values[key]) === JSON.stringify(value)) return;
  dev._values[key] = value;
  dev.emit('setting', key, value);
}

/** @param {SettingsHost} dev @param {import('./settings.js').SettingEntry} e @param {unknown} v */
function applyValue(dev, e, v) {
  setValue(dev, e.key, v);

  if (e.state) dev._set(e.state.key, e.state.to(v));
}

/**
 * Store a raw param (cloud string or 1351 notify payload) and update every setting reading it.
 * A fallback (`alt`) param is ignored once the primary param is known.
 * @param {SettingsHost} dev @param {number|string} id @param {unknown} raw
 */
export function reconcileParam(dev, id, raw) {
  const n = Number(id);
  const entries = settingsForParam(n);

  if (!entries.length) return;
  dev._params[String(n)] = raw;
  for (const e of entries) {
    const primary = e.read.param === n;

    if (!primary && dev._params[String(e.read.param)] !== undefined) continue;
    const v = e.read.parse(raw);

    if (v !== undefined) applyValue(dev, e, v);
  }
}

/** Every entry's metadata plus its current value (null = unknown, always null for actions). @param {SettingsHost} dev */
export function listSettings(dev) {
  return SETTINGS.map((e) => ({
    ...settingMeta(e),
    value: e.type === 'action' ? null : (dev._values[e.key] ?? null),
  }));
}

/**
 * Validate, build and send one setting; on success update the value (optimistically: the next
 * refresh or notify reconciles it).
 * @param {SettingsHost} dev @param {string} key @param {unknown} value
 * @returns {Promise<{ key: string, value: unknown, code: number|null }>}
 */
export async function applySetting(dev, key, value) {
  const e = settingByKey(key);

  if (!e) throw new SettingError(`Unknown setting ${key}`);

  if (FORBIDDEN_COMMANDS.has(e.write.cmd))
    throw new SettingError(`${e.label} cannot be sent from here`);
  const v = validateSetting(e, value);
  const s = await dev._s();
  const payload = e.write.build(v, {
    accountId: String(s.accountId ?? ''),
    raw: (id) => dev._params[String(id)],
  });
  const { code } = await sendSetting(s, e.write, payload);

  if (e.write.rawAfter && e.read)
    reconcileParam(dev, e.read.param, e.write.rawAfter(payload));
  else if (e.type !== 'action') applyValue(dev, e, v);

  if (e.key === 'cameraOn' && !v) dev._dropLive();

  return { key, value: v, code };
}
