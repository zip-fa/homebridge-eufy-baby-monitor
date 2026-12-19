# Internal contracts

No dependency on (or patching of) any eufy SDK: every eufy protocol piece is implemented here.
Well-known generic libraries are used instead of hand-rolled ones (e.g. `protobufjs`,
`@homebridge/plugin-ui-utils`). Plain ESM JavaScript (`.js`, JSDoc types), Node >= 20.10. Tests use
`node:test`, offline. Lint and format with oxlint (type-aware) and oxfmt, with every rule followed
strictly and no disable comments.

Every module that ports logic from `@mega-yfue/eufy-sdk` or `homebridge-eufy` starts with:
`// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.`

Logger shape used everywhere: `{ debug(...a), info(...a), warn(...a), error(...a) }` (Homebridge's
`log` fits). Never log passwords, tokens, keys, or full serials at info level.

## Layout and owners

| Dir            | Module                                                                              | Exports                      |
| -------------- | ----------------------------------------------------------------------------------- | ---------------------------- |
| `src/cloud/`   | eufy cloud v6 ("Mega") HTTP API                                                     | `EufyCloud`                  |
| `src/p2p/`     | PPCS P2P session: discovery, handshake, reliable channel, crypto, commands          | `P2PSession`                 |
| `src/media/`   | live stream + talk-back on top of `P2PSession`                                      | `startLive`, `startTalkback` |
| `src/push/`    | FCM registration + MCS push socket + eufy push-token registration + event decode    | `EufyPush`                   |
| `src/e21/`     | E21 command table, state model, device facade                                       | `E21Device`, `E21`           |
| `src/homekit/` | Homebridge dynamic platform, accessories, camera streaming delegate (ffmpeg)        | `EufyBabyPlatform`           |
| `src/util/`    | shared helpers (`TypedEmitter`-free; use `node:events`)                             | —                            |
| `src/index.js` | `export default (api) => api.registerPlatform('EufyBabyMonitor', EufyBabyPlatform)` |                              |

## `src/cloud/index.js` — `EufyCloud extends EventEmitter`

```js
new EufyCloud({
    email,
    password,
    country /* 'US','UA',… */,
    storePath /* JSON file for tokens/keys */,
    log,
});
await cloud.login(); // -> { status: 'ok' } | { status: 'captcha', captchaId, image /* data: URL */ } | { status: '2fa', method }
await cloud.solveCaptcha(captchaId, answer); // same result shape as login()
await cloud.submitVerifyCode(code); // same result shape
await cloud.request(endpoint, body); // generic signed+encrypted v6 call, returns decoded `data`; auto re-login on expiry
await cloud.listDevices(); // -> [{ sn, name, model, deviceType, stationSn, firmware, params: { [paramId:string]: string }, raw }]
await cloud.getStation(sn); // -> raw cloud station/hub record for that sn (everything P2P needs: p2p_did, dsk keys, app_conn, ip, …)
await cloud.getThings(sn); // optional: things/handler metadata (no need to download vendor JS)
(cloud.userId, cloud.authToken); // for push registration
```

Session persistence: token + keys in `storePath`, reused across restarts; login only when needed.

## `src/p2p/index.js` — `P2PSession extends EventEmitter`

```js
new P2PSession({ station /* raw from cloud.getStation */, cloud /* for dsk key / lookup if needed */, log, preferLan: true })
await s.connect()              // LAN first (broadcast/unicast lookup), cloud relay/punch fallback
s.close()
s.connected                    // boolean
// events
'connect' ()   'close' (err?)
'message' ({ commandId, channel, data /* Buffer, decrypted */, json /* parsed if JSON */ , header })
'notify'  ({ cmd, payload })   // every 1351 NOTIFY_PAYLOAD JSON, e.g. {cmd:7000,payload:{value:72}}
// commands — all resolve on the device answer, reject with P2PCommandError(code) or timeout (default 8 s)
await s.sendJson(subCmd, data, { channel = 0 })        // 1700 CONTROL wrapper {commandType:subCmd, data}
await s.sendPayload(subCmd, payload, { channel = 0 })  // 1350 SET_PAYLOAD sub-command (mValue3 0)
await s.sendParam(paramId, value, { channel = 0 })     // direct/"auto" int param, e.g. 1035 privacy
await s.sendRaw(commandId, buffer, { channel = 0, expectAnswer = true })  // escape hatch for media module
```

