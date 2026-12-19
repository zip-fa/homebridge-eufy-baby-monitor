# homebridge-eufy-baby-monitor

A Homebridge plugin for the **eufy Baby Monitor E21 (T8354)**. It has its own implementation of the
eufy cloud login, the P2P transport, live media, talk-back and push. It doesn't depend on or patch
any eufy SDK, and it uses only a few well-known libraries (`protobufjs`,
`@homebridge/plugin-ui-utils`).

> **Not affiliated with, endorsed by, or supported by Anker Innovations or eufy.** "eufy" is a
> trademark of its owner and is used here only to describe compatibility. Use at your own risk.

## Features

| In the Home app                                                            | E21 function                                                    |
| -------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Camera live view (H.264, transcoded from the camera's 1080p HEVC)          | live stream over local P2P                                      |
| Two-way audio (tap the mic button in the camera view)                      | talk-back to the camera speaker                                 |
| Snapshot                                                                   | first keyframe of a short live session                          |
| Camera on/off, night vision, status light (camera settings)                | privacy mode, night vision, LED                                 |
| Microphone / speaker mute, speaker volume                                  | camera mic and speaker                                          |
| Motion, Crying and Sound sensors                                           | detection events (P2P + push)                                   |
| Temperature sensor, Too Hot / Too Cold sensors                             | built-in thermometer and the alert thresholds set on the camera |
| Pan Left / Right, Tilt Up / Down buttons                                   | pan/tilt motor                                                  |
| Preset buttons                                                             | go to positions saved in the eufy app                           |
| One switch per lullaby / white-noise track, plus a "Lullaby Volume" dimmer | built-in sounds                                                 |
| Tracking, Auto Cruise, detection switches                                  | camera options                                                  |
| HomeKit Secure Video (optional)                                            | recording triggered by motion/crying/sound                      |

In the plugin's settings page (Homebridge UI), each camera card also has **Camera settings**: the
eufy app's E21 settings screen, applied to the camera live while Homebridge runs — detection and
sensitivities, notification types, recording and schedules, pan & tilt (speed, cruise, calibration,
default angle), video (night vision, quality, watermark, flip), privacy and activity zones,
temperature alerts, lullaby volume and timer, status light, mic and speaker, and restart. Settings
not yet confirmed on a real camera are marked "unverified". Changes are never queued: they are
refused when Homebridge is not running or the camera is offline.

HomeKit has no native pan/tilt or lullaby controls, so these appear as switches. They sit on the
camera accessory, so the Home app lists them under the live view when you open the camera. Turn on
**Separate Controls Accessory** (`companionAccessory: true`) to move them to their own "Controls"
accessory instead; that accessory can stay bridged when the camera is unbridged.

## Requirements

- Homebridge 1.8+ or 2.x, Node.js 20.10+
- `ffmpeg` with HEVC decoding, libx264, and libfdk_aac (for HomeKit's AAC-ELD audio). The ffmpeg
  shipped with the official `homebridge/homebridge` Docker image has all three. You can set a custom
  path with `ffmpegPath`.
- The camera must be on the same LAN as Homebridge for the best latency. A cloud relay fallback is
  used otherwise.
- A eufy account that owns the camera. We recommend creating a **second eufy account** and sharing
  the camera with it from the eufy app. Logging in with the plugin can sign the main account out of
  the phone app.

## Configuration

```json
{
    "platform": "EufyBabyMonitor",
    "name": "Eufy Baby Monitor",
    "email": "you@example.com",
    "password": "…",
    "country": "US"
}
```

Sign in, pick cameras and change per-camera settings in the plugin's settings page in the Homebridge
UI. If eufy asks for a captcha or an email verification code, that page shows it; the plugin picks
up the sign-in without a restart. Every option is also under "All options" (`config.schema.json`).

## Protocol notes

`docs/CONTRACTS.md` documents the E21 command table that was verified against a real device
(firmware 2.4.4.4), including:

- the E21's 36-byte command acknowledgement, which older libraries don't recognize (it causes 30 s
  timeouts);
- preset "go to", which is command 6035 (6032 _saves_ the preset on this model).

## Credits and license

Apache-2.0. Parts of the protocol implementation are ported from
[`@mega-yfue/eufy-sdk`](https://www.npmjs.com/package/@mega-yfue/eufy-sdk) and
[`homebridge-eufy`](https://github.com/homebridge-plugins/homebridge-eufy) (both Apache-2.0). See
`NOTICE`.
