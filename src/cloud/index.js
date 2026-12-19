// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
/**
 * eufy cloud v6 ("Mega") HTTP API client.
 *
 * Login flow:
 *   1. estimate_domain (no auth) on mega-{shard}.eufy.com → the account's region shard.
 *   2. ECDH key exchange on app-openapi-{shard}.eufy.com → shareKey + X-Key-Ident that sign
 *      and encrypt every later call.
 *   3. /passport/login on app-passport-{shard}.eufy.com with the password encrypted against the
 *      server's static P-256 key. Captcha (100032/100033) and 2FA (fa_info) are surfaced to the
 *      caller, and stored, so another process (the settings UI) can finish the same login.
 *   4. Re-exchange the key WITH the token (the gateway binds key-ident ↔ user), persist both.
 *   5. Authed data calls on app-{service}-{shard}.eufy.com.
 *
 * Transport, key exchange and persistence are in `transport.js`; pure helpers in `util.js`.
 */
import { encryptLoginPassword } from './crypto.js';
import { CloudTransport } from './transport.js';
import {
  ErrorCode,
  EufyCloudError,
  SessionExpiredError,
  inSequence,
  normaliseDevice,
  normaliseParams,
  serviceOf,
  tokenRejected,
} from './util.js';

export {
  ErrorCode,
  EufyCloudError,
  SessionExpiredError,
  normaliseDevice,
  normaliseParams,
  serviceOf,
  tokenRejected,
};

/** @typedef {import('./transport.js').LoginResult} LoginResult */
/** @typedef {import('./transport.js').Failure} Failure */
/**
 * @typedef {{ authed?: boolean, headers?: Record<string,string>,
 *   retried?: { identity?: boolean, reauth?: boolean } }} PostOptions
 */

/** @param {Failure} last */
function isIdentityError(last) {
  return (
    last.code === ErrorCode.IDENTITY_KEY_STALE ||
    /identity error/i.test(last.msg ?? '')
  );
}

/**
 * Whether a failed call means the key ident is stale, the token is dead, or neither.
 * @param {boolean} authed
 * @param {Failure} last
 * @returns {'identity'|'token'|'other'}
 */
function failureKind(authed, last) {
  if (!authed) return 'other';

  if (isIdentityError(last)) return 'identity';

  return last.status === 401 && tokenRejected(last.code, last.msg)
    ? 'token'
    : 'other';
}

/** @param {string} path @param {Failure} last */
function failedMessage(path, last) {
  return `${path} failed (${last.status}/${last.code}): ${last.msg}`;
}

/** @param {any} res the decoded /passport/login reply */
function authFromLogin(res) {
  const userId = res?.ap_cloud_user_id ?? res?.user_id;
  const authToken = res?.auth_token ?? res?.token;

  if (!userId || !authToken)
    throw new EufyCloudError('login returned no session', undefined, 200);

  return {
    userId,
    accountUserId: res.user_id ?? userId,
    authToken,
    geoKey: res.geo_key,
  };
}

/** @param {unknown} e */
const isCaptchaError = (e) => {
  const code = /** @type {any} */ (e)?.code;

  return (
    code === ErrorCode.CAPTCHA_REQUIRED || code === ErrorCode.CAPTCHA_WRONG
  );
};

/** Automatic re-login hold-off after a rejected token: starts here, doubles per repeat, up to the max. */
export const RELOGIN_HOLD_MIN_MS = 60_000;
export const RELOGIN_HOLD_MAX_MS = 30 * 60_000;
/** Quiet time (no rejected token, no re-login) after which the hold-off resets to the minimum. */
export const RELOGIN_HEALTHY_MS = 10 * 60_000;
/** A DSK key that expires within this window is refreshed (and rotated, if the server hands it back). */
export const DSK_REFRESH_MARGIN_S = 5 * 60;

