// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
/**
 * EufyPush — FCM registration + MCS push socket + eufy push-token registration + event decode.
 *
 *   const push = new EufyPush({ cloud, storePath, log });
 *   push.on('event', ({ sn, type, name, time, raw }) => …);
 *   await push.start();   // resolves once the MCS socket is logged in
 *   push.stop();
 *
 * Other events: 'connect', 'disconnect', 'message' (every decoded data stanza, incl. non-event pushes),
 * 'error' (only emitted when someone listens).
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

import { maskSerial, redact } from '../util/log.js';

import { envelopeFromAppData, decodeEufyPush } from './decode.js';
import { registerFcm } from './fcm.js';
import { McsClient } from './mcs.js';

export {
  EVENT_NAMES,
  eventName,
  decodeEufyPush,
  envelopeFromAppData,
} from './decode.js';

const STORE_KEY = 'push';
const MAX_LOGIN_FAILURES = 3;
const START_TIMEOUT_MS = 45_000;

/** @typedef {import('./proto.js').DataMessage} DataMessage */
/** @typedef {import('../util/log.js').EventLog} EventLog */
/**
 * State of one start() attempt: settles the start() promise once, later errors go to 'error'.
 * @typedef {object} StartAttempt
 * @property {boolean} settled
 * @property {boolean} reRegistered
 * @property {(err?: Error) => void} settle
 */

/** Show only the first 6 characters of a token / credential. @param {string|undefined} s */
export function maskSecret(s) {
  return typeof s === 'string' && s.length > 10 ? `${s.slice(0, 6)}…` : '***';
}

/** @param {unknown} e */
const errorText = (e) => (e instanceof Error ? e.message : String(e));

/** eufy cloud error code (EufyCloudError.code) or HTTP-ish status, if any. @param {unknown} e */
function errorCode(e) {
  if (typeof e !== 'object' || e === null || !('code' in e)) return 'n/a';

  return String(e.code);
}

/**
 * eufy cloud calls that bind the FCM token to the account (reference: MegaHttpClient.registerPushToken).
 * `endpoint` is the path; `opts` tells the cloud module which host family to sign/send it to:
 *   { service: 'push' }           → https://app-push-{region}.eufy.com (mega v6 gateway)
 *   { host: 'security-app' }      → https://security-app[-{shard}].eufylife.com (own ECDH key)
 * @param {string} token
 */
export function pushRegistrationCalls(token) {
  const tx = String(Date.now());

  return [
    {
      endpoint: '/app/push/register_push_token',
      body: { is_notification_enable: true, token, voip_token: '' },
      opts: { service: 'push' },
      required: true,
    },
    {
      endpoint: '/v1/apppush/register_push_token',
      body: { is_notification_enable: true, token, transaction: tx },
      opts: { host: 'security-app' },
      required: false,
    },
    {
      endpoint: '/v1/app/review/app_push_check',
      body: { app_type: 'eufySecurity', transaction: tx },
      opts: { host: 'security-app' },
      required: false,
    },
  ];
}

/** Resolve storePath to a JSON file (a directory gets `eufy-push.json` inside it). @param {string} p */
function resolveStoreFile(p) {
  if (!p) return undefined;
  try {
    if (fs.statSync(p).isDirectory()) return path.join(p, 'eufy-push.json');
  } catch {
    /* does not exist yet */
  }

  if (p.endsWith('/') || p.endsWith(path.sep))
    return path.join(p, 'eufy-push.json');

  return p;
}

export class EufyPush extends EventEmitter {
  /**
   * @param {{ cloud: any, storePath?: string, mcsOptions?: object, eventLog?: EventLog, log?: { debug: Function, info: Function, warn: Function, error: Function } }} opts
   */
  constructor({ cloud, storePath, log, mcsOptions, eventLog }) {
    super();
    /** Optional JSONL diagnostics sink: every raw push and decoded event. */
    this.eventLog = eventLog;
    /** Test hook: extra McsClient options (e.g. connectFn). */
    this.mcsOptions = mcsOptions ?? {};
    this.cloud = cloud;
    this.storeFile = resolveStoreFile(storePath ?? '');
    this.log = log ?? { debug() {}, info() {}, warn() {}, error() {} };
    /** @type {McsClient|undefined} */
    this.mcs = undefined;
    this.stopped = true;
    /** @type {{ creds?: import('./fcm.js').FcmCredentials, persistentIds?: string[], registered?: { token: string, at: number } }} */
    this.state = {};
  }

  /** True while the MCS socket is logged in. */
  get connected() {
    return !!this.mcs?.loggedIn;
  }

