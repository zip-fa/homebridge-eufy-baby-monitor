// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.

/** Error for a refused / unanswered / impossible command. */
export class P2PCommandError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: number|string|null, commandId?: number, subCmd?: number, channel?: number, cause?: unknown }} [info]
   */
  constructor(message, info = {}) {
    super(
      message,
      info.cause !== undefined ? { cause: info.cause } : undefined,
    );
    this.name = 'P2PCommandError';
    /** numeric device code (e.g. -1, -128), or 'ETIMEDOUT' / 'ENOTCONN' / 'ECLOSED' */
    this.code = info.code ?? null;
    this.commandId = info.commandId;
    this.subCmd = info.subCmd;
    this.channel = info.channel;
  }
}