**Answer frames (verified live on E21):** the reply to 1700 and 1350 is a 36-byte data frame on the
same commandId/channel whose first int32 LE is the result code and the remaining 32 bytes are zero.
Code 0 = OK; -1 / -128 = refused (e.g. live start while privacy is on returns -128). The SDK only
recognised 4-byte or 132-byte answers and timed out after 30 s — do not repeat that. Writes with the
same (commandId, subCmd) must be serialized; different ones may run concurrently.

## `src/media/index.js`

```js
const live = await startLive(session, { channel: 0, quality })  // EventEmitter
live.on('video', ({ codec /* 'h265'|'h264' */, data /* Annex-B access unit */, keyframe, timestamp, width, height }))
live.on('audio', ({ codec /* 'aac-lc' */, data /* ADTS frame */, sampleRate: 16000, channels: 1, timestamp }))
live.on('end', reason)  live.stop()

const tb = await startTalkback(session, { channel: 0 })  // requires an open live stream
tb.write(adtsFrame /* AAC-LC 16 kHz mono ADTS */)   tb.end()   tb.on('error')
```

Verified: E21 live = HEVC Main 1920x1080 @15 fps + AAC-LC 16 kHz mono; stop = command 1004; camera
notifies `{cmd:6246,payload:{num}}` (live viewer count). Talk-back (AAC-LC ADTS) was heard on the
camera; the camera mic is muted while talk-back audio plays (half-duplex).

## `src/push/index.js` — `EufyPush extends EventEmitter`

```js
new EufyPush({ cloud, storePath, log });
await push.start(); // FCM checkin/register (credentials persisted), MCS TLS socket, register token with eufy cloud
push.stop();
push.on('event', {
    sn,
    type /* numeric event type e.g. 3101 */,
    name /* 'motion'|'crying'|'sound'|'person'|'tempHigh'|'tempLow'|'babyLeft'|'babyEntered'|… */,
    time,
    raw,
});
```

E21 push event types: 3101 motion, 3104 crying, 3105 sound/noise, 3106 pet, 3107 baby left, 3108
baby entered, 3298 temperature high, 3299 temperature low, 3601 careArea, 3602 careAreaEntered, 3603
babyActivity. One map (`EVENTS` in `src/e21/commands.js`) serves push and P2P notifies.

## `src/e21/index.js` — `E21Device extends EventEmitter` (facade used by HomeKit)

```js
new E21Device({ cloud, info /* from listDevices */, log, keepConnected = true })
await dev.start()  dev.stop()
dev.state  // { online, privacy, led, nightVision, mic, speaker, speakerVolume, tracking, cruise,
           //   motionDetection, soundDetection, cryDetection, temperatureF, tempAlarmMin, tempAlarmMax, tempUnit,
           //   battery, charging, powerSource, powerCharge, rotateSpeed, flip, whiteNoise:{ index, name, mode, remaining }, whiteNoiseVolume, whiteNoiseTimer,
           //   presets:[{ index, enabled, isDefault }], liveViewers, lullabies:[{ index, name }] }
'state' (key, value, state)    'event' ({ name, type, time })   // name as in push, also from P2P notifies
await dev.rotate('left'|'right'|'up'|'down')
await dev.presetSave(i) / dev.presetGoto(i) / dev.presetDelete(i) / dev.refreshPresets()
await dev.setPrivacy(bool) / setLed(bool) / setNightVision(bool) / setMic(bool) / setSpeaker(bool) / setSpeakerVolume(0-100)
await dev.setTracking(bool) / setCruise(bool) / setMotionDetection(bool) / setSoundDetection(bool) / setCryDetection(bool)
await dev.setRotateSpeed(1-5) / setFlip(bool)
await dev.setTempAlarm({ min, max })      // °F as the camera stores it
await dev.whiteNoisePlay(index /* 1..n */, mode = 1) / whiteNoiseStop() / setWhiteNoiseVolume(0-100) / setWhiteNoiseTimer(sec)
const { stream, release } = await dev.live()  // shared, ref-counted live stream (EventEmitter from startLive: 'video','audio','end'); call release() when done
const tb = await dev.talkback()  // { write(adts), end(), on('error') }; holds its own live ref until tb.end()
dev.handlePush(ev)      // feed EufyPush 'event' objects; re-emitted as 'event' if ev.sn matches
dev.applyParams(params) // refresh state from cloud params map
dev.sn, dev.name, dev.info
```

## Verified E21 (T8354, fw 2.4.4.4, standalone) command table

