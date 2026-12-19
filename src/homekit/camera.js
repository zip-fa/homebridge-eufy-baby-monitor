// Portions adapted from homebridge-eufy (Apache-2.0): camera controls / operating mode. See NOTICE.
//
// Camera half of BabyMonitorAccessory: CameraController (streaming + optional HKSV), controller-owned
// Microphone / Speaker, and the CameraOperatingMode service.

import { RESOLUTIONS } from './constants.js';
import {
  privacyToCameraActive,
  cameraActiveToPrivacy,
  ledToIndicator,
  indicatorToLed,
} from './logic.js';
import { RecordingDelegate } from './recording.js';
import { StreamingDelegate } from './streaming.js';

/** @typedef {import('./accessory.js').BabyMonitorAccessory} Accessory */

const RECORDING_RESOLUTIONS = [
  [1920, 1080, 15],
  [1280, 720, 15],
  [640, 360, 15],
  [1920, 1080, 30],
  [1280, 720, 30],
  [640, 360, 30],
];

function h264Codec(hap) {
  return {
    profiles: [
      hap.H264Profile.BASELINE,
      hap.H264Profile.MAIN,
      hap.H264Profile.HIGH,
    ],
    levels: [
      hap.H264Level.LEVEL3_1,
      hap.H264Level.LEVEL3_2,
      hap.H264Level.LEVEL4_0,
    ],
  };
}

/** HAP streaming audio options for the probed codec. */
function streamingAudio(hap, codec, twoWayAudio) {
  const opus = codec === 'opus';
  const rates = hap.AudioStreamingSamplerate;

  return {
    twoWayAudio,
    codecs: [
      {
        type: opus
          ? hap.AudioStreamingCodecType.OPUS
          : hap.AudioStreamingCodecType.AAC_ELD,
        samplerate: opus ? [rates.KHZ_16, rates.KHZ_24] : [rates.KHZ_16],
        audioChannels: 1,
        bitrate: 0,
      },
    ],
  };
}

/** HKSV recording options. */
function recordingOptions(hap, { profiles, levels }, delegate) {
  return {
    options: {
      prebufferLength: 4000,
      overrideEventTriggerOptions: [hap.EventTriggerOption?.MOTION ?? 1],
      mediaContainerConfiguration: [
        {
          type: hap.MediaContainerType?.FRAGMENTED_MP4 ?? 0,
          fragmentLength: 4000,
        },
      ],
      video: {
        type: hap.VideoCodecType?.H264 ?? 0,
        parameters: { profiles, levels },
        resolutions: RECORDING_RESOLUTIONS.map((r) => [...r]),
      },
      audio: {
        codecs: [
          {
            type: hap.AudioRecordingCodecType?.AAC_LC ?? 0,
            samplerate: hap.AudioRecordingSamplerate?.KHZ_32 ?? 3,
            bitrateMode: 0,
            audioChannels: 1,
          },
        ],
      },
    },
    delegate,
  };
}

