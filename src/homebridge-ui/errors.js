/** A problem to show the user as it is. */
export class UiError extends Error {}

/** @param {unknown} v */
const text = (v) => (typeof v === 'string' ? v.trim() : '');

/** A serial is letters and digits only; anything else never reaches a path. @param {unknown} serial */
export function checkSerial(serial) {
  const sn = text(serial);

  if (!/^[A-Za-z0-9]{4,32}$/.test(sn)) throw new UiError('Unknown camera');

  return sn;
}
