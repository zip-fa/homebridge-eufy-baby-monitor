// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
/**
 * FCM registration: Firebase Installation (FID) → Android check-in (androidId + securityToken)
 * → GCM register3 (FCM token). The Firebase project constants are those of the eufy app
 * (com.oceanwing.battery.cam, project batterycam-3250a, sender 348804314802), as the reference uses.
 */
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { encodeCheckinRequest, decodeCheckinResponse } from './proto.js';

export const FCM = Object.freeze({
  PROJECT_ID: 'batterycam-3250a',
  API_KEY: 'AIzaSyCSz1uxGrHXsEktm7O3_wv-uLGpC9BvXR8',
  APP_ID: '1:348804314802:android:440a6773b3620da7',
  SENDER_ID: '348804314802',
  PACKAGE: 'com.oceanwing.battery.cam',
  CERT_SHA1: 'F051262F9F99B638F3C76DE349830638555B4A0A',
  AUTH_VERSION: 'FIS_v2',
  SDK_VERSION: 'a:16.3.1',
});

const CHECKIN_URL = 'https://android.clients.google.com/checkin';
const REGISTER_URL = 'https://android.clients.google.com/c2dm/register3';
const FID_URL = `https://firebaseinstallations.googleapis.com/v1/projects/${FCM.PROJECT_ID}/installations`;
const TIMEOUT_MS = 20_000;

/**
 * @typedef {object} FcmCredentials
 * @property {string} fid
 * @property {string} androidId
 * @property {string} securityToken
 * @property {string} fcmToken
 * @property {string} [refreshToken]
 * @property {number} createdAt
 */

/** Generate a Firebase Installation ID (22 url-safe chars, 0111 header nibble). */
export function generateFid() {
  const b = randomBytes(17);

  b[0] = 0b01110000 + (b[0] % 0b00010000);

  return b.toString('base64url').slice(0, 22);
}

/**
 * @param {string} fid
 * @returns {Promise<{ refreshToken: string, authToken: { token: string } }>}
 */
export async function installFid(fid) {
  const res = await fetch(FID_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Android-Package': FCM.PACKAGE,
      'X-Android-Cert': FCM.CERT_SHA1,
      'x-goog-api-key': FCM.API_KEY,
    },
    body: JSON.stringify({
      fid,
      appId: FCM.APP_ID,
      authVersion: FCM.AUTH_VERSION,
      sdkVersion: FCM.SDK_VERSION,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (res.status !== 200)
    throw new Error(
      `FID install failed (${res.status}): ${(await res.text()).slice(0, 200)}`,
    );

  return /** @type {any} */ (await res.json());
}

/** @returns {Promise<{ androidId: string, securityToken: string }>} */
export async function checkin() {
  const res = await fetch(CHECKIN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-protobuf' },
    body: encodeCheckinRequest(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (res.status !== 200) throw new Error(`checkin failed (${res.status})`);
  const r = decodeCheckinResponse(Buffer.from(await res.arrayBuffer()));

  if (!r.androidId || !r.securityToken || r.androidId === '0')
    throw new Error('checkin returned no androidId/securityToken');

  return { androidId: r.androidId, securityToken: r.securityToken };
}

/**
 * @param {{ fid: string, androidId: string, securityToken: string, fidAuthToken: string, log?: any }} p
 * @returns {Promise<string>} FCM token
 */
export async function gcmRegister({
  fid,
  androidId,
  securityToken,
  fidAuthToken,
  log,
}) {
  const params = new URLSearchParams({
    'X-subtype': FCM.SENDER_ID,
    sender: FCM.SENDER_ID,
    'X-app_ver': '741',
    'X-osv': '25',
    'X-cliv': 'fiid-20.2.0',
    'X-gmsv': '201216023',
    'X-appid': fid,
    'X-scope': '*',
    'X-Goog-Firebase-Installations-Auth': fidAuthToken,
    'X-gmp_app_id': FCM.APP_ID,
    'X-firebase-app-name-hash': 'R1dAH9Ui7M-ynoznwBdw01tLxhI',
    'X-Firebase-Client-Log-Type': '1',
    app: FCM.PACKAGE,
    device: androidId,
    app_ver: '741',
    gcm_ver: '201216023',
    plat: '0',
    cert: FCM.CERT_SHA1,
    target_ver: '28',
  });
  const headers = {
    Authorization: `AidLogin ${androidId}:${securityToken}`,
    app: FCM.PACKAGE,
    gcm_ver: '201216023',
    'User-Agent': 'Android-GCM/1.5',
    'content-type': 'application/x-www-form-urlencoded',
  };

  return registerWithRetry(params.toString(), headers, log, 0);
}

const REGISTER_ATTEMPTS = 5;

/**
 * One register3 POST. @param {string} body @param {Record<string, string>} headers
 * @returns {Promise<{ token?: string, last: string }>}
 */
async function tryRegister(body, headers) {
  try {
    const res = await fetch(REGISTER_URL, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const last = await res.text();

    return { token: /token=(.+)/.exec(last)?.[1].trim(), last };
  } catch (e) {
    return { last: String(/** @type {Error} */ (e).message) };
  }
}

/**
 * register3 with linear backoff (1 s, 2 s, … between attempts).
 * @param {string} body @param {Record<string, string>} headers @param {any} log @param {number} attempt
 * @returns {Promise<string>}
 */
async function registerWithRetry(body, headers, log, attempt) {
  const { token, last } = await tryRegister(body, headers);

  if (token) return token;
  log?.debug?.(
    `[push] register3 attempt ${attempt + 1}: ${last.slice(0, 120)}`,
  );
  await sleep(1000 * (attempt + 1));

  if (attempt + 1 >= REGISTER_ATTEMPTS)
    throw new Error(`GCM register failed: ${last.slice(0, 200)}`);

  return registerWithRetry(body, headers, log, attempt + 1);
}

/**
 * Full registration.
 * @param {any} [log]
 * @returns {Promise<FcmCredentials>}
 */
export async function registerFcm(log) {
  const fid = generateFid();
  const install = await installFid(fid);
  const { androidId, securityToken } = await checkin();
  const fcmToken = await gcmRegister({
    fid,
    androidId,
    securityToken,
    fidAuthToken: install.authToken.token,
    log,
  });

  return {
    fid,
    androidId,
    securityToken,
    fcmToken,
    refreshToken: install.refreshToken,
    createdAt: Date.now(),
  };
}
