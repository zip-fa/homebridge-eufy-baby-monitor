// Parsing of E21 cloud params (`listDevices().params` values are strings, some holding JSON).

/** The cloud keeps the camera's LAN IP only in device param 1176. @param {any} info */
export function lanIpOf(info) {
  const v = info?.params?.['1176'];

  return typeof v === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(v)
    ? v
    : undefined;
}

/** Round and clamp to 0..100. @param {unknown} v */
export function clamp(v) {
  return Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
}

/** JSON.parse a string, else return it unchanged. @param {any} s @returns {any} */
export function parseJson(s) {
  if (typeof s !== 'string') return s;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** Keys that hold the value of a JSON-object param, in lookup order. */
const SCALAR_KEYS = [
  'value',
  'status',
  'onoff',
  'volume',
  'time_sec',
  'night_sion',
  'enable',
  'param_value',
  'power_source', // 6445 {"power_source": n}
];

/** @param {Record<string, unknown>} o */
function firstScalar(o) {
  for (const k of SCALAR_KEYS) {
    if (o[k] !== undefined) return o[k];
  }

  return undefined;
}

/**
 * The scalar a raw cloud param carries: a plain value, or the known key of a JSON object.
 * @param {unknown} raw
 */
export function paramScalar(raw) {
  const v = parseJson(raw);

  return v && typeof v === 'object' ? firstScalar(v) : (v ?? raw);
}
