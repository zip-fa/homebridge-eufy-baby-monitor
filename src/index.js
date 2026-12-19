import { EufyBabyPlatform, PLATFORM_NAME } from './homekit/index.js';

/** Homebridge entry point. `api.hap` provides HAP at runtime — nothing is imported from homebridge. */
export default (api) => {
  api.registerPlatform(PLATFORM_NAME, EufyBabyPlatform);
};