export class EufyCloud extends CloudTransport {
  /**
   * @param {ConstructorParameters<typeof CloudTransport>[0] & { now?: () => number }} opts
   *   `now`: clock in epoch ms (tests); defaults to Date.now
   */
  constructor(opts) {
    super(opts);
    this.now = opts.now ?? (() => Date.now());
    /** @type {number|undefined} when the last automatic re-login was attempted */
    this.lastReloginAt = undefined;
    /** last re-login or rejected token; the hold-off resets after RELOGIN_HEALTHY_MS without one */
    this.lastAuthTroubleAt = -Infinity;
    this.reloginHoldMs = RELOGIN_HOLD_MIN_MS;
    this.contentionWarned = false;
  }

  /**
   * Signed + encrypted POST with content-type probing, identity-key recovery and one re-login.
   * @param {string} host
   * @param {string} path
   * @param {unknown} body
   * @param {PostOptions} [opt]
   * @returns {Promise<any>}
   */
  async postSigned(host, path, body = {}, opt = {}) {
    const authed = opt.authed ?? true;
    const retried = opt.retried ?? {};
    const sentToken = authed ? this.auth?.authToken : undefined;
    const reply = await this.sendSigned(host, path, body, {
      authed,
      headers: opt.headers,
    });

    if (reply.ok) return reply.data;
    const { last } = reply;
    const kind = failureKind(authed, last);

    if (
      kind === 'identity' &&
      (await this.mayRenewKey(host, reply.entry, retried))
    )
      return this.postSigned(host, path, body, {
        ...opt,
        retried: { ...retried, identity: true },
      });

    if (kind !== 'other')
      return this.recoverToken({ host, path, body, opt, sentToken, last });

    const err = new EufyCloudError(
      failedMessage(path, last),
      last.code,
      last.status,
    );

    err.data = last.data;
    throw err;
  }

  /**
   * One key renewal per call, and only for a signed-in session.
   * @param {string} host
   * @param {import('./crypto.js').SessionKey} entry
   * @param {{ identity?: boolean }} retried
   */
  async mayRenewKey(host, entry, retried) {
    if (retried.identity || !this.auth) return false;

    return this.renewKey(host, entry);
  }

  /**
   * Replace a key the gateway no longer knows. Returns false when that fails too.
   * @param {string} host
   * @param {import('./crypto.js').SessionKey} entry the key that was refused
   */
  async renewKey(host, entry) {
    this.log.debug('[cloud] identity error → re-exchanging key');

    if (host.includes('.eufylife.com')) this.hostKeys.delete(host);
    else if (this.sessionKey === entry) this.sessionKey = undefined;
    try {
      await this.ensureSessionKey(host);
      this.persist();

      return true;
    } catch {
      return false;
    }
  }

  canRelogin() {
    return (
      !this.pending2fa &&
      Boolean(this.email && this.password) &&
      !this.loginInFlight
    );
  }

  /** Milliseconds until another automatic re-login is allowed (0 = allowed now). */
  reloginHeldForMs() {
    if (this.lastReloginAt === undefined) return 0;

    return Math.max(0, this.lastReloginAt + this.reloginHoldMs - this.now());
  }

  /** Record an automatic re-login: the hold-off doubles, unless the session had been healthy. */
  noteRelogin() {
    const t = this.now();
    const healthy =
      this.lastReloginAt === undefined ||
      t - this.lastAuthTroubleAt >= RELOGIN_HEALTHY_MS;

    if (healthy) this.contentionWarned = false;
    this.reloginHoldMs = healthy
      ? RELOGIN_HOLD_MIN_MS
      : Math.min(this.reloginHoldMs * 2, RELOGIN_HOLD_MAX_MS);
    this.lastReloginAt = t;
    this.lastAuthTroubleAt = t;
  }

