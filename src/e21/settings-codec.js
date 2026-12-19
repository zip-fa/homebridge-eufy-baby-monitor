// Value codecs for the E21 settings table (src/e21/settings.js): how cloud params decode, and how
// structured values (notification mask, schedules, zones) map to and from their wire shapes.
// Written from the payload shapes in docs/CONTRACTS.md ("Settings table"); no vendor code.

import { parseJson } from './params.js';

/** The app reads param 6027 minus this for a standalone (SINGLE) device, but writes it raw. */
export const NOTIFY_READ_OFFSET = 32;

/** Zone coordinates go on the wire as integers 0..1000 (`Normalized: 1`). */
export const ZONE_SCALE = 1000;

/** Most zones the editor accepts per kind. */
export const MAX_ZONES = 4;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const HHMM = /^(\d{1,2}):(\d{2})$/;

/**
 * A cloud param as a value: JSON, base64 JSON (2730, 2731, 6013, 6037, 1295, 6042), or the raw
 * string. @param {unknown} raw @returns {any}
 */
export function decodeParam(raw) {
  const v = parseJson(raw);

  if (typeof v !== 'string' || v.length < 4 || !BASE64.test(v)) return v;
  const text = Buffer.from(v, 'base64').toString('utf8');
  const json = parseJson(text);

  return json && typeof json === 'object' ? json : v;
}

/**
 * The number a param carries: plain, or under `key` (then any of `alt`) of its JSON object.
 * @param {unknown} raw @param {string} [key] @param {string[]} [alt] @returns {number|undefined}
 */
export function numberOf(raw, key = 'value', alt = []) {
  let v = decodeParam(raw);

  if (v && typeof v === 'object') {
    const k = [key, ...alt].find((name) => v[name] !== undefined);

    v = k === undefined ? undefined : v[k];
  }

  if (typeof v === 'boolean') return v ? 1 : 0;

  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);

  return Number.isFinite(n) ? n : undefined;
}

// ---------------------------------------------------------------- notification mask (6027)

/**
 * Whether a notification bit is on, read the way the app reads it: raw − 32. Only the low five
 * bits (motion 1, person 2, pet 4, crying 8, sound 16) are exposed, and for those the offset never
 * changes the answer (x − 32 ≡ x mod 32); the higher bits (doorbell, vehicle, face, package) would
 * read as set, so they are never shown and never written back from the offset value.
 * @param {number} raw @param {number} bit
 */
export function maskBit(raw, bit) {
  return ((Math.trunc(Number(raw) || 0) - NOTIFY_READ_OFFSET) & bit) !== 0;
}

/**
 * The whole raw mask to write with one bit changed: every other bit of the stored raw value is
 * kept as it is (never the offset value). @param {number} raw @param {number} bit @param {boolean} on
 */
export function withMaskBit(raw, bit, on) {
  const r = Math.trunc(Number(raw) || 0);

  return on ? r | bit : r & ~bit;
}

// ---------------------------------------------------------------- schedules (6013, 6037)

/**
 * @typedef {{ enable?: boolean, start: string, end: string, days: number[] }} ScheduleSlot  enable defaults to on
 */

/** @param {number} n */
const pad2 = (n) => String(n).padStart(2, '0');

/** @param {unknown} s @returns {[number, number]|null} */
function hhmm(s) {
  const m = typeof s === 'string' ? HHMM.exec(s) : null;

  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);

  return h < 24 && min < 60 ? [h, min] : null;
}

/** @param {any} slot @param {number} i @returns {string|null} */
function slotProblem(slot, i) {
  const at = `slot ${i + 1}`;

  if (!slot || typeof slot !== 'object') return `${at} is not an object`;

  if (!hhmm(slot.start) || !hhmm(slot.end))
    return `${at}: start and end must be "HH:MM"`;
  const days = slot.days;
  const okDays =
    Array.isArray(days) &&
    days.length > 0 &&
    days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6);

  return okDays ? null : `${at}: days must list 0 (Sunday) .. 6`;
}

/** Why a schedule is not valid, or null. @param {unknown} list @returns {string|null} */
export function scheduleProblem(list) {
  if (!Array.isArray(list)) return 'a schedule is a list of time slots';

  if (list.length > 10) return 'at most 10 time slots';

  for (const [i, slot] of list.entries()) {
    const p = slotProblem(slot, i);

    if (p) return p;
  }

  return null;
}

/**
 * Wire form: `{account_id, schedules:{loop:[{cross_day, enable, start_h, start_m, end_h, end_m,
 * week:[{day}]}]}}`. A slot that ends at or before its start crosses midnight.
 * @param {ScheduleSlot[]} list @param {string} accountId
 */