| Function             | Wire                                                            | Payload                                             | Notes                                                                                                    |
| -------------------- | --------------------------------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| rotate               | 1700/6030                                                       | `{cmd_type:1, rotate_type:1..4, zoom:1, ivalue:-1}` | one step ≈ 15% frame width                                                                               |
| preset save          | 1700/6097 `{value:i}` then 1700/6032 `{settingstate:0,value:i}` |                                                     | 6032 always SAVES on E21 (SDK calls it goto — wrong)                                                     |
| preset goto          | 1700/6035                                                       | `{value:i}`                                         | verified moves                                                                                           |
| preset delete        | 1700/6033                                                       | `{value:i}`                                         |                                                                                                          |
| preset list          | 1700/6034                                                       | `{}`                                                | answer via notify `{cmd:6034,payload:{points:[{index,enable,zoom,isdefault}]}}` (10 slots)               |
| privacy              | param 1035 (auto int)                                           | 1 = privacy/off, 0 = camera on                      | notify 6250 `param_value` is 0 while privacy is ON; live view in privacy is refused (-128)               |
| status LED           | 1700/6014                                                       | `{value:1 \| 0}`                                    | 0 = off; 1 and 2 both light it (solid white); read any nonzero as on                                     |
| night vision         | 1350/1277                                                       | `{night_sion:0 \| 1, channel:0}`                    | verified                                                                                                 |
| mic                  | param 1240 (int)                                                | 0 / 1                                               | verified                                                                                                 |
| speaker on           | param 1241 (int)                                                | 0 / 1                                               | verified                                                                                                 |
| speaker volume       | param 1230 (int)                                                | 0..100                                              | verified                                                                                                 |
| tracking             | 1700/6016                                                       | `{value}`                                           |                                                                                                          |
| auto cruise          | 1700/6031                                                       | `{value}`                                           |                                                                                                          |
| motion detect        | 1700/6040                                                       | `{status}`                                          |                                                                                                          |
| sound detect         | 1700/6043                                                       | `{status}`                                          |                                                                                                          |
| cry notify           | 1350/6027                                                       | `{onoff:8}` bitmask                                 |                                                                                                          |
| temp monitor on      | 1350/7004                                                       | `{value}`                                           |                                                                                                          |
| temp alarm max/min   | 1700/7001, 1700/7002                                            | `{value}` °F                                        | verified; 1350 is refused (-103), a direct param is acknowledged but ignored                             |
| temp unit            | 1350/7003                                                       | `{value}`                                           | 1 = °F                                                                                                   |
| temperature          | notify `{cmd:7000,payload:{value:72}}`                          |                                                     | periodic, °F                                                                                             |
| battery              | notify `{cmd:1101,payload:{value:95}}`                          |                                                     |                                                                                                          |
| lullaby play         | 1700/7005                                                       | `{value:index(1..5), type:mode(1)}`                 | value 0 = stop; notify 7005 `{index,name,remaining_time,mode}` (index 0 carries a garbage name: ignored) |
| lullaby volume       | 1350/6283                                                       | `{volume}`                                          | stored 50                                                                                                |
| lullaby timer        | 1350/6282                                                       | `{time_sec}`                                        | stored 900                                                                                               |
| lullaby list         | param 6284                                                      | `{list:[{index,name}]}`                             | from cloud params                                                                                        |
| live start/stop      | 1700/1000 / 1004                                                |                                                     |                                                                                                          |
| talk-back start/stop | 1700/1001 / 1002                                                |                                                     |                                                                                                          |

Periodic noisy notifies to ignore: 7015 (Wi-Fi RSSI), 7033 (Wi-Fi status), 6258 (telemetry).

Also verified live: rotate speed 1700/6015 (the full 8-field struct, not `{value}`), flip param 1207
(int; it re-orients pan & tilt), watermark param 1214 (int 0 / 2).

**Charging.** Param 2111 is the charging flag (`'1'` cable in, `'0'` on battery) and drives
`state.charging` and HomeKit's Battery ChargingState. Params 6445 and 1293 are informational only.

**P2P params (commandId 1103).** About every 6 minutes the camera sends
`{main_sw_version, params:[{param_type, param_value, dev_type}]}` on the control channel. It is fed
through `applyParams` (same as cloud params) and event-logged as `p2p.params`. Cloud params are
refreshed every 5 minutes as well.

## Camera settings (`src/e21/settings*.js`)

