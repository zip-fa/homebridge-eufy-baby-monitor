// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
/**
 * The transport half of the eufy cloud client: account state and its persistence, the app's
 * headers, the ECDH key exchange, and one signed + encrypted POST with content-type probing.
 * Recovery from a dead session (re-login) lives in `index.js`, which extends this class.
 */
import { EventEmitter } from 'node:events';
import { rmSync } from 'node:fs';

import {
  EUFYLIFE_LOCAL_KEY_HEX,
  decryptBody,
  encryptBody,
  finishKeyExchange,
  gtoken,
  md5Hex,
  prepareKeyExchange,
  signedHeaders,
  withoutTokenEcho,
} from './crypto.js';
import {
  readStoreFile,
  usablePending,
  usableSession,
  writeStoreFile,
} from './store.js';
import {
  ErrorCode,
  EufyCloudError,
  PHONE_MODELS,
  noopLog,
  parseMaybeJson,
  shardOfDomain,
} from './util.js';

const APP_NAME = 'eufy_mega';
const APP_VERSION = '6.0.41_26142';
const OS_VERSION = '36';
const KEY_MAX_AGE_MS = 12 * 3600_000;
const HTTP_TIMEOUT_MS = 20_000;

/**
 * @typedef {{ status: 'ok' } | { status: 'captcha', captchaId: string, image: string, retry?: boolean }
 *   | { status: '2fa', method: string }} LoginResult
 * @typedef {{ code?: number, msg?: string, status?: number, data?: string }} Failure
 * @typedef {{ host: string, path: string, entry: import('./crypto.js').SessionKey,
 *   encBody: string, authed: boolean, headers?: Record<string,string> }} SignedRequest
 * @typedef {{ ok: true, data: any } | { ok: false, last: Failure,
 *   entry: import('./crypto.js').SessionKey }} SignedReply
 * @typedef {{ email: string, password: string, country?: string, storePath?: string,
 *   log?: { debug: Function, info: Function, warn: Function, error: Function },
 *   region?: 'eu-pr'|'us-pr', fetch?: typeof fetch, verifyMethod?: number }} CloudOptions
 */

