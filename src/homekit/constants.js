// Constants shared by the HomeKit accessory modules.

/** Subtype prefix for every service this plugin owns. */
export const PREFIX = 'e21-';

/** Streaming resolutions advertised to HomeKit (source is 1920x1080, 16:9). */
export const RESOLUTIONS = [
  [1920, 1080, 30],
  [1280, 720, 30],
  [1024, 576, 30],
  [640, 360, 30],
  [480, 270, 30],
  [320, 180, 30],
  [1280, 960, 30],
  [1024, 768, 30],
  [640, 480, 30],
  [480, 360, 30],
  [320, 240, 15],
];
