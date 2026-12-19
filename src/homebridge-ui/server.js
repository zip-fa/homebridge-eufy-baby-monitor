import {
  HomebridgePluginUiServer,
  RequestError,
} from '@homebridge/plugin-ui-utils';

import { UiHandlers, UiError } from './handlers.js';

/** Lines from the settings page's server land in the Homebridge log. */
const log = {
  debug: () => {},
  info: (/** @type {unknown[]} */ ...a) =>
    console.log('[eufy-baby-monitor ui]', ...a),
  warn: (/** @type {unknown[]} */ ...a) =>
    console.warn('[eufy-baby-monitor ui]', ...a),
  error: (/** @type {unknown[]} */ ...a) =>
    console.error('[eufy-baby-monitor ui]', ...a),
};

/**
 * The message the page shows for a failure. Our own messages go through as they are; cloud
 * errors are already free of tokens.
 * @param {unknown} e
 */
function messageOf(e) {
  if (e instanceof UiError) return e.message;

  return e instanceof Error ? e.message : 'Something went wrong';
}

/**
 * The settings page's server: signs in to eufy (captcha and 2FA steps included), lists the
 * cameras, signs out, reads a camera's event log, and reads / changes camera settings through the
 * running platform.
 */
class EufyUiServer extends HomebridgePluginUiServer {
  constructor() {
    super();
    const h = new UiHandlers({
      storagePath: this.homebridgeStoragePath ?? '.',
      log,
    });
    /** @type {Record<string, (payload: any) => unknown>} */
    const routes = {
      '/status': (p) => h.status(p),
      '/sign-in': (p) => h.signIn(p),
      '/captcha': (p) => h.captcha(p),
      '/verify': (p) => h.verify(p),
      '/devices': (p) => h.devices(p),
      '/sign-out': (p) => h.signOut(p),
      '/events': (p) => h.events(p),
      '/camera-settings': (p) => h.cameraSettings(p),
      '/camera-setting': (p) => h.setCameraSetting(p),
    };

    for (const [path, fn] of Object.entries(routes)) {
      this.onRequest(path, async (payload) => {
        try {
          return /** @type {Record<string, unknown>} */ (
            await fn(payload ?? {})
          );
        } catch (e) {
          throw new RequestError(messageOf(e), {});
        }
      });
    }

    this.ready();
  }
}

(() => new EufyUiServer())();
