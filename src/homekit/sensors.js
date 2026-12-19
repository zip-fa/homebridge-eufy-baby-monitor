// Read-only sensors on the controls accessory: temperature, Too Hot / Too Cold, battery.

import { fToC, validTempF } from './logic.js';

/** CurrentTemperature before the camera has sent any usable reading (inside the HAP range). */
const TEMP_BEFORE_FIRST_READING_C = 0;

/** @typedef {import('./accessory.js').BabyMonitorAccessory} Accessory */

/** @param {Accessory} self */
export function setupTemperature(self, acc) {
  const C = self.C;
  const s = self.service(
    acc,
    self.hap.Service.TemperatureSensor,
    'temperature',
    'Nursery Temperature',
  );
  const ch = s.getCharacteristic(C.CurrentTemperature);

  ch.setProps?.({ minValue: -40, maxValue: 100, minStep: 0.1 });
  /** Last good reading in °C; unknown readings (null, 0, out of range) never replace it. */
  let lastGoodC = /** @type {number|null} */ (null);
  // Raw value is °F on this firmware whatever param 7003 (tempUnit) says: 7003 = 1 read 73 in a ~23 °C room.
  const current = () => {
    const c = fToC(validTempF(self.device.state.temperatureF));

    if (c !== null) lastGoodC = c;

    return c;
  };

  current();
  ch.onGet(
    self.getter(() => {
      current();

      return lastGoodC ?? TEMP_BEFORE_FIRST_READING_C;
    }),
  );
  self.on('temperatureF', () => {
    const c = current();

    if (c !== null) ch.updateValue(c);
  });
}

/** @param {Accessory} self */
export function setupTempAlerts(self, acc) {
  const C = self.C;
  const S = self.hap.Service;
  const hot = self.service(acc, S.OccupancySensor, 'too-hot', 'Too Hot');
  const cold = self.service(acc, S.OccupancySensor, 'too-cold', 'Too Cold');

  self.tempAlert.update(self.device.state);
  hot
    .getCharacteristic(C.OccupancyDetected)
    .onGet(self.getter(() => (self.tempAlert.hot ? 1 : 0)));
  cold
    .getCharacteristic(C.OccupancyDetected)
    .onGet(self.getter(() => (self.tempAlert.cold ? 1 : 0)));
  self.renderTempAlerts = () => {
    hot.updateCharacteristic(C.OccupancyDetected, self.tempAlert.hot ? 1 : 0);
    cold.updateCharacteristic(C.OccupancyDetected, self.tempAlert.cold ? 1 : 0);
  };

  const recompute = () => {
    self.tempAlert.update(self.device.state);
    self.renderTempAlerts();
  };

  for (const k of ['temperatureF', 'tempAlarmMin', 'tempAlarmMax'])
    self.on(k, recompute);
}

/** @param {Accessory} self */
export function setupBattery(self, acc) {
  const C = self.C;
  const s = self.service(acc, self.hap.Service.Battery, 'battery', 'Battery');
  const level = () =>
    Math.max(0, Math.min(100, Number(self.device.state.battery ?? 100)));
  const charging = () => (self.device.state.charging ? 1 : 0);
  const low = () => (level() < 20 ? 1 : 0);

  s.getCharacteristic(C.BatteryLevel).onGet(self.getter(level));
  s.getCharacteristic(C.ChargingState).onGet(self.getter(charging));
  s.getCharacteristic(C.StatusLowBattery).onGet(self.getter(low));
  const upd = () => {
    s.updateCharacteristic(C.BatteryLevel, level());
    s.updateCharacteristic(C.ChargingState, charging());
    s.updateCharacteristic(C.StatusLowBattery, low());
  };

  self.on('battery', upd);
  self.on('charging', upd);
}