  /**
   * A rejected token while automatic re-login is held off: warn once, then fail the call.
   * @param {string} path @param {Failure} last @param {number} waitMs
   */
  heldOff(path, last, waitMs) {
    this.lastAuthTroubleAt = this.now();

    if (!this.contentionWarned) {
      this.contentionWarned = true;
      this.log.warn(
        '[cloud] eufy keeps rejecting the session right after re-login. Another app or Homebridge ' +
          'instance may be using this account/openudid; give this plugin its own eufy account.',
      );
    }

    return new SessionExpiredError(
      `${failedMessage(path, last)}; automatic re-login held off for another ${Math.ceil(waitMs / 1000)} s`,
    );
  }

  /**
   * The token was refused: retry with a newer one, or log in again with the password.
   * @param {{ host: string, path: string, body: unknown, opt: PostOptions,
   *   sentToken: string|undefined, last: Failure }} ctx
   */
  async recoverToken({ host, path, body, opt, sentToken, last }) {
    const retried = opt.retried ?? {};
    const again = { ...opt, retried: { ...retried, reauth: true } };

    if (retried.reauth) {
      this.lastAuthTroubleAt = this.now();
      throw new SessionExpiredError(failedMessage(path, last));
    }

    if (this.auth && this.auth.authToken !== sentToken)
      return this.postSigned(host, path, body, again);

    if (!this.canRelogin())
      throw new SessionExpiredError(failedMessage(path, last));
    const waitMs = this.reloginHeldForMs();

    if (waitMs > 0) throw this.heldOff(path, last, waitMs);
    this.noteRelogin();
    this.log.info('[cloud] session rejected — logging in again');
    this.clearSession();
    const r = await this.login();

    if (r.status === 'ok') return this.postSigned(host, path, body, again);
    this.emit('loginRequired', r);
    throw new SessionExpiredError(
      `session expired and re-login needs ${r.status}`,
      r,
    );
  }

  /* ---------------- login ---------------- */

  /**
   * @param {{ verifyCode?: string, captchaId?: string, answer?: string }} o
   */
  loginBody(o) {
    const { clientPublicKeyHex, encryptedPassword } = encryptLoginPassword(
      this.password,
    );
    const base = {
      email: this.email,
      password: encryptedPassword,
      ab: this.country,
      client_secret_info: { public_key: clientPublicKeyHex },
    };

    if (o.verifyCode)
      return { ...base, verify_code: o.verifyCode, login_id: '' };

    return {
      ...base,
      answer: o.captchaId ? (o.answer ?? '') : '',
      captcha_id: o.captchaId ?? '',
      verify_code: '',
      login_id: '',
    };
  }

  /**
   * Log in (or reuse the persisted session without any network call).
   * @returns {Promise<LoginResult>}
   */
  async login() {
    if (this.loggedIn) {
      this.log.info('[cloud] session reused');

      return { status: 'ok' };
    }

    if (this.loginInFlight) return this.loginInFlight;

    return this.attemptLogin(() => this.loginBody({}));
  }

  /**
   * @param {string} captchaId
   * @param {string} answer
   * @returns {Promise<LoginResult>}
   */
  async solveCaptcha(captchaId, answer) {
    const id = captchaId || this.pendingCaptchaId;

    if (!id) throw new Error('no pending captcha — call login() first');

    return this.attemptLogin(() => this.loginBody({ captchaId: id, answer }));
  }

  /**
   * @param {string} code
   * @returns {Promise<LoginResult>}
   */
  async submitVerifyCode(code) {
    if (!this.pending2fa)
      throw new Error('no pending 2FA — call login() first');

    return this.attemptLogin(() =>
      this.loginBody({ verifyCode: String(code) }),
    );
  }

  /** @param {() => Record<string, unknown>} makeBody */
  attemptLogin(makeBody) {
    this.loginInFlight = this.loginRoundTrip(makeBody()).finally(() => {
      this.loginInFlight = undefined;
    });

    return this.loginInFlight;
  }

