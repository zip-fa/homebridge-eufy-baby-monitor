// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
//
// Reliable outbound path for P2PSession: DATA datagrams are retained and retransmitted byte-identically
// until ACKed; commands are serialized per (commandId, subCmd) and answered by an int32 result frame.

import { Req, DataType, buildCommandHeader } from './codec.js';
import { P2PCommandError } from './errors.js';

/** @typedef {import('./index.js').P2PSession} P2PSession */
/** @typedef {import('./index.js').CommandResult} CommandResult */
/**
 * @typedef {object} RetainedDatagram
 * @property {Buffer} data
 * @property {number} firstSentAt
 * @property {number} sentAt
 * @property {number} sends
 * @property {number} dataType
 * @property {number} seq
 * @property {number} [maxSends]
 * @property {number} [retransmitMs]
 * @property {number} [deadlineMs]
 * @property {() => void} [onAck]
 * @property {() => void} [onGiveUp]
 */
/** @typedef {boolean|{retransmitMs?: number, maxSends?: number, deadlineMs?: number}} ReliablePolicy */
/**
 * @typedef {object} RequestOptions
 * @property {number} commandId
 * @property {number} [subCmd]
 * @property {number} channel
 * @property {number} [timeoutMs]
 * @property {number} [ackOnlyMs]
 * @property {string} [summary]    short redacted description of the payload, for the debug log
 * @property {() => Buffer} build  returns the 10-byte-header payload (after the cmd id)
 */

/**
 * Send a prebuilt DRW body (`[d1 type][seq]XZYH…`) and retain it until ACKed.
 * @param {P2PSession} s
 * @param {Buffer} datagram
 * @param {{ dataType: number, seq: number }} id
 * @param {ReliablePolicy} [reliable]
 * @returns {Promise<boolean>}
 */
export function sendDatagram(s, datagram, { dataType, seq }, reliable = true) {
  if (!s.peer) return Promise.resolve(false);
  s._send(s.peer, Req.DATA, datagram);

  if (reliable === false) return Promise.resolve(false);
  const policy = typeof reliable === 'object' ? reliable : {};

  return new Promise((resolve) => {
    const now = Date.now();

    s.retained.set(`${dataType}:${seq}`, {
      data: datagram,
      dataType,
      seq,
      firstSentAt: now,
      sentAt: now,
      sends: 1,
      maxSends: policy.maxSends,
      retransmitMs: policy.retransmitMs,
      deadlineMs: policy.deadlineMs,
      onAck: () => resolve(true),
      onGiveUp: () => resolve(false),
    });
    armRetransmit(s);
  });
}

/** @param {P2PSession} s */
function armRetransmit(s) {
  if (s.retransmitTimer) return;
  const tick = Math.max(20, Math.floor(s.timing.retransmitMs / 2));

  s.retransmitTimer = setInterval(() => retransmitSweep(s), tick);
  s.retransmitTimer.unref();
}

/** @param {P2PSession} s @param {RetainedDatagram} r */
function retransmitTimeout(s, r) {
  if (r.retransmitMs) return r.retransmitMs;

  return Math.min(
    s.timing.retransmitMs * 2 ** (r.sends - 1),
    s.timing.retransmitMaxMs,
  );
}

/** @param {P2PSession} s @param {RetainedDatagram} r @param {number} now */
function exhausted(s, r, now) {
  const deadline = r.deadlineMs ?? s.timing.retransmitDeadlineMs;

  return (
    (r.maxSends !== undefined && r.sends >= r.maxSends) ||
    now - r.firstSentAt >= deadline
  );
}

/** @param {P2PSession} s @param {string} k @param {RetainedDatagram} r */
function giveUp(s, k, r) {
  s.retained.delete(k);
  s.log.debug(
    `${s.tag} no ACK for seq ${r.seq} (type ${r.dataType}) after ${r.sends} sends`,
  );
  s.emit('sendGap', { dataType: r.dataType, seq: r.seq });

  if (r.dataType === DataType.VIDEO) s.emit('audioGap', r.seq);
  r.onGiveUp?.();
}

/** @param {P2PSession} s */
function retransmitSweep(s) {
  const peer = s.peer;

  if (!peer) return;
  const now = Date.now();

  for (const [k, r] of s.retained) {
    if (now - r.sentAt < retransmitTimeout(s, r)) continue;

    if (exhausted(s, r, now)) {
      giveUp(s, k, r);
      continue;
    }

    r.sends++;
    r.sentAt = now;
    s._send(peer, Req.DATA, r.data);
  }

  if (!s.retained.size) {
    clearInterval(s.retransmitTimer);
    s.retransmitTimer = undefined;
  }
}

/**
 * Register an answer waiter for the next result frame on (commandId, channel).
 * @param {P2PSession} s
 * @param {number} commandId
 * @param {number} channel
 * @param {number} timeoutMs
 * @returns {{ promise: Promise<CommandResult>, cancel: () => void }}
 */
