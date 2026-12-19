// Preset and lullaby switches (radio groups) plus the lullaby volume bulb for BabyMonitorAccessory.

import { PREFIX } from './constants.js';

/** @typedef {import('./accessory.js').BabyMonitorAccessory} Accessory */

/** Cached services on the controls accessory whose subtype starts with PREFIX + `kind`. */
function cachedSlots(acc, kind) {
  const prefix = PREFIX + kind;

  return acc.controls.services
    .filter(
      (s) => typeof s.subtype === 'string' && s.subtype.startsWith(prefix),
    )
    .map((s) => ({
      index: Number(s.subtype.slice(prefix.length)),
      service: s,
    }));
}

/** Remove switches from `map` whose index is not in `keep`; `onDrop(i)` runs after each removal. */
function dropUnwanted(acc, map, keep, onDrop) {
  for (const [i, s] of map) {
    if (keep.has(i)) continue;
    acc.controls.removeService(s);
    acc.used.delete(s);
    map.delete(i);
    onDrop?.(i);
  }
}

/** Create an exclusive-group switch for slot `i` unless one exists. */
function addSlotSwitch(acc, { map, kind, i, name, group, set }) {
  if (map.has(i)) return;
  const s = acc.service(
    acc.controls,
    acc.hap.Service.Switch,
    `${kind}${i}`,
    name,
  );
  const ch = s.getCharacteristic(acc.C.On);

  ch.onGet(acc.getter(() => group.isOn(i)));
  acc.handleSet(ch, (v) => set(i, !!v));
  map.set(i, s);
}

// ------------------------------------------------------------------ presets

/** Display label for a preset slot (1-based for humans). */
export function presetLabel(index, all) {
  const zeroBased = all.some((p) => p.index === 0);

  return `Preset ${index + (zeroBased ? 1 : 0)}`;
}

/**
 * Add/remove preset switches to match enabled camera presets (capped by config). `initial` keeps cached
 * switches until the camera reports its list (avoids churn at startup).
 * @param {Accessory} acc
 */
export function reconcilePresets(acc, initial = false) {
  const max = acc.config.extras.presets;
  const all = acc.device.state.presets ?? [];
  /** @type {{ index: number }[]} */
  let wanted = all.filter((p) => p.enabled).slice(0, max);

  // re-adopt cached preset switches so the Home app keeps them until the list arrives
  if (initial && !wanted.length)
    wanted = cachedSlots(acc, 'preset-').map(({ index }) => ({
      index,
      cached: true,
    }));

  const keep = new Set(wanted.map((p) => p.index));

  dropUnwanted(acc, acc.presetServices, keep, (i) => {
    if (acc.presetGroup.isOn(i)) acc.presetGroup.clear();
  });

  for (const p of wanted)
    addSlotSwitch(acc, {
      map: acc.presetServices,
      kind: 'preset-',
      i: p.index,
      name: presetLabel(p.index, all.length ? all : wanted),
      group: acc.presetGroup,
      set: (i, on) => acc.setPreset(i, on),
    });
}

/** @param {Accessory} acc */
export function setPreset(acc, i, on) {
  const C = acc.C;

  if (!on) {
    acc.presetGroup.deselect(i);

    return;
  }

  acc.run(
    null,
    null,
    () => acc.device.presetGoto(i),
    () => {
      if (acc.presetGroup.deselect(i))
        acc.presetServices.get(i)?.updateCharacteristic(C.On, false);
    },
  );
  for (const off of acc.presetGroup.select(i))
    acc.presetServices.get(off)?.updateCharacteristic(C.On, false);
}

// ------------------------------------------------------------------ lullabies

function syncLullabyGroup(acc) {
  const playing = acc.device.state.whiteNoise?.index || 0;

  if (playing) acc.lullabyGroup.select(playing);
  else acc.lullabyGroup.clear();

  return playing;
}

/** @param {Accessory} acc */
export function reconcileLullabies(acc, initial = false) {
  const max = acc.config.extras.lullabies;
  /** @type {{ index: number, name?: string }[]} */
  let tracks = (acc.device.state.lullabies ?? []).slice(0, max);

  if (initial && !tracks.length)
    tracks = cachedSlots(acc, 'lullaby-').map(({ index, service }) => ({
      index,
      name: service.displayName,
    }));

  const keep = new Set(tracks.map((t) => t.index));

  dropUnwanted(acc, acc.lullabyServices, keep);
  syncLullabyGroup(acc);
  for (const t of tracks)
    addSlotSwitch(acc, {
      map: acc.lullabyServices,
      kind: 'lullaby-',
      i: t.index,
      name: t.name || `Lullaby ${t.index}`,
      group: acc.lullabyGroup,
      set: (i, on) => acc.setLullaby(i, on),
    });
}

/** @param {Accessory} acc */
export function setLullaby(acc, i, on) {
  const C = acc.C;

  if (on) {
    if (acc.lullabyGroup.isOn(i)) return;
    const off = acc.lullabyGroup.select(i);

    for (const o of off)
      acc.lullabyServices.get(o)?.updateCharacteristic(C.On, false);
    acc.run(
      'whiteNoise',
      i,
      () => acc.device.whiteNoisePlay(i),
      () => acc.renderLullabies(),
    );
  } else if (acc.lullabyGroup.deselect(i)) {
    acc.run(
      'whiteNoise',
      0,
      () => acc.device.whiteNoiseStop(),
      () => acc.renderLullabies(),
    );
  }

  acc.volumeBulb?.updateCharacteristic(C.On, acc.lullabyGroup.active !== null);
}

/** @param {Accessory} acc */
export function renderLullabies(acc) {
  const C = acc.C;
  const playing = syncLullabyGroup(acc);

  for (const [i, s] of acc.lullabyServices)
    s.updateCharacteristic(C.On, acc.lullabyGroup.isOn(i));
  acc.volumeBulb?.updateCharacteristic(C.On, playing > 0);
}

/** Volume bulb On: start the last (or first) track, or stop the playing one. */
function onVolumeBulbSet(acc, v) {
  const C = acc.C;
  const device = acc.device;
  const playing = device.state.whiteNoise?.index || 0;

  if (!!v === playing > 0) return;

  if (v) {
    const track = acc.lastTrack || device.state.lullabies?.[0]?.index || 1;

    acc.setLullaby(track, true);
    acc.lullabyServices.get(track)?.updateCharacteristic(C.On, true);
  } else {
    acc.setLullaby(playing, false);
    acc.lullabyServices.get(playing)?.updateCharacteristic(C.On, false);
  }
}

/** @param {Accessory} acc */
export function setupLullabyVolume(acc, svcAcc) {
  const C = acc.C;
  const device = acc.device;
  const s = acc.service(
    svcAcc,
    acc.hap.Service.Lightbulb,
    'lullaby-volume',
    'Lullaby Volume',
  );

  acc.volumeBulb = s;
  const on = s.getCharacteristic(C.On);

  on.onGet(acc.getter(() => (device.state.whiteNoise?.index || 0) > 0));
  acc.handleSet(on, (v) => onVolumeBulbSet(acc, v));
  const br = s.getCharacteristic(C.Brightness);
  const volume = () => Number(device.state.whiteNoiseVolume ?? 50);

  br.onGet(acc.getter(volume));
  acc.handleSet(br, (v) => {
    const n = Math.max(0, Math.min(100, Math.round(Number(v))));

    acc.run(
      'whiteNoiseVolume',
      n,
      () => device.setWhiteNoiseVolume(n),
      () => br.updateValue(volume()),
    );
  });
  acc.on('whiteNoiseVolume', () => br.updateValue(volume()));
}