  /**
   * @param {Record<string, unknown>} body
   * @returns {Promise<LoginResult>}
   */
  async loginRoundTrip(body) {
    if (!this.email || !this.password)
      throw new Error('email and password are required');

    // Discover the shard once per fresh login; captcha/2FA continuations reuse the same key + shard.
    if (!this.forcedRegion && !this.sessionKey) await this.estimateDomain();
    await this.ensureSessionKey();
    const passportHost = `app-passport-${this.region}.eufy.com`;
    let res;

    try {
      res = await this.postSigned(passportHost, '/passport/login', body, {
        authed: !!this.auth,
      });
    } catch (e) {
      if (isCaptchaError(e))
        return this.startCaptcha(
          passportHost,
          /** @type {any} */ (e).code === ErrorCode.CAPTCHA_WRONG,
        );
      throw e;
    }

    const auth = authFromLogin(res);

    if (!body.verify_code && res.fa_info?.info)
      return this.startTwoFactor(auth);

    return this.finishLogin(auth, res);
  }

  /**
   * @param {string} passportHost
   * @param {boolean} retry the previous answer was wrong
   * @returns {Promise<LoginResult>}
   */
  async startCaptcha(passportHost, retry) {
    const cap = await this.postSigned(
      passportHost,
      '/passport/generate/captcha',
      {},
      { authed: false },
    );

    this.pendingCaptcha = { captchaId: cap.captcha_id, image: cap.item, retry };
    this.persist();
    this.log.info('[cloud] eufy requires a captcha');
    const r = /** @type {const} */ ({
      status: 'captcha',
      captchaId: cap.captcha_id,
      image: cap.item,
      retry,
    });

    this.emit('captcha', r);

    return r;
  }

  /**
   * The password was right but eufy wants a code: have it sent, and hold the limited token.
   * @param {{ userId: string, accountUserId: string, authToken: string, geoKey?: string }} auth
   * @returns {Promise<LoginResult>}
   */
  async startTwoFactor(auth) {
    this.auth = auth;
    this.pendingCaptcha = undefined;
    this.pending2fa = true;
    await this.postSigned(
      `app-push-${this.region}.eufy.com`,
      '/app/sendmsg/verify_code',
      {
        biz_type: 1004,
        message_type: this.verifyMethod,
        transaction: Date.now().toString(),
      },
    );
    const method = this.verifyMethod === 1 ? 'sms' : 'email';

    this.pending2faMethod = method;
    this.persist();
    this.log.info(`[cloud] eufy requires 2FA, code sent by ${method}`);
    const r = /** @type {const} */ ({ status: '2fa', method });

    this.emit('2fa', r);

    return r;
  }

  /**
   * @param {{ userId: string, accountUserId: string, authToken: string, geoKey?: string }} auth
   * @param {any} res
   * @returns {Promise<LoginResult>}
   */
  async finishLogin(auth, res) {
    this.pendingCaptcha = undefined;
    this.pending2fa = false;
    this.auth = auth;
    this.tokenExpiresAt = Number(res.token_expires_at ?? 0) || 0;
    // Re-exchange WITH the token so the gateway binds the key-ident to the user.
    this.sessionKey = undefined;
    this.hostKeys.clear();
    await this.ensureSessionKey();
    this.persist();
    this.log.info('[cloud] login ok');
    this.emit('login');

    return { status: 'ok' };
  }

  /** Ensure a usable session, throwing if user interaction is needed. */
  async ensureLoggedIn() {
    if (this.loggedIn) return;
    const r = await this.login();

    if (r.status !== 'ok') {
      this.emit('loginRequired', r);
      throw new SessionExpiredError(`login needs ${r.status}`, r);
    }
  }

  /* ---------------- API ---------------- */