export function waitAnswer(s, commandId, channel, timeoutMs) {
  const k = `${commandId}:${channel}`;
  /** @type {any} */
  const w = {};
  const promise = new Promise((resolve, reject) => {
    w.resolve = resolve;
    w.reject = reject;
  });
  const remove = () => {
    const list = s.answerWaiters.get(k);

    if (!list) return;
    const i = list.indexOf(w);

    if (i >= 0) list.splice(i, 1);

    if (!list.length) s.answerWaiters.delete(k);
  };

  w.timer = setTimeout(() => {
    remove();
    w.reject(
      new P2PCommandError(
        `no answer to command ${commandId} within ${timeoutMs} ms`,
        { code: 'ETIMEDOUT', commandId, channel },
      ),
    );
  }, timeoutMs);
  const list = s.answerWaiters.get(k) ?? [];

  list.push(w);
  s.answerWaiters.set(k, list);

  return {
    promise: /** @type {Promise<CommandResult>} */ (promise),
    cancel: () => {
      clearTimeout(w.timer);
      remove();
    },
  };
}

/**
 * Serialize per key: run `fn` after every earlier call with the same key settled.
 * @template T
 * @param {P2PSession} s
 * @param {string} key
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function serialized(s, key, fn) {
  const prev = s.queues.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});

  s.queues.set(key, tail);
  void tail.then(() => {
    if (s.queues.get(key) === tail) s.queues.delete(key);
  });

  return run;
}

/** @param {P2PSession} s */
export function nextDataSeq(s) {
  const seq = s.seq[DataType.DATA];

  s.seq[DataType.DATA] = (seq + 1) & 0xffff;

  return seq;
}

/**
 * Resolve `{code: null, ackOnly: true}` `ackOnlyMs` after the DRW ACK unless the answer came first.
 * Never settles when the datagram was not ACKed (the answer timeout reports it).
 * @param {Promise<boolean>} acked
 * @param {Promise<CommandResult>} answer
 * @param {number} ackOnlyMs
 * @returns {Promise<CommandResult>}
 */
function ackOnlyResult(acked, answer, ackOnlyMs) {
  return acked.then(
    (ok) =>
      new Promise((resolve) => {
        if (!ok) return;
        const t = setTimeout(
          () => resolve({ code: null, ackOnly: true }),
          ackOnlyMs,
        );

        t.unref();
        answer.finally(() => clearTimeout(t)).catch(() => {});
      }),
  );
}

/** @param {RequestOptions} o */
const describeCommand = (o) =>
  `${o.commandId}${o.subCmd !== undefined ? `/${o.subCmd}` : ''}`;

/**
 * Send one request and await its result frame (or the ack-only fallback).
 * @param {P2PSession} s
 * @param {RequestOptions} o
 * @param {number} startedAt
 * @returns {Promise<CommandResult>}
 */
async function performRequest(s, o, startedAt) {
  if (!s._connected) {
    throw new P2PCommandError('P2P session is not connected', {
      code: 'ENOTCONN',
      commandId: o.commandId,
      subCmd: o.subCmd,
      channel: o.channel,
    });
  }

  const timeoutMs = o.timeoutMs ?? s.timing.commandTimeoutMs;
  const answer = waitAnswer(s, o.commandId, o.channel, timeoutMs);
  const seq = nextDataSeq(s);
  const datagram = Buffer.concat([
    buildCommandHeader(seq, o.commandId),
    o.build(),
  ]);

  s.log.debug(
    `${s.tag} -> command ${describeCommand(o)} ch ${o.channel} seq ${seq}${o.summary ? ` ${o.summary}` : ''}`,
  );
  const acked = sendDatagram(
    s,
    datagram,
    { dataType: DataType.DATA, seq },
    { deadlineMs: Math.min(timeoutMs, s.timing.retransmitDeadlineMs) },
  );
  const result =
    o.ackOnlyMs === undefined
      ? answer.promise
      : Promise.race([
          answer.promise,
          ackOnlyResult(acked, answer.promise, o.ackOnlyMs),
        ]);

  try {
    return await result;
  } catch (e) {
    if (e instanceof P2PCommandError) {
      e.subCmd = o.subCmd;
      s.log.warn(
        `${s.tag} command ${describeCommand(o)} ch ${o.channel} failed (${String(e.code)}) after ${Date.now() - startedAt} ms`,
      );
    }

    throw e;
  } finally {
    answer.cancel();
  }
}

/**
 * Send a command whose datagram is built by `o.build()` and await its result frame; a non-zero
 * device code rejects with P2PCommandError.
 * @param {P2PSession} s
 * @param {RequestOptions} o
 * @returns {Promise<CommandResult>}
 */
export function request(s, o) {
  return serialized(s, `${o.commandId}:${o.subCmd ?? ''}`, async () => {
    const startedAt = Date.now();
    const r = await performRequest(s, o, startedAt);
    const ms = Date.now() - startedAt;

    s.log.debug(
      `${s.tag} <- command ${describeCommand(o)} ch ${o.channel}: ${r.ackOnly ? 'ACK only' : `code ${String(r.code)}`} in ${ms} ms`,
    );

    if (typeof r.code === 'number' && r.code !== 0) {
      s.log.warn(
        `${s.tag} device refused command ${describeCommand(o)} ch ${o.channel} with code ${r.code} after ${ms} ms`,
      );
      throw new P2PCommandError(
        `device refused command ${describeCommand(o)} with code ${r.code}`,
        {
          code: r.code,
          commandId: o.commandId,
          subCmd: o.subCmd,
          channel: o.channel,
        },
      );
    }

    return r;
  });
}
