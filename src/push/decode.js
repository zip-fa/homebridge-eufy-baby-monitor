// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
/**
 * eufy push payload decoding. A push arrives as an MCS DataMessageStanza whose `app_data`
 * entries form the eufy envelope; its `payload` entry is base64(NUL-terminated JSON) holding the
 * device-specific detail, which may itself nest a further `payload` (object or JSON string).
 */
import { EVENTS } from '../e21/commands.js';

/** E21 / indoor-camera push event types → names: the one map shared with the E21 device. */
export const EVENT_NAMES = EVENTS;

/** @param {number} type */
export function eventName(type) {
  return EVENT_NAMES[type] ?? `event${type}`;
}

/** @param {Buffer} buf */
function readNullTerminated(buf) {
  const i = buf.indexOf(0);

  return buf.toString('utf8', 0, i === -1 ? buf.length : i);
}

/** @param {unknown} v @returns {v is string} */
const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;

/** @param {unknown} v */
function toInt(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);

  if (typeof v === 'string' && /^-?\d+$/.test(v.trim()))
    return Number(v.trim());

  return undefined;
}

/**
 * JSON.parse, or `fallback` when the text is not JSON.
 * @param {string} text @param {unknown} fallback
 * @returns {any}
 */
function parseJsonOr(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/**
 * The `payload` app-data entry: usually base64 of NUL-terminated JSON; plain JSON is tolerated.
 * @param {string} value
 */
function parsePayloadEntry(value) {
  const json = /^\s*[{[]/.test(value)
    ? value
    : readNullTerminated(Buffer.from(value, 'base64'));

  return parseJsonOr(json, json);
}

/**
 * Turn decoded `appData` key/values into the eufy envelope (payload entry parsed in place).
 * @param {{ key: string, value: string }[] | undefined} appData
 * @returns {Record<string, any>}
 */
export function envelopeFromAppData(appData) {
  /** @type {Record<string, any>} */
  const env = {};

  for (const { key, value } of appData ?? []) {
    env[key] = key === 'payload' ? parsePayloadEntry(value) : value;
  }

  return env;
}

/**
 * Levels of the push, outermost first: envelope, then each nested `payload`.
 * @param {Record<string, any>} env
 */
export function payloadLevels(env) {
  const levels = [env];
  let level = env;

  for (let depth = 0; level.payload != null && depth < 5; depth++) {
    /** @type {unknown} */
    let next = level.payload;

    if (typeof next === 'string') next = parseJsonOr(next, undefined);
    level = typeof next === 'object' && next ? next : {};
    levels.push(level);
  }

  return levels;
}

/**
 * Normalize an event timestamp to epoch ms (eufy mixes seconds and ms, numbers and strings).
 * @param {unknown} v
 */
function toMs(v) {
  const n = toInt(v);

  if (n === undefined || n <= 0) return undefined;

  return n < 1e12 ? n * 1000 : n;
}

const TYPE_KEYS = [
  'event_type',
  'a',
  'push_type',
  'msg_type',
  'alarm_type',
  'type',
];
/** Keys that always carry the event type; the others are overloaded and only count in 3000–3999. */
const STRICT_TYPE_KEYS = new Set(['event_type', 'a']);
const TIME_KEYS = ['event_time', 'trigger_time', 'create_time', 'push_time'];

/** @param {Record<string, any>} level @returns {number|undefined} */
function levelType(level) {
  for (const k of TYPE_KEYS) {
    const t = toInt(level[k]);

    if (t !== undefined && (STRICT_TYPE_KEYS.has(k) || (t >= 3000 && t < 4000)))
      return t;
  }

  return undefined;
}

/**
 * First value of `key` that is a non-empty string, deepest level first.
 * @param {Record<string, any>[]} levels @param {string} key
 * @returns {string|undefined}
 */
const firstString = (levels, key) => levels.map((l) => l[key]).find(nonEmpty);

/** @param {Record<string, any>} level @returns {number|undefined} */
function levelTime(level) {
  for (const k of TIME_KEYS) {
    const t = toMs(level[k]);

    if (t) return t;
  }

  return undefined;
}

/**
 * First defined result of `fn` over the levels.
 * @template T
 * @param {Record<string, any>[]} levels @param {(l: Record<string, any>) => T|undefined} fn
 * @returns {T|undefined}
 */
function firstOf(levels, fn) {
  for (const level of levels) {
    const v = fn(level);

    if (v) return v;
  }

  return undefined;
}

/**
 * Decode a parsed eufy envelope into `{ sn, type, name, time, raw }`, or null when it carries no
 * recognisable event type.
 * @param {Record<string, any>} env  envelope (from {@link envelopeFromAppData})
 * @param {{ sent?: unknown }} [meta]  extra stanza fields (persistentId, from, sent…) kept on `raw`
 * @returns {{ sn: string|undefined, stationSn: string|undefined, type: number, name: string, time: number, raw: any } | null}
 */
export function decodeEufyPush(env, meta = {}) {
  const deepestFirst = payloadLevels(env).toReversed();
  const type = firstOf(deepestFirst, (l) => {
    const t = levelType(l);

    return t === undefined ? undefined : { t };
  })?.t;

  if (type === undefined) return null;

  const stationSn =
    firstString(deepestFirst, 'station_sn') ?? firstString(deepestFirst, 's');
  const sn =
    firstString(deepestFirst, 'device_sn') ??
    firstString(deepestFirst, 'sn') ??
    stationSn;
  const time =
    firstOf(deepestFirst, levelTime) ?? toMs(meta.sent) ?? Date.now();

  return {
    sn,
    stationSn,
    type,
    name: eventName(type),
    time,
    raw: { ...meta, payload: env },
  };
}