  /**
   * Generic signed + encrypted v6 call. `endpoint` is a path (`/app/house/get_devs_list` → host
   * app-house-{shard}.eufy.com) or a full `https://host/path` URL. Returns the decoded `data`.
   * @param {string} endpoint
   * @param {unknown} [body]
   * @param {{ host?: string, headers?: Record<string,string> }} [opts]
   */
  async request(endpoint, body = {}, opts = {}) {
    await this.ensureLoggedIn();
    let host = opts.host;
    let path = endpoint;

    if (/^https?:\/\//.test(endpoint)) {
      const u = new URL(endpoint);

      host = u.host;
      path = u.pathname + u.search;
    }

    host ??= `app-${serviceOf(path)}-${this.region}.eufy.com`;

    return this.postSigned(host, path, body, { headers: opts.headers });
  }

  /** The security-app (eufylife) host for this shard. */
  securityAppHost() {
    const shard = this.region.split('-')[0];

    return shard === 'us'
      ? 'security-app.eufylife.com'
      : `security-app-${shard}.eufylife.com`;
  }

  /** `get_devs_list` request bodies: no house, then each house. */
  async houseBodies() {
    /** @type {object[]} */
    const bodies = [{}];

    try {
      const houses = await this.request('/app/house/get_house_list', {});

      for (const h of houses?.house_infos ?? [])
        bodies.push({ house_id: h.house_id });
    } catch (e) {
      if (e instanceof SessionExpiredError) throw e;
      this.log.debug(
        '[cloud] get_house_list failed:',
        /** @type {Error} */ (e).message,
      );
    }

    return bodies;
  }

  /** Raw `get_devs_list` records across all houses, deduped by serial. */
  async listRawDevices() {
    const bodies = await this.houseBodies();
    // A dead session stops the sequence; any other failure is kept for later.
    const replies = await inSequence(bodies, (body) =>
      this.request('/app/house/get_devs_list', body).then(
        (value) => ({ value, error: undefined }),
        (/** @type {Error} */ error) => {
          if (error instanceof SessionExpiredError) throw error;

          return { value: undefined, error };
        },
      ),
    );
    const good = replies.filter((r) => !r.error);

    if (!good.length && replies[0]?.error) throw replies[0].error;
    /** @type {Map<string, any>} */
    const seen = new Map();

    for (const raw of good.flatMap((r) => r.value?.devices ?? []))
      if (raw?.device_sn && !seen.has(raw.device_sn))
        seen.set(raw.device_sn, raw);
    this.devicesCache = [...seen.values()];

    return this.devicesCache;
  }

  /** Normalised device list. */
  async listDevices() {
    return (await this.listRawDevices()).map(normaliseDevice);
  }

  /**
   * Fresh DSK key(s) for P2P cloud lookup. `invalidDsk` names a key the server should rotate.
   * @param {Array<{ sn: string, category?: string, invalidDsk?: string }>} stations
   * @returns {Promise<Record<string, { dskKey: string, expiration: number }>>}
   */
  async getDskKeys(stations) {
    const res = await this.request('/app/devicerelation/get_dsk_keys', {
      device_dsks: stations.map((s) => ({
        invalid_dsk: s.invalidDsk ?? '',
        device_sn: s.sn,
        category: s.category || 'eufy_security',
      })),
      invalid_dsks: Object.fromEntries(
        stations.map((s) => [s.sn, s.invalidDsk ?? '']),
      ),
      station_sns: stations.map((s) => s.sn),
    });
    /** @type {Record<string, { dskKey: string, expiration: number }>} */
    const out = {};

    for (const k of res?.device_dsks ?? [])
      out[k.device_sn] = { dskKey: k.dsk_key, expiration: k.expiration };

    return out;
  }

  /**
   * Raw station record for `sn` (for the E21, the device record itself), augmented with
   * `dsk_key` / `dsk_expiration` from get_dsk_keys when the record lacks them.
   * @param {string} sn
   */
  async getStation(sn) {
    const list = await this.listRawDevices();
    const dev = list.find((d) => d.device_sn === sn);

    if (!dev)
      throw new Error(`device ${sn.slice(0, 4)}… not found on this account`);
    const stationSn = dev.station_sn || dev.parent_sn || sn;
    const station = { ...(list.find((d) => d.device_sn === stationSn) ?? dev) };

    if (!station.dsk_key || this.dskExpiring(station.dsk_expiration))
      await this.addDskKey(station, stationSn);

    return station;
  }