/** @param {Accessory} acc */
function cameraOptions(acc) {
  const hap = acc.hap;
  const cfg = acc.config;
  const codec = h264Codec(hap);
  /** @type {any} */
  const options = {
    cameraStreamCount: 2,
    delegate: acc.streaming,
    streamingOptions: {
      supportedCryptoSuites: [hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
      video: {
        codec,
        resolutions: RESOLUTIONS.map((r) => [...r]),
      },
    },
  };

  if (acc.audio.codec)
    options.streamingOptions.audio = streamingAudio(
      hap,
      acc.audio.codec,
      cfg.video.twoWayAudio,
    );

  if (cfg.hksv) {
    acc.recording = new RecordingDelegate({
      hap,
      device: acc.device,
      log: acc.log,
      ffmpegPath: acc.ffmpegPath,
      config: cfg,
      label: acc.label,
    });
    options.recording = recordingOptions(hap, codec, acc.recording);
    options.sensors = { motion: acc.motion };
  }

  return options;
}

/** HomeKit speaker change → device speaker on/off + volume. */
function onSpeakerChange(acc, ctl, muted, volume) {
  const device = acc.device;

  if (device.state.speaker === !muted && device.state.speakerVolume === volume)
    return;
  acc.run(
    'speaker',
    !muted,
    async () => {
      if (device.state.speaker !== !muted) await device.setSpeaker(!muted);

      if (volume != null && device.state.speakerVolume !== volume)
        await device.setSpeakerVolume(volume);
    },
    () => {
      ctl.setSpeakerMuted?.(!device.state.speaker);
      ctl.setSpeakerVolume?.(device.state.speakerVolume);
    },
  );
}

/** Microphone / Speaker services are owned by the controller. */
function bindControllerAudio(acc, ctl) {
  const device = acc.device;
  const st = device.state;

  ctl.setMicrophoneMuted?.(!st.mic);
  ctl.setSpeakerMuted?.(!st.speaker);
  ctl.setSpeakerVolume?.(st.speakerVolume ?? 80);
  ctl.on?.('microphone-change', (muted) => {
    acc.log.debug(`[${acc.label}] HomeKit set Microphone muted = ${muted}`);
    acc.run(
      'mic',
      !muted,
      () => device.setMic(!muted),
      () => ctl.setMicrophoneMuted?.(!device.state.mic),
    );
  });
  ctl.on?.('speaker-change', (muted, volume) => {
    acc.log.debug(
      `[${acc.label}] HomeKit set Speaker muted = ${muted}, volume = ${volume}`,
    );
    onSpeakerChange(acc, ctl, muted, volume);
  });
  acc.on('mic', () => ctl.setMicrophoneMuted?.(!device.state.mic));
  acc.on('speaker', () => ctl.setSpeakerMuted?.(!device.state.speaker));
  acc.on('speakerVolume', () =>
    ctl.setSpeakerVolume?.(device.state.speakerVolume),
  );
}

/** @param {Accessory} acc */
export function setupCamera(acc) {
  const streaming = new StreamingDelegate({
    hap: acc.hap,
    device: acc.device,
    log: acc.log,
    ffmpegPath: acc.ffmpegPath,
    config: acc.config,
    audio: acc.audio,
    label: acc.label,
  });

  acc.streaming = streaming;
  const controller = new acc.hap.CameraController(cameraOptions(acc));

  acc.controller = controller;
  streaming.controller = controller;
  acc.camera.configureController(controller);
  bindControllerAudio(acc, controller);
  acc.on('privacy', () => {
    if (acc.device.state.privacy) streaming.stopAll('privacy on');
  });
}

/** Controller-owned operating-mode service, or our own when HKSV is off. */
function operatingModeService(acc) {
  const C = acc.C;
  const svc = acc.controller?.recordingManagement?.operatingModeService;

  if (svc) return svc;
  const own = acc.service(
    acc.camera,
    acc.hap.Service.CameraOperatingMode,
    'opmode',
    'Camera Mode',
  );
  const ctx = acc.camera.context ?? (acc.camera.context = {});

  const snapshots = own
    .getCharacteristic(C.EventSnapshotsActive)
    .onGet(() => ctx.eventSnapshotsActive ?? 1);

  acc.handleSet(snapshots, (v) => {
    ctx.eventSnapshotsActive = Number(v);
  });

  return own;
}

function bindCameraActive(acc, svc) {
  const device = acc.device;
  const active = svc.getCharacteristic(acc.C.HomeKitCameraActive);
  const read = () => privacyToCameraActive(device.state.privacy);

  active.onGet(acc.getter(read));
  acc.handleSet(active, (v, _ctx, connection) => {
    const privacy = cameraActiveToPrivacy(v);

    // internal (connection-less) writes and no-op writes never reach the camera
    if (connection === undefined || privacy === device.state.privacy) return;
    acc.run(
      'privacy',
      privacy,
      () => device.setPrivacy(privacy),
      () => active.updateValue(read()),
    );
  });
  acc.on('privacy', () => active.updateValue(read()));
}

function bindNightVision(acc, svc) {
  const device = acc.device;
  const nv = svc.getCharacteristic(acc.C.NightVision);

  nv.onGet(acc.getter(() => !!device.state.nightVision));
  acc.handleSet(nv, (v) =>
    acc.run(
      'nightVision',
      !!v,
      () => device.setNightVision(!!v),
      () => nv.updateValue(!!device.state.nightVision),
    ),
  );
  acc.on('nightVision', () => nv.updateValue(!!device.state.nightVision));
}

function bindIndicator(acc, svc) {
  const device = acc.device;
  const ind = svc.getCharacteristic(acc.C.CameraOperatingModeIndicator);

  ind.onGet(acc.getter(() => ledToIndicator(device.state.led)));
  acc.handleSet(ind, (v) => {
    const led = indicatorToLed(v);

    acc.run(
      'led',
      led,
      () => device.setLed(led),
      () => ind.updateValue(ledToIndicator(device.state.led)),
    );
  });
  acc.on('led', () => ind.updateValue(ledToIndicator(device.state.led)));
}

/** @param {Accessory} acc */
export function setupOperatingMode(acc) {
  const svc = operatingModeService(acc);

  acc.opmode = svc;
  bindCameraActive(acc, svc);
  bindNightVision(acc, svc);
  bindIndicator(acc, svc);
}
