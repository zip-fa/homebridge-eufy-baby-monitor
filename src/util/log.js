import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * @typedef {object} Logger
 * @property {(...args: unknown[]) => void} debug
 * @property {(...args: unknown[]) => void} info
 * @property {(...args: unknown[]) => void} warn
 * @property {(...args: unknown[]) => void} error
 */

/**
 * Wrap a Homebridge logger. When `debug` is on, debug lines are written at info level (with a
 * `[debug]` tag) so users can capture them without restarting Homebridge in `-D` mode.
 * @param {Logger} base
 * @param {{ debug?: boolean, prefix?: string }} [opts]
 * @returns {Logger}
 */
export function createLogger(base, { debug = false, prefix = '' } = {}) {
  const tag = prefix ? `[${prefix}] ` : '';
  const fmt = (/** @type {unknown[]} */ args) =>
    args.length > 0 && typeof args[0] === 'string'
      ? [`${tag}${args[0]}`, ...args.slice(1)]
      : [tag.trim(), ...args];

  return {
    debug: debug
      ? (...a) => base.info(...fmt(['[debug]', ...a]))
      : (...a) => base.debug(...fmt(a)),
    info: (...a) => base.info(...fmt(a)),
    warn: (...a) => base.warn(...fmt(a)),
    error: (...a) => base.error(...fmt(a)),
  };
}

/**
 * Derive a child logger with an extra prefix, e.g. `child(log, 'p2p')`.
 * @param {Logger} log
 * @param {string} prefix
 * @returns {Logger}
 */
export function child(log, prefix) {
  const p = `[${prefix}]`;

  return {
    debug: (...a) => log.debug(p, ...a),
    info: (...a) => log.info(p, ...a),
    warn: (...a) => log.warn(p, ...a),
    error: (...a) => log.error(p, ...a),
  };
}

/** Mask a device serial, keeping the model prefix and the last 4 characters. */
export function maskSerial(sn) {
  if (typeof sn !== 'string' || sn.length < 9) return '****';

  return `${sn.slice(0, 5)}…${sn.slice(-4)}`;
}

const SECRET_KEYS =
  /pass|token|secret|key|auth|cookie|email|sn$|serial|did|mac/i;

/**
 * Deep-copy a value replacing secrets and serials with masked placeholders.
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {unknown}
 */
export function redact(value, depth = 0) {
  if (depth > 6 || value === null || typeof value !== 'object') return value;

  if (Buffer.isBuffer(value)) return `<${value.length} bytes>`;

  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));

  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      SECRET_KEYS.test(k) && typeof v === 'string'
        ? maskSerial(v)
        : redact(v, depth + 1),
    ]),
  );
}

/**
 * Append-only JSONL event log with size-based rotation (one `.1` backup). Writes are queued so
 * lines never interleave; failures are reported once and then ignored.
 */
export class EventLog {
  /**
   * @param {{ file: string, maxBytes?: number, log?: Logger }} opts
   */
  constructor({ file, maxBytes = 5 * 1024 * 1024, log }) {
    this.file = file;
    this.maxBytes = maxBytes;
    this.log = log;
    /** @type {Promise<void>} */
    this.queue = mkdir(path.dirname(file), { recursive: true }).then(
      () => undefined,
    );
    this.failed = false;
  }

  /**
   * Record one entry. `source` is e.g. 'p2p.notify', 'p2p.message', 'push', 'state', 'event'.
   * @param {string} source
   * @param {Record<string, unknown>} data
   */
  write(source, data) {
    const line = `${JSON.stringify({ t: new Date().toISOString(), source, .../** @type {object} */ (redact(data)) })}\n`;

    this.queue = this.queue
      .then(() => this.append(line))
      .catch((e) => this.fail(e));
  }

  /** @param {string} line */
  async append(line) {
    const size = await stat(this.file).then(
      (s) => s.size,
      () => 0,
    );

    if (size + line.length > this.maxBytes)
      await rename(this.file, `${this.file}.1`);
    await appendFile(this.file, line, { mode: 0o600 });
  }

  /** @param {unknown} e */
  fail(e) {
    if (this.failed) return;
    this.failed = true;
    this.log?.warn(
      `event log ${this.file} disabled: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  /** Resolve once every queued line is written (for tests and shutdown). */
  flush() {
    return this.queue;
  }
}