  /**
   * Whether a DSK expiry (unix seconds) is past or within DSK_REFRESH_MARGIN_S. Unknown → false.
   * @param {unknown} expiration
   */
  dskExpiring(expiration) {
    const exp = Number(expiration);

    if (!Number.isFinite(exp) || exp <= 0) return false;

    return exp - this.now() / 1000 <= DSK_REFRESH_MARGIN_S;
  }

  /**
   * One get_dsk_keys round; asks once more, naming the key as invalid, when the server hands back a
   * key that is itself expiring.
   * @param {any} station
   * @param {string} stationSn
   */
  async fetchDskKey(station, stationSn) {
    const ask = async (/** @type {string|undefined} */ invalidDsk) => {
      const keys = await this.getDskKeys([
        { sn: stationSn, category: station.category, invalidDsk },
      ]);

      return Object.hasOwn(keys, stationSn) ? keys[stationSn] : undefined;
    };
    const k = await ask(undefined);

    if (!k?.dskKey || !this.dskExpiring(k.expiration)) return k;
    this.log.debug(
      '[cloud] get_dsk_keys returned an expiring key; rotating it',
    );

    return (await ask(k.dskKey)) ?? k;
  }

  /**
   * @param {any} station
   * @param {string} stationSn
   */
  async addDskKey(station, stationSn) {
    try {
      const k = await this.fetchDskKey(station, stationSn);

      if (k) {
        station.dsk_key = k.dskKey;
        station.dsk_expiration = k.expiration;
      }
    } catch (e) {
      if (e instanceof SessionExpiredError) throw e;
      this.log.warn(
        '[cloud] get_dsk_keys failed:',
        /** @type {Error} */ (e).message,
      );
    }
  }

  /**
   * Thing description (product data-point metadata) for the device's model, or null.
   * @param {string} sn
   */
  async getThings(sn) {
    const list = this.devicesCache ?? (await this.listRawDevices());
    const dev = list.find((d) => d.device_sn === sn);
    const code = dev?.device_model ?? sn;
    const res = await this.request('/app/things/get_things_list', {
      product_codes: [code],
      code_time_map: {},
    });
    const things = Array.isArray(res?.things_list) ? res.things_list : [];

    return (
      things.find(
        (/** @type {any} */ t) => t?.profile?.product_code === code,
      ) ??
      things[0] ??
      null
    );
  }

  /**
   * Live param list (owner-only; shared accounts get code 20004).
   * @param {string} sn
   */
  async getDeviceParams(sn) {
    const res = await this.request('/app/devicemanage/get_device_param_list', {
      device_sns: [sn],
    });
    const list = Array.isArray(res)
      ? res
      : (res?.params ?? res?.param_list ?? res?.device_params ?? []);

    return normaliseParams(list);
  }

  /**
   * Register an FCM token with the eufy cloud (mega + security-app), as the app does.
   * @param {string} token
   */
  async registerPushToken(token) {
    await this.request('/app/push/register_push_token', {
      is_notification_enable: true,
      token,
      voip_token: '',
    });
    const host = this.securityAppHost();
    const calls = [
      {
        path: '/v1/apppush/register_push_token',
        body: {
          is_notification_enable: true,
          token,
          transaction: String(Date.now()),
        },
      },
      {
        path: '/v1/app/review/app_push_check',
        body: { app_type: 'eufySecurity', transaction: String(Date.now()) },
      },
    ];

    // Best-effort: the security-app host binds the token for eufy Security devices; failures are not fatal.
    await inSequence(calls, ({ path, body }) =>
      this.request(path, body, { host }).catch((/** @type {Error} */ e) => {
        this.log.debug(`[cloud] ${path} failed: ${e.message}`);
      }),
    );
  }
}

export default EufyCloud;
