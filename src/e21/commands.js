// E21 (T8354) command table. Every entry was derived from eufy's device handler and, where marked
// `verified`, exercised live against a T8354 on firmware 2.4.4.4 (see docs/CONTRACTS.md).

/** @typedef {'json'|'payload'|'param'} Wire */

export const ROTATE = /** @type {const} */ ({
  left: 1,
  right: 2,
  up: 3,
  down: 4,
});

export const CMD = {
  ROTATE: 6030, // 1700 {cmd_type:1, rotate_type, zoom:1, ivalue:-1}          verified
  PRESET_PIC: 6097, // 1700 {value:i}  thumbnail, sent before save                 verified
  PRESET_SAVE: 6032, // 1700 {settingstate:0, value:i}  ALWAYS saves on E21          verified
  PRESET_DELETE: 6033, // 1700 {value:i}                                            verified
  PRESET_QUERY: 6034, // 1700 {} -> notify 6034 {points:[...]}                      verified
  PRESET_GOTO: 6035, // 1700 {value:i}                                              verified
  LED: 6014, // 1700 {value: 1|0} (2 also lights it)                                  verified
  ROTATE_SPEED: 6015, // 1700 {value: 1..5}
  TRACKING: 6016, // 1700 {value}
  CRUISE: 6031, // 1700 {value}
  MOTION_DETECT: 6040, // 1700 {status}
  SOUND_DETECT: 6043, // 1700 {status}
  LULLABY: 7005, // 1700 {value:index|0, type:mode}                                  verified
  NIGHT_VISION: 1277, // 1350 {night_sion, channel:0}
  CRY_NOTIFY: 6027, // 1350 {onoff: bitmask}
  TEMP_ALARM_MAX: 7001, // 1350 {value}
  TEMP_ALARM_MIN: 7002, // 1350 {value}
  TEMP_UNIT: 7003, // 1350 {value}
  TEMP_MONITOR: 7004, // 1350 {value}
  LULLABY_TIMER: 6282, // 1350 {time_sec}
  LULLABY_VOLUME: 6283, // 1350 {volume}                                             verified
  LULLABY_LIST: 6284, // cloud param {list:[{index,name}]}
  PRIVACY: 1035, // param: 1 = privacy (camera off), 0 = camera on                   verified
  MIC: 1240, // param 0/1
  SPEAKER: 1241, // param 0/1
  SPEAKER_VOLUME: 1230, // param 0-100
  FLIP: 1207, // param 0/1
  POWER_CHARGE: 1293, // cloud param, number; meaning unverified
  POWER_SOURCE: 6445, // cloud param {"power_source": n}; meaning unverified
};

/** Notifies (1351 `{cmd, payload}`) the device emits. */
export const NOTIFY = {
  TEMPERATURE: 7000, // {value} °F
  BATTERY: 1101, // {value} %
  CAMERA_ON: 6250, // {param_value: 1 on / 0 privacy}
  VIEWERS: 6246, // {num}
  ZOOM: 6203,
  PRESETS: 6034,
  LULLABY: 7005,
  PTZ_LIMIT: 6030,
  NOISE: [7015, 7033, 6258], // Wi-Fi RSSI / Wi-Fi status / telemetry
};

/**
 * Event types (push and P2P alarm notifies) -> names. The single map: src/push/decode.js uses it too.
 * @type {Readonly<Partial<Record<number, string>>>}
 */
export const EVENTS = Object.freeze({
  3100: 'backgroundActivity',
  3101: 'motion',
  3102: 'person',
  3104: 'crying',
  3105: 'sound',
  3106: 'pet',
  3107: 'babyLeft',
  3108: 'babyEntered',
  3111: 'person',
  3112: 'person',
  3298: 'tempHigh',
  3299: 'tempLow',
  3601: 'careArea',
  3602: 'careAreaEntered',
  3603: 'babyActivity',
});

/** Info-log wording for device events (by EVENTS name). @type {Record<string, string>} */
export const EVENT_LABELS = {
  motion: 'Motion detected',
  crying: 'Crying detected',
  sound: 'Sound detected',
  pet: 'Pet detected',
  babyLeft: 'Baby left the care area',
  babyEntered: 'Baby entered the care area',
  tempHigh: 'Temperature above the alarm limit',
  tempLow: 'Temperature below the alarm limit',
  careArea: 'Care area event',
  careAreaEntered: 'Care area entered',
  babyActivity: 'Baby activity detected',
  backgroundActivity: 'Background activity detected',
  person: 'Person detected',
};

/** Bit used by the app for the cry-notification switch (6027 `{onoff}`), as observed in the handler. */
export const CRY_BIT = 8;

/** Map of cloud param id -> state key + parser, used to seed state from `listDevices().params`. */
export const PARAM_STATE = {
  1035: ['privacy', (v) => Number(v) === 1],
  6014: ['led', (v) => Number(v) !== 0],
  6015: ['rotateSpeed', Number],
  1277: ['nightVision', (v) => Number(v) !== 0],
  1240: ['mic', (v) => Number(v) !== 0],
  1241: ['speaker', (v) => Number(v) !== 0],
  1230: ['speakerVolume', Number],
  6016: ['tracking', (v) => Number(v) !== 0],
  6031: ['cruise', (v) => Number(v) !== 0],
  6040: ['motionDetection', (v) => Number(v) !== 0],
  6043: ['soundDetection', (v) => Number(v) !== 0],
  6027: ['cryDetection', (v) => (Number(v) & CRY_BIT) !== 0],
  7001: ['tempAlarmMax', Number],
  7002: ['tempAlarmMin', Number],
  7003: ['tempUnit', Number],
  7004: ['tempMonitor', (v) => Number(v) !== 0],
  6282: ['whiteNoiseTimer', Number],
  6283: ['whiteNoiseVolume', Number],
  1101: ['battery', Number],
  7000: ['temperatureF', Number],
  1207: ['flip', (v) => Number(v) !== 0],
  1293: ['powerCharge', Number], // informational: did not change with the cable
  2111: ['charging', (v) => Number(v) === 1], // '1' cable in (charging), '0' on battery (live-verified)
  6445: ['powerSource', Number], // raw '{"power_source":2}'; the key is unwrapped by E21Device
};