/** @param {string} url */
function pathOf(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/**
 * The server key from a key/exchange reply, or a thrown error.
 * @param {{ status: number, data: any }} res
 * @returns {string}
 */
function serverPublicKeyOf(res) {
  const env = res.data;
  const key = env?.data?.server_public_key;

  if (res.status === 200 && env?.code === 0 && key) return key;
  const detail = env?.msg ?? String(res.data).slice(0, 160);

  throw new EufyCloudError(
    `key/exchange failed (${res.status}/${String(env?.code)}): ${withoutTokenEcho(detail)}`,
    env?.code,
    res.status,
  );
}

export class CloudTransport extends EventEmitter {
  /**
   * @param {CloudOptions} opts `verifyMethod`: 2FA delivery, 2 = email (default), 1 = SMS.
   *   `fetch` is injectable for tests.
   */
  constructor(opts) {
    super();
    this.email = opts.email;
    this.password = opts.password;
    this.country = String(opts.country ?? 'US').toUpperCase();
    this.storePath = opts.storePath;
    this.log = opts.log ?? noopLog;
    this.fetch = opts.fetch ?? globalThis.fetch;
    this.verifyMethod = opts.verifyMethod ?? 2;
    this.forcedRegion = opts.region;
    /** @type {string} */
    this.region = opts.region ?? 'us-pr';
    this.estimatedDomain = '';
    /** @type {string|undefined} */
    this.bootstrapDomain = undefined;
    /** @type {import('./crypto.js').SessionKey|undefined} */
    this.sessionKey = undefined;
    /** @type {Map<string, import('./crypto.js').SessionKey>} */
    this.hostKeys = new Map();
    /** @type {{ userId: string, accountUserId: string, authToken: string, geoKey?: string }|undefined} */
    this.auth = undefined;
    this.tokenExpiresAt = 0;
    this.pending2fa = false;
    this.pending2faMethod = 'email';
    /** @type {{ captchaId: string, image: string, retry?: boolean }|undefined} */
    this.pendingCaptcha = undefined;
    /** @type {Promise<LoginResult>|undefined} */
    this.loginInFlight = undefined;
    /** @type {Map<string,string>} */
    this.contentTypeByHost = new Map();
    /** @type {any} */
    this.memStore = undefined;
    /** @type {any[]|undefined} */
    this.devicesCache = undefined;

    const saved = this.loadStore();

    this.openudid =
      saved?.openudid ?? md5Hex(`eufy-mega:${this.email}`).slice(0, 16);
    this.phoneModel =
      saved?.phoneModel ??
      PHONE_MODELS[
        parseInt(md5Hex(this.openudid).slice(0, 8), 16) % PHONE_MODELS.length
      ];
    this.restore(saved);
  }

  /** eufy cloud user id (ap_cloud_user_id when present, else user_id). */
  get userId() {
    return this.auth?.userId;
  }

  /** The eufy account's own `user_id` (what `gtoken` is hashed from). */
  get accountUserId() {
    return this.auth?.accountUserId;
  }

  get authToken() {
    return this.auth?.authToken;
  }

  get loggedIn() {
    return !!this.auth && !!this.sessionKey && !this.pending2fa;
  }

  get pendingCaptchaId() {
    return this.pendingCaptcha?.captchaId;
  }

  /**
   * The sign-in step waiting for the user, if any (also after a restart, from the store).
   * @returns {LoginResult|undefined}
   */
  get pending() {
    if (this.pending2fa)
      return { status: '2fa', method: this.pending2faMethod };

    return this.pendingCaptcha
      ? { status: 'captcha', ...this.pendingCaptcha }
      : undefined;
  }

  /* ---------------- persistence ---------------- */

  get account() {
    return { emailHash: md5Hex(this.email), country: this.country };
  }

  loadStore() {
    if (!this.storePath) return this.memStore ?? null;

    return readStoreFile(this.storePath);
  }

  /** @param {any} data */
  writeStore(data) {
    if (!this.storePath) this.memStore = data;
    else writeStoreFile(this.storePath, data);
  }

  /** @param {any} saved */
  restore(saved) {
    const s = usableSession(saved, this.account);

    if (!s) {
      this.restorePending(saved);

      return false;
    }

    this.region = s.region ?? this.region;
    this.estimatedDomain = s.estimatedDomain ?? '';
    this.auth = {
      userId: s.userId,
      accountUserId: s.accountUserId,
      authToken: s.authToken,
      geoKey: s.geoKey,
    };
    this.tokenExpiresAt = s.tokenExpiresAt ?? 0;
    this.sessionKey = {
      keyIdent: s.keyIdent,
      shareKey: s.shareKey,
      createdAt: s.keyCreatedAt ?? Date.now(),
    };
    this.log.debug('[cloud] restored persisted session');

    return true;
  }

  /**
   * Pick up a captcha / 2FA step another process (the settings UI) started, with the key and
   * shard it used, so the answer completes that same login.
   * @param {any} saved
   */
  restorePending(saved) {
    /** @type {import('./store.js').Pending2fa|undefined} */
    const fa = usablePending(saved?.pending2fa, this.account);
    /** @type {import('./store.js').PendingCaptcha|undefined} */
    const cap = fa
      ? undefined
      : usablePending(saved?.pendingCaptcha, this.account);
    const rec = fa ?? cap;

    if (!rec) return;
    this.region = rec.region;
    this.estimatedDomain = rec.estimatedDomain;
    this.bootstrapDomain =
      rec.estimatedDomain && !rec.estimatedDomain.startsWith('mega-')
        ? rec.estimatedDomain
        : undefined;
    this.sessionKey = {
      keyIdent: rec.keyIdent,
      shareKey: rec.shareKey,
      createdAt: rec.keyCreatedAt,
    };

    if (fa) {
      this.auth = fa.auth;
      this.pending2fa = true;
      this.pending2faMethod = fa.method;
    } else if (cap) {
      const { captchaId, image, retry } = cap;

      this.pendingCaptcha = { captchaId, image, retry };
    }

    this.log.debug('[cloud] restored pending sign-in step');
  }

  persist() {
    this.writeStore({
      version: 1,
      openudid: this.openudid,
      phoneModel: this.phoneModel,
      ...this.storedState(),
    });
  }

  /** What to keep: the session, or the sign-in step waiting for the user. */
  storedState() {
    if (!this.sessionKey) return {};

    if (this.auth && !this.pending2fa) return { session: this.sessionRecord() };

    if (this.pending2fa && this.auth)
      return {
        pending2fa: {
          ...this.pendingBase(),
          method: this.pending2faMethod,
          auth: this.auth,
        },
      };

    return this.pendingCaptcha
      ? { pendingCaptcha: { ...this.pendingBase(), ...this.pendingCaptcha } }
      : {};
  }

  sessionRecord() {
    const auth = /** @type {NonNullable<typeof this.auth>} */ (this.auth);
    const key = /** @type {import('./crypto.js').SessionKey} */ (
      this.sessionKey
    );

    return {
      email: md5Hex(this.email),
      userId: auth.userId,
      accountUserId: auth.accountUserId,
      authToken: auth.authToken,
      geoKey: auth.geoKey,
      region: this.region,
      countryCode: this.country,
      estimatedDomain: this.estimatedDomain,
      shareKey: key.shareKey,
      keyIdent: key.keyIdent,
      keyCreatedAt: key.createdAt,
      tokenExpiresAt: this.tokenExpiresAt,
      savedAt: Date.now(),
    };
  }

  pendingBase() {
    const key = /** @type {import('./crypto.js').SessionKey} */ (
      this.sessionKey
    );

    return {
      email: md5Hex(this.email),
      countryCode: this.country,
      region: this.region,
      estimatedDomain: this.estimatedDomain,
      keyIdent: key.keyIdent,
      shareKey: key.shareKey,
      keyCreatedAt: key.createdAt,
      at: Date.now(),
    };
  }

  /** Forget the token + key and any pending step (keeps the device identity). */
  clearSession() {
    this.auth = undefined;
    this.sessionKey = undefined;
    this.hostKeys.clear();
    this.pending2fa = false;
    this.pendingCaptcha = undefined;
    this.persist();
  }

  /** Remove the persisted session file entirely (identity included). */
  forget() {
    this.auth = undefined;
    this.sessionKey = undefined;
    this.pending2fa = false;
    this.pendingCaptcha = undefined;

    if (this.storePath) rmSync(this.storePath, { force: true });
  }

  /* ---------------- HTTP plumbing ---------------- */

  baseHeaders() {
    return {
      'app-name': APP_NAME,
      'app-version': APP_VERSION,
      app_version: APP_VERSION,
      'os-type': 'android',
      os_type: 'android',
      'os-version': OS_VERSION,
      os_version: OS_VERSION,
      'phone-model': this.phoneModel,
      phone_model: this.phoneModel,
      'model-type': 'PHONE',
      country: this.country,
      ab_code: this.country,
      openudid: this.openudid,
      language: 'en',
      'test-flag': 'false',
      'user-agent': 'ktor-client',
      accept: 'application/json',
      'accept-charset': 'UTF-8',
    };
  }

  /** @returns {Record<string,string>} */
  authHeaders() {
    if (!this.auth) return {};

    return {
      'x-auth-token': this.auth.authToken,
      authorization: this.auth.authToken,
      gtoken: gtoken(this.auth.accountUserId || this.auth.userId),
    };
  }

  /**
   * One POST. Logged at debug with the endpoint, HTTP status, eufy code and latency only.
   * @param {string} url
   * @param {string|object} body
   * @param {Record<string,string>} headers
   * @returns {Promise<{ status: number, data: any }>}
   */
  async httpPost(url, body, headers) {
    const started = Date.now();
    const res = await this.fetch(url, {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    const data = parseMaybeJson(await res.text());

    this.log.debug(
      `[cloud] POST ${pathOf(url)} → HTTP ${res.status}, code ${String(data?.code ?? '-')}, ${Date.now() - started} ms`,
    );

    return { status: res.status, data };
  }

  async estimateDomain() {
    const res = await this.httpPost(
      `https://mega-${this.region}.eufy.com/passport/estimate_domain`,
      { ab: this.country.toLowerCase(), mode: 1 },
      { ...this.baseHeaders(), 'content-type': 'application/json' },
    );
    const d = res.data?.data ?? {};
    const domain = String(d.domain ?? d.host ?? '');

    this.estimatedDomain = domain;
    const shard = shardOfDomain(domain) ?? shardOfDomain(JSON.stringify(d));

    if (shard) this.region = shard;
    this.bootstrapDomain =
      domain && !domain.startsWith('mega-') ? domain : undefined;
    this.log.debug('[cloud] region', this.region, 'domain', domain);
  }

  /**
   * Where a key for `host` is exchanged, and the key already held for it.
   * @param {string} [host]
   */
  keyTarget(host) {
    if (host?.includes('.eufylife.com')) {
      return {
        eufylife: true,
        cached: this.hostKeys.get(host),
        url: `https://${host}/v3/openapi/oauth/key/exchange`,
      };
    }

    const kxHost =
      this.bootstrapDomain ?? `app-openapi-${this.region}.eufy.com`;

    return {
      eufylife: false,
      cached: this.sessionKey,
      url: `https://${kxHost}/openapi/oauth/key/exchange`,
    };
  }

  /** @param {string} [host] target host; eufylife hosts get their own key */
  async ensureSessionKey(host) {
    const target = this.keyTarget(host);

    if (target.cached && Date.now() - target.cached.createdAt < KEY_MAX_AGE_MS)
      return target.cached;
    const prep = prepareKeyExchange(
      target.eufylife ? EUFYLIFE_LOCAL_KEY_HEX : undefined,
    );
    const res = await this.httpPost(
      target.url,
      { client_public_key: prep.encryptedClientPublicKey },
      {
        ...this.baseHeaders(),
        ...prep.headers,
        ...this.authHeaders(),
        'content-type': 'application/json',
      },
    );
    const serverKey = serverPublicKeyOf(res);

    const entry = finishKeyExchange(prep, serverKey);

    if (host && target.eufylife) this.hostKeys.set(host, entry);
    else this.sessionKey = entry;

    return entry;
  }

  /** @param {string} host @param {string} path */
  contentTypeOrder(host, path) {
    const wantsText =
      path.includes('/passport/') || host.includes('.eufylife.com');
    const preferred =
      this.contentTypeByHost.get(host) ??
      (wantsText ? 'text/plain' : 'application/json');

    return preferred === 'text/plain'
      ? ['text/plain', 'application/json']
      : ['application/json', 'text/plain'];
  }

  /**
   * Encrypt and POST `body`, trying the content types in turn. No session recovery here.
   * @param {string} host
   * @param {string} path
   * @param {unknown} body
   * @param {{ authed: boolean, headers?: Record<string,string> }} opt
   * @returns {Promise<SignedReply>}
   */
  async sendSigned(host, path, body, opt) {
    const entry = await this.ensureSessionKey(host);
    const encBody = encryptBody(JSON.stringify(body ?? {}), entry.shareKey);

    return this.probe(
      { host, path, entry, encBody, ...opt },
      this.contentTypeOrder(host, path),
      {},
    );
  }

  /**
   * @param {SignedRequest} req
   * @param {string[]} order content types still to try
   * @param {Failure} last
   * @returns {Promise<SignedReply>}
   */
  async probe(req, order, last) {
    const [contentType, ...rest] = order;

    if (!contentType) return { ok: false, last, entry: req.entry };
    /** @type {Record<string,string>} */
    const headers = {
      ...this.baseHeaders(),
      'content-type': contentType,
      ...signedHeaders(req.entry, req.encBody),
      'x-replay-info': 'replay',
      ...req.headers,
    };

    if (req.authed) Object.assign(headers, this.authHeaders());
    const res = await this.httpPost(
      `https://${req.host}${req.path}`,
      req.encBody,
      headers,
    );
    const env = res.data;

    if (res.status === 200 && env?.code === 0) {
      this.contentTypeByHost.set(req.host, contentType);

      return { ok: true, data: this.decodeData(env.data, req.entry) };
    }

    const failure = this.failureOf(res, req.entry);
    const retryable =
      (res.status === 403 && env?.code === ErrorCode.SIGNATURE_INVALID) ||
      env?.code === ErrorCode.PROBE_RETRY ||
      res.status === 400;

    return retryable
      ? this.probe(req, rest, failure)
      : { ok: false, last: failure, entry: req.entry };
  }

  /**
   * @param {unknown} data
   * @param {import('./crypto.js').SessionKey} entry
   */
  decodeData(data, entry) {
    if (typeof data !== 'string' || data.length === 0) return data;
    const pt = decryptBody(data, entry.shareKey).toString('utf8');

    try {
      return JSON.parse(pt);
    } catch {
      return pt;
    }
  }

  /**
   * @param {{ status: number, data: any }} res
   * @param {import('./crypto.js').SessionKey} entry
   * @returns {Failure}
   */
  failureOf(res, entry) {
    const env = res.data;
    let detail =
      env?.msg ??
      String(
        typeof res.data === 'string' ? res.data : JSON.stringify(res.data),
      ).slice(0, 200);
    /** @type {string|undefined} */
    let data;

    if (typeof env?.data === 'string' && env.data.length > 0) {
      try {
        data = decryptBody(env.data, entry.shareKey).toString('utf8');
        detail = `${detail} | data=${data.slice(0, 300)}`;
      } catch {
        /* not decryptable */
      }
    }

    return {
      code: env?.code,
      msg: withoutTokenEcho(detail),
      status: res.status,
      data,
    };
  }
}
