// ffmpeg child-process helpers: spawn with logged stderr, graceful stop, log-safe command lines.

import { spawn } from 'node:child_process';

const STDERR_TAIL_LINES = 20;

/** Ring buffer of the last ffmpeg stderr lines (reported when ffmpeg fails). */
class StderrTail {
  constructor(max = STDERR_TAIL_LINES) {
    this.max = max;
    /** @type {string[]} */
    this.lines = [];
  }
  /** @param {string} text @returns {string[]} the non-empty trimmed lines just added */
  push(text) {
    const added = text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    this.lines.push(...added);

    if (this.lines.length > this.max)
      this.lines.splice(0, this.lines.length - this.max);

    return added;
  }
}

/** Abnormal exit: non-zero code (255 = ffmpeg's own clean interrupt) or a signal we did not send. */
function exitedWithError(child, code, signal) {
  if (child.killedByUs) return false;

  return (
    (code !== null && code !== 0 && code !== 255) || (code === null && !!signal)
  );
}

/**
 * ffmpeg command line for logs, with SRTP key material replaced by `<redacted>`.
 * @param {string[]} args
 */
export function redactFfmpegArgs(args) {
  return args
    .map((a, i) => {
      if (args[i - 1] === '-srtp_out_params') return '<redacted>';

      return a.includes(' ') ? JSON.stringify(a) : a;
    })
    .join(' ')
    .replaceAll(/inline:\S+/g, 'inline:<redacted>');
}

/**
 * Spawn ffmpeg with stdin/stdout/stderr pipes (and optionally fd 3), logging stderr at debug level.
 * Never throws synchronously; errors are emitted on the child and logged.
 * @param {string} ffmpegPath  @param {string[]} args  @param {{ log: any, label: string, extraInput?: boolean }} o
 */
export function spawnFfmpeg(
  ffmpegPath,
  args,
  { log, label, extraInput = false },
) {
  const stdio = extraInput
    ? ['pipe', 'pipe', 'pipe', 'pipe']
    : ['pipe', 'pipe', 'pipe'];
  const child = spawn(ffmpegPath, args, { stdio });

  log.debug(`[${label}] ffmpeg ${redactFfmpegArgs(args)}`);
  child.on('error', (e) =>
    log.error(`[${label}] ffmpeg failed to start: ${e.message}`),
  );
  for (const s of [child.stdin, child.stdio[3]]) s?.on?.('error', () => {});
  const tail = new StderrTail();

  child.stderr?.on('data', (d) => {
    for (const line of tail.push(String(d))) log.debug(`[${label}] ${line}`);
  });
  child.on('exit', (code, signal) => {
    if (exitedWithError(child, code, signal))
      log.warn(
        `[${label}] ffmpeg exited with ${code ?? signal}; last stderr lines:\n${tail.lines.join('\n')}`,
      );
    else log.debug(`[${label}] ffmpeg exited (${code ?? signal})`);
  });

  return child;
}

/** Stop an ffmpeg child gracefully (q on stdin), then SIGKILL after a grace period. */
export function stopFfmpeg(child, graceMs = 2000) {
  if (!child || child.exitCode !== null || child.killedByUs) return;
  child.killedByUs = true;
  try {
    child.stdin?.end();
  } catch {
    /* ignore */
  }

  try {
    child.kill('SIGTERM');
  } catch {
    /* ignore */
  }

  const t = setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }, graceMs);

  t.unref();
  child.once('exit', () => clearTimeout(t));
}
