/**
 * The settings page's request handlers, kept apart from the Homebridge UI server so they can be
 * tested offline with a fake cloud. Every handler builds a fresh cloud client over the session
 * file the platform uses, so a captcha or 2FA step started here (or by the platform) carries
 * over between requests and processes. Nothing returned contains a password or token.
 */
import { existsSync } from 'node:fs';
import { readFile, rm, stat } from 'node:fs/promises';

import { EufyCloud } from '../cloud/index.js';
import { storePaths } from '../util/paths.js';

import { UiError, checkSerial } from './errors.js';
import {
  readCameraSettings,
  requestCameraSetting,
} from './settings-handlers.js';

export { UiError };

const MAX_EVENT_LINES = 1000;
const DEFAULT_EVENT_LINES = 200;

/**
 * @typedef {{ email?: string, password?: string, country?: string }} Account
 * @typedef {{ sn: string, name: string, model: string, firmware: string|null,
 *   online: boolean|null, hasEvents?: boolean }} DeviceRow
 * @typedef {{ status: 'ok' } | { status: 'captcha', image: string, retry: boolean }
 *   | { status: '2fa', method: string }} StepView
 * @typedef {{ debug: Function, info: Function, warn: Function, error: Function }} Log
 * @typedef {{ loggedIn: boolean, pending: any, pendingCaptchaId?: string, pending2fa: boolean,
 *   login(): Promise<any>, solveCaptcha(id: string, answer: string): Promise<any>,
 *   submitVerifyCode(code: string): Promise<any>, listDevices(): Promise<any[]>,
 *   clearSession(): void }} CloudLike
 * @typedef {new (opts: any) => CloudLike} CloudClass
 */

/** @param {unknown} v */
const text = (v) => (typeof v === 'string' ? v.trim() : '');

/** Whatever eufy sent as the captcha picture, as something an <img> shows. */
export function asDataUrl(image) {
  const s = text(image);

  if (!s || s.startsWith('data:')) return s;

  return `data:image/png;base64,${s}`;
}

/**
 * The browser's view of a login result or pending step: no ids, keys or tokens.
 * @param {any} result
 * @returns {StepView|null}
 */
export function stepView(result) {
  if (result?.status === 'captcha')
    return {
      status: 'captcha',
      image: asDataUrl(result.image),
      retry: result.retry === true,
    };

  if (result?.status === '2fa')
    return { status: '2fa', method: text(result.method) || 'email' };

  return result?.status === 'ok' ? { status: 'ok' } : null;
}

/** @param {any} d @returns {DeviceRow} */
function deviceRow(d) {
  return {
    sn: String(d?.sn ?? ''),
    name: String(d?.name ?? ''),
    model: String(d?.model ?? ''),
    firmware: d?.firmware ? String(d.firmware) : null,
    online: typeof d?.online === 'boolean' ? d.online : null,
  };
}

/** @param {string} file */
async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/** @param {unknown} n */
function lineCount(n) {
  const v = Math.trunc(Number(n));

  if (!Number.isFinite(v) || v <= 0) return DEFAULT_EVENT_LINES;

  return Math.min(v, MAX_EVENT_LINES);
}

/** @param {string} line */
function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return { raw: line };
  }
}

