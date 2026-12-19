// The camera-settings bridge between the settings page's server and the running platform. They
// are separate processes, so they talk through two JSON files per camera in the storage folder:
//
//   settings-req-<tail>.json  page → platform  { requests: [{ id, key, value, at }] }
//   settings-<tail>.json      platform → page  { at, running, online, keepConnected, settings,
//                                                results: { [id]: { id, key, ok, code?, error?, at } } }
//
// Both are written atomically (temp file + rename). The platform rewrites its file on every
// change and at least every HEARTBEAT_MS; the page treats a file older than STALE_MS (or one
// marked `running: false`) as "Homebridge is not running". Requests are never queued: one the
// platform cannot apply right away (camera offline, or older than REQUEST_TTL_MS) is answered
// with an error.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** How often the platform rewrites the result file even when nothing changed. */
export const HEARTBEAT_MS = 10_000;

/** A result file older than this means the platform is not running. */
export const STALE_MS = 45_000;

/** A request older than this is answered with an error instead of applied. */
export const REQUEST_TTL_MS = 60_000;

/** Most requests kept in the request file. */
export const MAX_REQUESTS = 20;

/** Most results kept in the result file. */
export const MAX_RESULTS = 50;

/** @param {string} file @returns {any} parsed JSON, or null when missing or unreadable */
export function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Write JSON atomically (temp file + rename), private to the user. @param {string} file @param {unknown} data */
export function writeJsonFile(file, data) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;

  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  renameSync(tmp, file);
}

/** The requests in a request file (always an array). @param {any} doc */
export function requestsOf(doc) {
  return Array.isArray(doc?.requests) ? doc.requests : [];
}

/**
 * Whether a result file comes from a running platform.
 * @param {any} doc @param {number} [now]
 */
export function isRunning(doc, now = Date.now()) {
  return (
    doc?.running === true &&
    typeof doc.at === 'number' &&
    now - doc.at < STALE_MS
  );
}
