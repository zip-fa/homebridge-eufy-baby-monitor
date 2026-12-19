/**
 * The eufy cloud client's store file: one JSON document, mode 0600, holding the device identity,
 * the signed-in session, and a sign-in that waits for a captcha answer or an emailed 2FA code.
 *
 * The pending sign-in is stored so another process can finish it: the settings UI starts a
 * login, Homebridge restarts, and the code typed in later still completes the same login.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** A captcha or 2FA code older than this is not worth finishing; start over. */
export const PENDING_MAX_AGE_MS = 30 * 60_000;

/**
 * @typedef {{ emailHash: string, country: string }} Account
 * @typedef {{ keyIdent: string, shareKey: string, createdAt: number }} StoredKey
 * @typedef {{ userId: string, accountUserId: string, authToken: string, geoKey?: string }} StoredAuth
 * @typedef {{ email: string, countryCode: string, region: string, estimatedDomain: string,
 *   keyIdent: string, shareKey: string, keyCreatedAt: number, at: number }} PendingBase
 * @typedef {PendingBase & { captchaId: string, image: string, retry?: boolean }} PendingCaptcha
 * @typedef {PendingBase & { method: string, auth: StoredAuth }} Pending2fa
 */

/** @param {string} path @returns {any} */
export function readStoreFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** @param {string} path @param {unknown} data */
export function writeStoreFile(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;

  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * Whether a stored record belongs to this account (records without the fields are old ones and
 * accepted).
 * @param {{ email?: string, countryCode?: string }} rec
 * @param {Account} account
 */
function sameAccount(rec, account) {
  const countryOk = !rec.countryCode || rec.countryCode === account.country;

  return countryOk && (!rec.email || rec.email === account.emailHash);
}

/** @param {any} s */
function hasSessionFields(s) {
  return Boolean(s?.authToken && s.shareKey && s.keyIdent && s.accountUserId);
}

/** @param {number|undefined} expiresAt unix seconds */
function tokenFresh(expiresAt) {
  return !expiresAt || Math.floor(Date.now() / 1000) < expiresAt - 300;
}

/**
 * The stored session, when it is usable for this account.
 * @param {any} saved the whole store document
 * @param {Account} account
 */
export function usableSession(saved, account) {
  const s = saved?.session;

  if (!hasSessionFields(s) || !sameAccount(s, account)) return undefined;

  return tokenFresh(s.tokenExpiresAt) ? s : undefined;
}

/**
 * A stored pending sign-in, when it is recent and for this account.
 * @template {PendingBase} T
 * @param {T|undefined} rec
 * @param {Account} account
 * @returns {T|undefined}
 */
export function usablePending(rec, account) {
  if (!rec?.keyIdent || !rec.shareKey || !sameAccount(rec, account))
    return undefined;

  return Date.now() - rec.at < PENDING_MAX_AGE_MS ? rec : undefined;
}