/** @param {string} file */
async function linesOf(file) {
  try {
    return (await readFile(file, 'utf8')).split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/** @param {any} result */
function answer(result) {
  const view = stepView(result);

  if (!view) throw new UiError('eufy gave an unexpected answer');

  return view;
}

export class UiHandlers {
  /**
   * @param {{ storagePath: string, Cloud?: CloudClass, log?: Log }} opts
   */
  constructor({ storagePath, Cloud = EufyCloud, log }) {
    this.paths = storePaths(storagePath);
    this.Cloud = Cloud;
    this.log = log;
  }

  /** @param {Account} a @param {boolean} [withPassword] */
  cloudFor(a, withPassword = false) {
    return new this.Cloud({
      email: text(a.email),
      password: withPassword ? String(a.password ?? '') : '',
      country: text(a.country).toUpperCase() || 'US',
      storePath: this.paths.session,
      log: this.log,
    });
  }

  /** @param {Account} a */
  needAccount(a) {
    if (!text(a.email) || !a.password)
      throw new UiError('Enter the email and password of your eufy account');

    return this.cloudFor(a, true);
  }

  /** @param {DeviceRow[]} rows */
  withEvents(rows) {
    return rows.map((r) => ({
      ...r,
      hasEvents: existsSync(this.paths.events(r.sn)),
    }));
  }

  /** @returns {Promise<{ at: number|null, devices: DeviceRow[] }|null>} */
  async snapshot() {
    const data = await readJson(this.paths.devices);

    if (!Array.isArray(data?.devices)) return null;

    return {
      at: typeof data.at === 'number' ? data.at : null,
      devices: data.devices.map(deviceRow).filter((d) => d.sn),
    };
  }

  /** Signed in or not, the step waiting for the user, and the devices the platform last saw. */
  async status(/** @type {Account} */ a = {}) {
    if (!text(a.email))
      return { signedIn: false, pending: null, devices: [], at: null };
    const cloud = this.cloudFor(a);
    const snap = await this.snapshot();

    return {
      signedIn: cloud.loggedIn,
      pending: stepView(cloud.pending),
      devices: this.withEvents(snap?.devices ?? []),
      at: snap?.at ?? null,
    };
  }

  /** Start a sign-in, or confirm the stored session still belongs to this account. */
  async signIn(/** @type {Account} */ a = {}) {
    const cloud = this.needAccount(a);

    if (cloud.loggedIn) return { status: 'ok' };
    cloud.clearSession();

    return answer(await cloud.login());
  }

  /** Answer the captcha eufy showed. */
  async captcha(/** @type {Account & { answer?: string }} */ a = {}) {
    const cloud = this.needAccount(a);
    const code = text(a.answer);

    if (!code) throw new UiError('Type the characters from the picture');

    if (!cloud.pendingCaptchaId)
      throw new UiError('The captcha has expired. Sign in again.');

    return answer(await cloud.solveCaptcha('', code));
  }

  /** Submit the code eufy sent by email or SMS. */
  async verify(/** @type {Account & { code?: string }} */ a = {}) {
    const cloud = this.needAccount(a);
    const code = text(a.code);

    if (!code) throw new UiError('Enter the code eufy sent you');

    if (!cloud.pending2fa)
      throw new UiError('The verification has expired. Sign in again.');

    return answer(await cloud.submitVerifyCode(code));
  }

  /** The account's devices: the platform's snapshot, or the cloud when asked or missing. */
  async devices(/** @type {Account & { refresh?: boolean }} */ a = {}) {
    const snap = a.refresh === true ? null : await this.snapshot();

    if (snap?.devices.length)
      return {
        source: 'snapshot',
        at: snap.at,
        devices: this.withEvents(snap.devices),
      };
    // No password here: a dead session is reported, never silently renewed.
    const cloud = this.cloudFor(a);

    if (!cloud.loggedIn) throw new UiError('Not signed in');
    const list = await cloud.listDevices();

    return {
      source: 'cloud',
      at: Date.now(),
      devices: this.withEvents(list.map(deviceRow)),
    };
  }

  /** Forget the session (and the device snapshot). The config is left alone. */
  async signOut(/** @type {Account} */ a = {}) {
    this.cloudFor(a).clearSession();
    await rm(this.paths.devices, { force: true });

    return { signedIn: false };
  }

  /** The last lines of a camera's event log, oldest first. */
  async events(/** @type {{ serial?: string, lines?: number }} */ q = {}) {
    const file = this.paths.events(checkSerial(q.serial));
    const want = lineCount(q.lines);
    const current = await linesOf(file);
    const older = current.length < want ? await linesOf(`${file}.1`) : [];
    const all = [...older, ...current];
    const size = await stat(file).then(
      (s) => s.size,
      () => 0,
    );

    return {
      exists: all.length > 0,
      size,
      total: all.length,
      lines: all.slice(-want).map(parseLine),
    };
  }

  /** A camera's settings as the platform last wrote them, and whether it is running. */
  cameraSettings(/** @type {{ serial?: string }} */ q = {}) {
    return readCameraSettings(this.paths, checkSerial(q.serial));
  }

  /** Ask the running platform to change one camera setting; poll cameraSettings for the result. */
  setCameraSetting(
    /** @type {{ serial?: string, key?: string, value?: unknown }} */ q = {},
  ) {
    return requestCameraSetting(this.paths, checkSerial(q.serial), q);
  }
}
