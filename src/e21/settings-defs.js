// Shared definitions for the E21 (T8354) settings table (src/e21/settings.js): entry types, the
// SettingError class, the section order, and small payload/parse builders the table files use.

import { CMD } from './commands.js';
import {
  decodeParam,
  maskBit,
  numberOf,
  withMaskBit,
} from './settings-codec.js';

/**
 * @typedef {'toggle'|'select'|'range'|'schedule'|'rects'|'polygons'|'action'} SettingType
 * @typedef {'doc+bundle'|'bundle-only'|'guessed'} Confidence
 * @typedef {{ accountId: string, raw: (param: number) => unknown }} WriteContext
 * @typedef {object} SettingWrite
 * @property {'json'|'payload'|'param'} via  1700 sendJson / 1350 sendPayload / direct param
 * @property {number} cmd                     sub-command (json, payload) or param id (param)
 * @property {(value: any, ctx: WriteContext) => Record<string, unknown>} build  the exact payload
 * @property {(payload: any) => unknown} [rawAfter]  new raw param value to remember after the write
 * @typedef {object} SettingRead
 * @property {number} param                   cloud param / notify id holding the current value
 * @property {number[]} [alt]                 other param ids tried when `param` is missing
 * @property {(raw: unknown) => any} parse     raw param (string or notify payload) → setting value
 * @typedef {object} SettingEntry
 * @property {string} key
 * @property {string} label
 * @property {string} section
 * @property {SettingType} type
 * @property {{ value: number, label: string }[]} [options]
 * @property {number} [min]
 * @property {number} [max]
 * @property {number} [step]
 * @property {string} [unit]
 * @property {string} [hint]
 * @property {string} [warning]            side effect shown next to the control
 * @property {SettingRead} [read]
 * @property {SettingWrite} write
 * @property {{ key: string, to: (v: any) => unknown, from?: (s: any) => any }} [state]  E21Device.state mirror
 * @property {Confidence} confidence
 * @property {boolean} liveVerified
 * @property {boolean} [confirm]              actions that need `{ confirm: true }`
 */

/** A problem with a requested setting (unknown key, bad value, missing confirm). */
export class SettingError extends RangeError {}

/** Sections in the order of the app's settings screen. */
export const SECTIONS = [
  'Detection',
  'Notifications',
  'Recording',
  'Pan & tilt',
  'Video',
  'Zones',
  'Temperature',
  'Lullaby',
  'General',
];

// ---------------------------------------------------------------- builders

/** @param {string} field */
export const on01 = (field) => (/** @type {boolean} */ v) => ({
  [field]: v ? 1 : 0,
});

/** @param {string} field */
export const num = (field) => (/** @type {number} */ v) => ({ [field]: v });

/** Parse a 0/1 param (plain or `{field}`) as a boolean. @param {string} field */
export const bool = (field) => (/** @type {unknown} */ raw) => {
  const n = numberOf(raw, field);

  return n === undefined ? undefined : n !== 0;
};

/** @param {string} field @param {string[]} [alt] */
export const int = (field, alt) => (/** @type {unknown} */ raw) =>
  numberOf(raw, field, alt);

/** @param {[number, string][]} pairs */
export const opts = (pairs) =>
  pairs.map(([value, label]) => ({ value, label }));

/** Recording/live quality labels by wire `quality`. */
export const QUALITY = opts([
  [0, 'Auto'],
  [1, '720p'],
  [2, '1080p'],
  [3, '2K'],
  [4, '4K'],
]);

/** Quality from base64 `{mode_0:{quality}, mode_1:{quality}, cur_mode}` (or a plain number). @param {unknown} raw */
export function qualityOf(raw) {
  const v = decodeParam(raw);

  if (v && typeof v === 'object') {
    const mode = v[`mode_${Number(v.cur_mode) || 0}`] ?? v.mode_0;

    return numberOf(mode ?? v, 'quality');
  }

  return numberOf(v, 'quality');
}

/**
 * @param {string} key @param {string} label @param {number} bit
 * @param {Partial<SettingEntry>} [extra]
 * @returns {SettingEntry}
 */
export function notifyBit(key, label, bit, extra = {}) {
  return {
    key,
    label,
    section: 'Notifications',
    type: 'toggle',
    read: {
      param: CMD.CRY_NOTIFY,
      parse: (raw) => maskBit(numberOf(raw, 'onoff') ?? 0, bit),
    },
    write: {
      via: 'payload',
      cmd: CMD.CRY_NOTIFY,
      build: (v, ctx) => ({
        onoff: withMaskBit(
          numberOf(ctx.raw(CMD.CRY_NOTIFY), 'onoff') ?? 0,
          bit,
          v,
        ),
      }),
      rawAfter: (p) => String(p.onoff),
    },
    confidence: 'bundle-only',
    liveVerified: false,
    ...extra,
  };
}

/** @param {SettingEntry} e */
export const entry = (e) => e;