One declarative table, `SETTINGS`, drives both the device and the settings UI. Each entry:

```js
{ key, label, section, type: 'toggle'|'select'|'range'|'schedule'|'rects'|'polygons'|'action',
  options?, min?, max?, step?, unit?, hint?, warning?, confirm?,
  read?:  { param, alt?, parse(raw) },            // cloud param / notify cmd -> value
  write:  { via: 'json'|'payload'|'param', cmd, build(value, { accountId, raw(id) }), rawAfter? },
  state?: { key, to, from },                       // mirrors an E21Device.state key
  confidence, liveVerified }
```

- `via` is the transport: `json` = 1700 `sendJson`, `payload` = 1350 `sendPayload`, `param` = direct
  int param. `settingMeta(e).wire` shows it as `1700/6014`, `1350/6027` or `param 1214`.
- `dev.getSettings()` returns `[{...meta, value}]` (actions always `null`).
  `await dev.setSetting(key, value)` validates (`SettingError`, a `RangeError`), sends and returns
  `{ key, value, code }`; a non-zero camera answer throws `P2PCommandError`. The old setters
  (`setLed`, `setPrivacy`, `setCryDetection`, …) delegate to it. `'setting'` (key, value) fires on
  every change, from a write, a cloud param or a notify.
- Notifications are one bitmask, 1350/6027 `{onoff}` (read as raw − 32): motion 1, person 2, pet 4,
  crying 8, sound 16. A write sends the whole mask with the one bit changed.
- Actions with `confirm: true` (restart) need the value `{ confirm: true }`.
- Never sent: format SD (1029), factory reset (1037) and remove device. The device name is skipped
  (no full body shape known).

| Section       | Settings                                                                                        |
| ------------- | ----------------------------------------------------------------------------------------------- |
| Detection     | 7: motion on/sensitivity, AI tracking, sound on/type/sensitivity, turn towards sounds           |
| Notifications | 7: crying, sound, motion, person, pet (6027 bits), interval, type                               |
| Recording     | 6: continuous recording/time/schedule, record audio, quality, stream to NAS                     |
| Pan & tilt    | 9: rotation speed, auto cruise, cruise schedule, auto-calibration, return to default, 4 actions |
| Video         | 5: night vision, live view quality, view mode, watermark, flip                                  |
| Zones         | 3: privacy zones (rects), lock privacy zones to pan & tilt, activity zones (polygons)           |
| Temperature   | 4: monitoring, too hot, too cold, unit                                                          |
| Lullaby       | 2: volume, timer                                                                                |
| General       | 8: camera on, status light, mic, speaker, speaker volume, time format, auto update, restart     |

## Settings bridge (UI server ↔ platform)

The custom settings UI runs in its own process, so camera settings go through two JSON files in the
plugin's storage folder (`src/util/paths.js`), written atomically (temp file + rename, mode 0600):

- `settings-req-<last 4 of serial>.json` — written by the UI server:
  `{ requests: [{ id, key, value, at }] }`, at most 20, each dropped after 60 s.
- `settings-<last 4 of serial>.json` — written by the platform (`SettingsBridge`):
  `{ at, running, online, keepConnected, settings: [{...meta, value}], results: { [id]: { id, key, ok, code?, error?, at } } }`,
  at most 50 results. Rewritten on every change and every 10 s.

The UI treats the platform as running only if `running === true` and `at` is under 45 s old. A
change is rejected, never queued, when the platform is not running or an always-connected camera is
offline. Each applied change is logged at debug and in the event log as `settings.set`
`{ key, value, ok, code, error }`. UI routes: `/camera-settings` `{serial}` and `/camera-setting`
`{serial, key, value}` → `{ id }`; the page polls `/camera-settings` until `results[id]` appears.

## p2p internals for media

Additions to the `P2PSession` contract above, used by `src/media`. Everything here is level-1
(AES-128-ECB, key derived from the serial + DID). The E21 answers GATEWAYINFO with a cipher id (not
refused), but level-1 works for every command used, so the session never negotiates level-2.