export function scheduleToWire(list, accountId) {
  const loop = list.map((s) => {
    const [startH, startM] = hhmm(s.start) ?? [0, 0];
    const [endH, endM] = hhmm(s.end) ?? [0, 0];

    return {
      cross_day: endH * 60 + endM <= startH * 60 + startM ? 1 : 0,
      enable: (s.enable ?? true) ? 1 : 0,
      start_h: startH,
      start_m: startM,
      end_h: endH,
      end_m: endM,
      week: [...new Set(s.days)].map((day) => ({ day })),
    };
  });

  return { account_id: accountId, schedules: { loop } };
}

/** The editor's form of a stored schedule (`{data:{schedules:{loop}}}` or `{schedules:{loop}}`). @param {unknown} raw @returns {ScheduleSlot[]} */
export function scheduleFromParam(raw) {
  const v = decodeParam(raw);
  const loop = (v?.data ?? v)?.schedules?.loop;

  if (!Array.isArray(loop)) return [];

  return loop.map((s) => ({
    enable: Number(s.enable) !== 0,
    start: `${pad2(Number(s.start_h) || 0)}:${pad2(Number(s.start_m) || 0)}`,
    end: `${pad2(Number(s.end_h) || 0)}:${pad2(Number(s.end_m) || 0)}`,
    days: Array.isArray(s.week) ? s.week.map((w) => Number(w.day)) : [],
  }));
}

// ---------------------------------------------------------------- zones (1295, 6201)

/** @param {unknown} v */
const unit = (v) => typeof v === 'number' && v >= 0 && v <= 1;

/** @param {number} v */
const scaled = (v) => Math.round(v * ZONE_SCALE);

/** @param {unknown} v */
const unscaled = (v) => Math.round((Number(v) / ZONE_SCALE) * 1000) / 1000;

/**
 * Privacy rectangles `[{x1, y1, x2, y2}]`, fractions of the frame (0..1). Why not valid, or null.
 * @param {unknown} list @returns {string|null}
 */
export function rectsProblem(list) {
  if (!Array.isArray(list)) return 'zones are a list of rectangles';

  if (list.length > MAX_ZONES) return `at most ${MAX_ZONES} zones`;
  const bad = list.findIndex(
    (r) =>
      !r ||
      ![r.x1, r.y1, r.x2, r.y2].every(unit) ||
      r.x2 <= r.x1 ||
      r.y2 <= r.y1,
  );

  return bad < 0
    ? null
    : `zone ${bad + 1}: x1 < x2 and y1 < y2, each between 0 and 1`;
}

/** @param {{x1:number,y1:number,x2:number,y2:number}[]} list */
export function rectsToWire(list) {
  return list.map((r) => ({
    LeftPointX: scaled(r.x1),
    LeftPointY: scaled(r.y1),
    RightPointX: scaled(r.x2),
    RightPointY: scaled(r.y2),
  }));
}

/** @param {unknown} raw */
export function rectsFromParam(raw) {
  const points = decodeParam(raw)?.points;

  if (!Array.isArray(points)) return [];

  return points.map((p) => ({
    x1: unscaled(p.LeftPointX),
    y1: unscaled(p.LeftPointY),
    x2: unscaled(p.RightPointX),
    y2: unscaled(p.RightPointY),
  }));
}

/**
 * Activity polygons `[[{x, y}, …], …]`, fractions of the frame, 3..12 points each.
 * @param {unknown} list @returns {string|null}
 */
export function polygonsProblem(list) {
  if (!Array.isArray(list)) return 'zones are a list of polygons';

  if (list.length > MAX_ZONES) return `at most ${MAX_ZONES} zones`;
  const bad = list.findIndex(
    (poly) =>
      !Array.isArray(poly) ||
      poly.length < 3 ||
      poly.length > 12 ||
      !poly.every((p) => p && unit(p.x) && unit(p.y)),
  );

  return bad < 0
    ? null
    : `zone ${bad + 1}: 3 to 12 points, x and y between 0 and 1`;
}

/** @param {{x:number,y:number}[][]} list */
export function polygonsToWire(list) {
  return list.map((poly) => ({
    points: poly.map((p) => ({ x: scaled(p.x), y: scaled(p.y) })),
  }));
}

/** @param {unknown} raw */
export function polygonsFromParam(raw) {
  const polys = decodeParam(raw)?.polygens;

  if (!Array.isArray(polys)) return [];

  return polys.map((poly) =>
    (Array.isArray(poly?.points) ? poly.points : []).map((p) => ({
      x: unscaled(p.x),
      y: unscaled(p.y),
    })),
  );
}