  /** The FCM token (after start). */
  get token() {
    return this.state.creds?.fcmToken;
  }

  // ───────────── persistence ─────────────

  loadState() {
    if (!this.storeFile) return {};
    try {
      const all = JSON.parse(fs.readFileSync(this.storeFile, 'utf8'));

      return (all && typeof all === 'object' && all[STORE_KEY]) || {};
    } catch {
      return {};
    }
  }

  saveState() {
    if (!this.storeFile) return;
    try {
      let all = {};

      try {
        all = JSON.parse(fs.readFileSync(this.storeFile, 'utf8')) ?? {};
      } catch {
        /* new file */
      }

      all[STORE_KEY] = this.state;
      fs.mkdirSync(path.dirname(this.storeFile), { recursive: true });
      const tmp = `${this.storeFile}.${process.pid}.tmp`;

      fs.writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.storeFile);
    } catch (e) {
      this.log.warn(
        `[push] could not persist push state: ${/** @type {Error} */ (e).message}`,
      );
    }
  }

  // ───────────── lifecycle ─────────────

  /** False once stop() was called (a method, so checks after an await are not narrowed away). */
  isRunning() {
    return !this.stopped;
  }

  /** FCM checkin/register (or reuse), eufy token registration, MCS connect. */
  async start() {
    this.stopped = false;
    this.state = this.loadState();
    const c = this.state.creds;

    if (!c?.fcmToken || !c.androidId || !c.securityToken) {
      await this.registerNewCredentials();
    } else {
      this.log.debug(
        `[push] reusing stored FCM credentials (token ${maskSecret(c.fcmToken)})`,
      );
    }

    await this.registerWithEufySafe();

    if (this.isRunning()) await this.connectMcs();
  }

  /** registerWithEufy, but a failure only warns and retries later (the socket still comes up). */
  async registerWithEufySafe() {
    clearTimeout(this.eufyRetryTimer);
    try {
      await this.registerWithEufy();
      this.eufyRetryMs = 0;
    } catch (e) {
      this.eufyRetryMs = Math.min((this.eufyRetryMs || 30_000) * 2, 3_600_000);
      this.log.warn(
        `[push] eufy push-token registration failed (retry in ${Math.round(this.eufyRetryMs / 1000)} s): ${errorText(e)}`,
      );

      if (this.isRunning()) {
        this.eufyRetryTimer = setTimeout(
          () => void this.registerWithEufySafe(),
          this.eufyRetryMs,
        );
        this.eufyRetryTimer.unref();
      }
    }
  }

  async registerNewCredentials() {
    this.log.debug('[push] registering new FCM credentials');
    const creds = await registerFcm(this.log);

    this.state = { creds, persistentIds: [] };
    this.saveState();
    this.log.info(
      `[push] FCM registration complete (token ${maskSecret(creds.fcmToken)})`,
    );
  }

  /** Tell the eufy cloud to push this account's events to our token. Best-effort for optional calls. */
  async registerWithEufy() {
    const token = /** @type {string} */ (this.state.creds?.fcmToken);

    if (!this.cloud) {
      this.log.warn(
        '[push] no cloud client: FCM token not registered with eufy',
      );

      return;
    }

    if (typeof this.cloud.registerPushToken === 'function') {
      await this.registerCall('registerPushToken', () =>
        this.cloud.registerPushToken(token),
      );
    } else {
      // Sequential on purpose: the optional security-app calls follow the required one.
      await pushRegistrationCalls(token).reduce(
        (prev, call) =>
          prev.then(() =>
            this.registerCall(
              call.endpoint,
              () => this.cloud.request(call.endpoint, call.body, call.opts),
              call.required,
            ),
          ),
        Promise.resolve(),
      );
    }

    this.state.registered = { token: token.slice(0, 12), at: Date.now() };
    this.saveState();
    this.log.info(
      `[push] FCM token ${maskSecret(token)} registered with eufy cloud`,
    );
  }

  /**
   * Run one eufy registration call and log its outcome. Required calls rethrow on failure.
   * @param {string} endpoint @param {() => Promise<unknown>} fn @param {boolean} [required]
   */
  async registerCall(endpoint, fn, required = true) {
    try {
      await fn();
      this.log.info(`[push] eufy ${endpoint} ok`);
    } catch (e) {
      const msg = `[push] eufy ${endpoint} failed (code ${errorCode(e)}): ${errorText(e)}`;

      if (required) throw new Error(msg, { cause: e });
      this.log.info(msg);
    }
  }

  /** Connect MCS; resolves on first successful login. Re-registers FCM once if creds are rejected. */
  connectMcs() {
    return new Promise((resolve, reject) => {
      /** @type {StartAttempt} */
      const attempt = {
        settled: false,
        reRegistered: false,
        settle: (err) => {
          if (attempt.settled) {
            if (err) this.emitError(err);

            return;
          }

          attempt.settled = true;
          clearTimeout(timer);

          if (err) reject(err);
          else resolve(undefined);
        },
      };
      const timer = setTimeout(() => {
        if (attempt.settled) return;
        this.log.warn(
          '[push] MCS not connected yet; continuing to retry in the background',
        );
        attempt.settle();
      }, START_TIMEOUT_MS);

      timer.unref();
      this.openMcs(attempt);
    });
  }

  /** @param {StartAttempt} attempt */
  openMcs(attempt) {
    const creds = /** @type {import('./fcm.js').FcmCredentials} */ (
      this.state.creds
    );
    const mcs = new McsClient(creds, {
      ...this.mcsOptions,
      log: this.log,
      persistentIds: this.state.persistentIds ?? [],
    });

    this.mcs = mcs;
    mcs.on('connect', () => {
      this.state.persistentIds = mcs.getPersistentIds();
      this.saveState();
      this.emit('connect');
      attempt.settle();
    });
    mcs.on('disconnect', () => this.emit('disconnect'));
    mcs.on('data', (/** @type {DataMessage} */ stanza) =>
      this.onStanza(stanza),
    );
    mcs.on('loginFailed', (/** @type {number} */ count) => {
      void this.onLoginFailed(mcs, count, attempt);
    });
    mcs.connect();
  }

  /**
   * The first login after check-in is sometimes rejected, so only act after a few failures:
   * register new FCM credentials once, then give up.
   * @param {McsClient} mcs @param {number} count @param {StartAttempt} attempt
   */
  async onLoginFailed(mcs, count, attempt) {
    if (count < MAX_LOGIN_FAILURES) return;
    mcs.close();

    if (attempt.reRegistered || !this.isRunning()) {
      attempt.settle(new Error('MCS login keeps failing'));

      return;
    }

    attempt.reRegistered = true;
    this.log.warn('[push] FCM credentials rejected; registering new ones');
    try {
      await this.registerNewCredentials();
      await this.registerWithEufySafe();

      if (this.isRunning()) this.openMcs(attempt);
    } catch (e) {
      attempt.settle(e instanceof Error ? e : new Error(String(e)));
    }
  }

  /** @param {DataMessage} stanza */
  onStanza(stanza) {
    const env = envelopeFromAppData(stanza.appData);
    const meta = {
      persistentId: stanza.persistentId,
      from: stanza.from,
      category: stanza.category,
      sent: stanza.sent,
      ttl: stanza.ttl,
    };

    // Envelope form of app_data, so EventLog's key-based redaction masks serials and tokens.
    this.eventLog?.write('push.raw', { ...meta, data: env });
    this.state.persistentIds = this.mcs?.getPersistentIds() ?? [];
    this.saveState();
    this.emit('message', { ...meta, payload: env });
    const ev = this.decode(env, meta);

    if (!ev) {
      this.log.debug(
        `[push] non-event push (keys: ${Object.keys(env).join(',')}): ${JSON.stringify(redact(env))}`,
      );
      this.eventLog?.write('push.unknown', { ...meta, data: env });

      return;
    }

    this.log.info(
      `[push] event ${ev.name} (${ev.type}) for ${maskSerial(ev.sn)}`,
    );
    this.eventLog?.write('push.event', {
      sn: ev.sn,
      stationSn: ev.stationSn,
      type: ev.type,
      name: ev.name,
      time: ev.time,
      persistentId: meta.persistentId,
    });
    this.emit('event', ev);
  }

  /**
   * decodeEufyPush, logging (not throwing) on malformed payloads.
   * @param {Record<string, any>} env @param {{ sent?: string }} meta
   */
  decode(env, meta) {
    try {
      return decodeEufyPush(env, meta);
    } catch (e) {
      this.log.debug(`[push] decode failed: ${errorText(e)}`);

      return null;
    }
  }

  /** @param {Error} err */
  emitError(err) {
    if (this.listenerCount('error') > 0) this.emit('error', err);
    else this.log.error(`[push] ${err.message}`);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.eufyRetryTimer);

    if (this.mcs) {
      this.state.persistentIds = this.mcs.getPersistentIds();
      this.saveState();
      this.mcs.close();
      this.mcs = undefined;
    }
  }
}

export default EufyPush;
