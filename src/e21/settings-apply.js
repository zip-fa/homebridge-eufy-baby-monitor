// Validation and transport for the settings table: turns a requested value into the exact payload
// and sends it over the transport the entry names.

import {
  polygonsProblem,
  rectsProblem,
  scheduleProblem,
} from './settings-codec.js';
import { SettingError } from './settings-defs.js';

/** @typedef {import('./settings.js').SettingEntry} SettingEntry */

/** @param {SettingEntry} e @param {string|null} problem */
function check(e, problem) {
  if (problem) throw new SettingError(`${e.label}: ${problem}`);
}

/** @type {Record<string, (e: SettingEntry, v: any) => unknown>} */
const VALIDATORS = {
  toggle: (e, v) => {
    check(e, typeof v === 'boolean' ? null : 'expected on or off');

    return v;
  },
  select: (e, v) => {
    const n = Number(v);
    const ok = v !== '' && v !== null && e.options?.some((o) => o.value === n);

    check(e, ok ? null : `${String(v)} is not one of the choices`);

    return n;
  },
  range: (e, v) => {
    const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
    const ok =
      typeof n === 'number' && Number.isInteger(n) && n >= e.min && n <= e.max;

    check(e, ok ? null : `must be a whole number from ${e.min} to ${e.max}`);

    return n;
  },
  schedule: (e, v) => {
    check(e, scheduleProblem(v));

    return v;
  },
  rects: (e, v) => {
    check(e, rectsProblem(v));

    return v;
  },
  polygons: (e, v) => {
    check(e, polygonsProblem(v));

    return v;
  },
  action: (e, v) => {
    if (e.confirm && v?.confirm !== true)
      check(e, 'needs { confirm: true } to run');

    return null;
  },
};

/**
 * The value to send for `e`, normalised; throws SettingError when it is not acceptable.
 * @param {SettingEntry} e @param {unknown} value
 */
export function validateSetting(e, value) {
  return VALIDATORS[e.type](e, value);
}

/**
 * The int a direct param carries: the payload's single field (`{enable: true}` → 1, `{}` → 0).
 * @param {Record<string, unknown>} payload
 */
export function paramValue(payload) {
  const v = Object.values(payload)[0];

  if (typeof v === 'boolean') return v ? 1 : 0;

  return Math.trunc(Number(v ?? 0)) || 0;
}

/**
 * Send one built payload over the entry's transport. Resolves with the camera's answer.
 * @param {any} session P2PSession-like
 * @param {import('./settings.js').SettingWrite} write
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ code: number|null }>}
 */
export async function sendSetting(session, write, payload) {
  let r;

  if (write.via === 'json') r = await session.sendJson(write.cmd, payload);
  else if (write.via === 'payload')
    r = await session.sendPayload(write.cmd, payload);
  else r = await session.sendParam(write.cmd, paramValue(payload));

  return { code: typeof r?.code === 'number' ? r.code : null };
}
