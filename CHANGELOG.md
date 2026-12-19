# Changelog

## 0.2.0

### Fixed

- Live view now plays. Before, it showed one frame and never loaded on iPhone. libx264's
  `zerolatency` tune cut each frame into one slice per thread, ffmpeg packed the small slices into
  STAP-A packets, and iOS discarded every frame. Frames are now encoded as a single slice.

### Changed

- Live view quality: libx264 uses the `veryfast` preset instead of `ultrafast`.
- New **Full Quality Live View** setting (`video.fullQuality`, on by default). It streams 1080p at
  the configured max bitrate instead of the smaller size and bitrate HomeKit asks for (often 720p at
  about 300 kbps). Turn it off on slow uplinks.
- **Breaking:** **Separate Controls Accessory** (`companionAccessory`) now defaults to off.
  Pan/tilt, presets, lullabies, temperature, battery and detection switches sit on the camera
  accessory, and the Home app lists them under the live view. The old "Controls" accessory is
  removed on update, so redo any automations that used its switches. To keep the old layout, set
  `"companionAccessory": true`.

## 0.1.0

- Initial release.
