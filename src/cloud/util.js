// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
/**
 * Pure helpers for the eufy cloud client: error types, endpoint → host mapping, and the
 * normalisation of device records. No network, no state.
 */

export const ErrorCode = Object.freeze({
  SESSION_KICKED: 26084,
  IDENTITY_KEY_STALE: 4404,
  SIGNATURE_INVALID: 4416,
  PROBE_RETRY: 10000,
  CAPTCHA_REQUIRED: 100032,
  CAPTCHA_WRONG: 100033,
  OWNER_ONLY: 20004,
});

/** Non-zero envelope code from the cloud. */
export class EufyCloudError extends Error {
  /**
   * @param {string} message
   * @param {number|undefined} code
   * @param {number|undefined} status
   */
  constructor(message, code, status) {
    super(message);
    this.name = 'EufyCloudError';
    this.code = code;
    this.status = status;
    /** @type {string|undefined} decrypted error payload, when the cloud sent one */
    this.data = undefined;
  }
}

/** The session is dead and could not be replaced without user interaction (captcha/2FA/no creds). */
export class SessionExpiredError extends Error {
  /** @param {string} message @param {object} [loginResult] */
  constructor(message, loginResult) {
    super(message);
    this.name = 'SessionExpiredError';
    this.loginResult = loginResult;
  }
}

export const PHONE_MODELS = [
  'Pixel 7',
  'Pixel 8',
  'Pixel 8 Pro',
  'SM-S911B',
  'SM-S918B',
  'SM-A546B',
  'CPH2451',
  'Pixel 9',
];

export const noopLog = { debug() {}, info() {}, warn() {}, error() {} };

/** @param {number|undefined} code @param {string|undefined} msg */
export function tokenRejected(code, msg) {
  return (
    code === ErrorCode.SESSION_KICKED ||
    /user_id is empty|invalid[^,]*\btoken\b|\btoken\b[^,]*(expired|error|not exist)|kicked|(?:\btoken\b|\bsession\b)[^,]*does not exist|unauthor/i.test(
      msg ?? '',
    )
  );
}

/**
 * Map an endpoint path to its mega service host prefix: `/app/house/x` → `house`,
 * `/passport/x` → `passport`, `/app/sendmsg/x` → `push`.
 * @param {string} path
 */
export function serviceOf(path) {
  const seg = path.split('/').filter(Boolean);

  if (seg[0] === 'app' && seg[1]) return seg[1] === 'sendmsg' ? 'push' : seg[1];

  if (seg[0] === 'v1' || seg[0] === 'v2' || seg[0] === 'v3')
    return seg[1] === 'app' && seg[2] ? seg[2] : seg[1];

  return seg[0] ?? 'openapi';
}

/** @param {unknown} v */
function paramString(v) {
  if (typeof v === 'string') return v;

  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint')
    return String(v);

  return v === undefined ? 'undefined' : JSON.stringify(v);
}

/**
 * `[{param_type, param_value}]` → `{ [paramType]: string }`. Non-string values are JSON-encoded
 * (objects) or stringified (numbers/booleans) so every value is a string.
 * @param {unknown} list
 * @returns {Record<string,string>}
 */
export function normaliseParams(list) {
  /** @type {Record<string,string>} */
  const out = {};

  if (!Array.isArray(list)) return out;
  for (const p of list) {
    if (p?.param_type == null || p.param_value == null) continue;
    out[String(p.param_type)] = paramString(p.param_value);
  }

  return out;
}

/** @param {any} raw */
function deviceTypeOf(raw) {
  return typeof raw.device_type === 'number'
    ? raw.device_type
    : Number(raw.device_type ?? NaN);
}

/**
 * Normalise one raw `get_devs_list` record.
 * @param {any} raw
 */
export function normaliseDevice(raw) {
  const sn = raw.device_sn;

  return {
    sn,
    name: raw.device_name ?? raw.device_alias_name ?? raw.alias_name ?? sn,
    model: raw.device_model ?? '',
    deviceType: deviceTypeOf(raw),
    stationSn: raw.station_sn || raw.parent_sn || sn,
    firmware: raw.main_sw_version ?? raw.deviceParams?.main_sw_version ?? '',
    params: normaliseParams(raw.params),
    raw,
  };
}

/** @param {string} text */
export function parseMaybeJson(text) {
  if (!text) return '';
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** @param {string} domain */
export function shardOfDomain(domain) {
  if (domain.includes('-eu-')) return 'eu-pr';

  if (domain.includes('-us-')) return 'us-pr';

  return undefined;
}

/**
 * Run `fn` over `items` one after another (order matters for the cloud, and a failure may need to
 * stop the rest), collecting the results.
 * @template T, R
 * @param {T[]} items
 * @param {(item: T) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
export async function inSequence(items, fn) {
  /** @type {R[]} */
  const out = [];

  await items.reduce(
    (chain, item) =>
      chain.then(async () => {
        out.push(await fn(item));
      }),
    Promise.resolve(),
  );

  return out;
}