```js
new P2PSession({ station, cloud, log,
  preferLan = true,   // LAN lookups first; the cloud lookup joins after timing.lanGraceMs (3 s)
  lanOnly = false,    // never use the cloud lookup or relay
  lanIp,              // camera LAN IP; else station.params 1176 (list or dict form), else local_ip / ip_addr
  broadcast = true,   // also send 255.255.255.255 lookups (dropped automatically if the OS refuses)
  accountId,          // override; default station.member.admin_user_id ?? cloud.userId
  socketFactory,      // tests: returns a dgram-like udp4 socket
  timing })           // overrides: connectTimeoutMs 45000, commandTimeoutMs 8000, heartbeatMs 5000,
                      //   peerSilenceMs 30000, retransmitMs 150 (doubling to 1000), retransmitDeadlineMs 6000,
                      //   reorderWaitMs 250, videoReorderWaitMs 700, audioRetransmitMs 700, audioMaxSends 2

s.accountId          // string. Put it in the live-start JSON (account_id / accountId / mValueStrSub).
s.gatewayInfo        // { cipherId, refused, data } once the 1100 reply arrives (sent automatically on connect)
s.remoteAddress      // { host, port } of the peer (LAN or relay)
s.inFlight           // { [dataType]: count } of un-ACKed outbound datagrams
```

**Inbound media.** `'message'` fires for every 1300 (video) and 1301 (audio) frame, after DRW
reordering and multi-datagram reassembly. These frames are not decrypted:

- `data` and `raw` are both the frame body exactly as it arrived.
- `header` is `{ commandId, bytesToRead, version, channel, signCode, type }`.
- `dataType` is 1 (VIDEO) for media.

The media module decrypts the frames itself. `s.decodeVideoFrame(data, signCode)` and
`s.rsaModulus()` are optional helpers that use a key pair the session holds.

**Gaps.** `'videoGap'` () fires when a VIDEO datagram hole is abandoned or the sequence restarts.
The partial frame spanning the gap is discarded, so wait for the next key frame. `'audioGap'` (seq)
fires when an outbound talk-back audio datagram was never ACKed. `'sendGap'` ({dataType, seq}) is
the general form of `'audioGap'`, for any data type.

**Commands media uses:**

```js
await s.sendJson(1000, startLiveData, { channel }); // live start. The session sets frame type byte 11
// (level-1 own-session start) on every 1700/1000.
// Resolves {code:0}; refusal → P2PCommandError(code), e.g. -128.
await s.sendJson(1001 | 1002, { transaction }, { channel }); // talk-back start / stop
s.sendLiveKeepalive(channel); // void 1139 on the channel (reliable; returns Promise<boolean acked>)
s.stopLiveMedia(channel); // 1004. Level-1: a void 1004 on the channel. If gatewayInfo reports
// cipher 0 or refused: a clear [channel u32 LE] body. Promise<boolean acked>.
s.sendAudioFrame(channel, adts); // 1301 on DRW dataType 1 (VIDEO): own seq counter, signCode 0, body
// [len u32 LE][channel u32 LE][8 zero] + ADTS. Retransmitted every 700 ms,
// at most 2 sends; returns { seq, acked } (undefined when not connected)
```

**Fallbacks** (equivalent to the calls above):

- `s.sendRaw(1139, Buffer.alloc(0), { channel, expectAnswer: false })`: an empty body is accepted.
  It resolves `{code:null, ackOnly:true}` on the DRW ACK, and rejects `ETIMEDOUT` if the ACK never
  comes.
- `s.sendRaw(1301, body, { channel, dataType: 'video', encrypt: false, expectAnswer: false })` sends
  on the VIDEO data type with its own sequence counter. Retransmission is bounded as for
  `sendAudioFrame`. It resolves immediately with `{code:null, ackOnly:true, seq}`.
- More `sendRaw` options: `encrypt` (level-1 ECB, signCode 1), `signCode`, `type`, `magic`,
  `timeoutMs`, `subCmd`.

**Lowest level.**
`s.sendCommand({ commandId, body, channel, signCode, encrypt, dataType, magic, type, reliable })`
returns `{ seq, acked }`. `reliable` takes `true`, `false`, or
`{retransmitMs, maxSends, deadlineMs}`. `s.sendVoid(commandId, channel = 255)` sends a void command.
`s.waitAnswer(commandId, channel, timeoutMs)` returns `{ promise, cancel }` for the next int32
result frame. `s.level1Encrypt(buf)` and `s.level1Decrypt(buf)` expose the level-1 cipher.

**Errors.** `P2PCommandError.code` is either a number (the device result code) or one of these
strings:

- `'ETIMEDOUT'`: no answer arrived, or the datagram was never ACKed.
- `'ENOTCONN'`: the session is not connected.
- `'ECLOSED'`: the session closed while the command was pending.

`subCmd` and `channel` are set on the error when known.
