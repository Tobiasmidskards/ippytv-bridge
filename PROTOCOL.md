# IPPYTV remote control protocol v1

The contract between the IPPYTV app and `ippytv-bridge`. The app connects **out**
to the bridge over WebSocket (`ws://<bridge>:8787/app` on the home network, `wss://`
for public hosts). The Swift models live in
`Shared/Features/RemoteControl/Models/RemoteControlProtocol.swift`, and the
TypeScript types in `bridge/src/protocol.ts`. When one changes, the other and
this document must follow.

All frames are UTF-8 JSON text frames. Unknown fields are ignored, so new
optional fields do not require a new protocol version.

Language: the app's free-text fields (`message`, diagnosis `findings`, `report`
and the other human-readable reasons and summaries) are currently Danish. This
document shows example values in English. Field names, codes and enum values are
the stable contract; do not parse the free text.

## Privacy

No message may contain a stream URL, logo URL, username, password or the
internal `IPTVChannel.id` (it contains the stream URL). Channels are identified
externally by a **remote id**:

```
"c_" + hex(HMAC-SHA256(installSecret, IPTVChannel.id))[0..<24]
```

`installSecret` is 32 random bytes, created on first use and stored in the
device's Keychain. The id is stable for the same channel on the same
installation and reveals nothing about the channel's address.

## Finding the bridge

The bridge advertises the app endpoint over Bonjour/mDNS as `_ippytv-bridge._tcp`
(TXT: `path=/app`, `protocol=1`). The app only browses while the remote control
setup is open on screen, and then offers to connect to the bridge by name. The
app stores the service name and resolves the address again on every connection,
so a new IP address on the server is found automatically. The last resolved
address is kept as a fallback. Turn advertising off with `IPPYTV_BRIDGE_MDNS=0`.

## Handshake

The app's first frame must arrive within 5 seconds, or the bridge closes the
connection.

Reverse pairing (default): the app asks to pair, the bridge issues a code, the
TV shows it, and the owner approves it through their assistant
(`ippytv_approve_device`) or with `ippytv-bridge approve <code>`:

```json
{"type":"pair_request","protocol":1,"deviceName":"Apple TV","platform":"tvOS","appVersion":"1.0.2"}
```

```json
{"type":"pairing_code","code":"123456","expiresAt":"2026-12-05T18:52:10.000Z"}
```

The connection stays open (without the 5-second limit) until the code is
approved (`paired`), expires after 10 minutes (`rejected` with `expired`), or the
app closes it. At most three Apple TVs can wait at a time. Wrong approvals count
towards the limit of 20 failures per hour (`rate_limited`). The bridge stores only
a salted SHA-256 of the code.

Pairing with a one-time code from the bridge (requested with `ippytv-bridge pair`
or the MCP tool `ippytv_create_pairing_code`):

```json
{"type":"pair","protocol":1,"code":"123456","deviceName":"Apple TV","platform":"tvOS","appVersion":"1.0.2"}
```

Reconnecting with a previously issued device token:

```json
{"type":"hello","protocol":1,"token":"<base64url>","deviceName":"Apple TV","platform":"tvOS","appVersion":"1.0.2"}
```

The bridge's replies:

```json
{"type":"paired","token":"<32 bytes base64url>","deviceId":"d_3f2a…"}
{"type":"welcome","deviceId":"d_3f2a…","bridgeVersion":"0.1.0"}
{"type":"rejected","reason":"invalid_code"}
```

- `paired`: the connection is approved right away. The app stores the token in
  Keychain and uses `hello` from then on. The bridge stores only the SHA-256 of
  the token.
- `welcome`: the token is valid.
- `rejected` is followed by a close. `reason` is one of
  `invalid_code`, `expired`, `rate_limited`, `unknown_token`, `protocol`,
  `replaced` (a newer connection from the same device took over; close code 4000),
  and, from a hosted bridge only, `subscription_inactive` (see below; close code
  4003). Every other rejection closes with 4003 too. An app that does not know a
  reason treats it as unknown.

### Hosted bridge (IPPYTV Connect)

A hosted bridge (`ippytv-bridge hosted`) serves many households from one
process. A household is one App Store subscription to IPPYTV Connect: there is
no pairing, and the app proves the subscription with the StoreKit 2 signed
transaction (`Transaction.jwsRepresentation`) of its current entitlement
instead of a device token. The app connects to `wss://<public host>/app` and
sends, within 5 seconds:

```json
{"type":"hosted_hello","protocol":1,"signedTransaction":"<JWS>","deviceName":"Apple TV","platform":"tvOS","appVersion":"1.1.0"}
```

The bridge verifies the transaction offline: the certificate chain up to the
pinned Apple Root CA G3 with Apple's OIDs, the ES256 signature, the app's bundle
id, an allowed environment (`Production` or `Sandbox`, never `Xcode` or
`LocalTesting`), an allowed product id, no revocation, and an `expiresDate` in
the future. The household is `environment` + `originalTransactionId`, which is
stable across renewals and the same on every device signed in with the Apple ID
that bought it. Replies:

```json
{"type":"welcome","deviceId":"h_x9Kq…","bridgeVersion":"0.1.0","activeUntil":"2027-01-27T12:00:00.000Z"}
{"type":"rejected","reason":"subscription_inactive"}
```

- `welcome.activeUntil` (only sent by a hosted bridge) is when the subscription
  period ends. `deviceId` is a random household id.
- `subscription_inactive`: the transaction is expired, revoked, not signed by
  Apple for this app and product, or for a disabled environment. The bridge
  also sends it, and closes with 4003, on an open connection when
  `activeUntil` passes. The app should then read its entitlements again: with a
  newer active transaction it reconnects with that one (a renewal); otherwise
  it shows that the subscription has ended and does not retry.
- A second connection for the same household replaces the first (`replaced`).

After `welcome` everything is protocol v1 as described here, except that a
hosted bridge never sends `set_live_viewers` (no live in browser) and never
uses pyatv.

The phone and the TV get the household's personal MCP address over HTTPS on
the same host:

```
POST /v1/connection          {"signedTransaction":"<JWS>"}
POST /v1/connection/rotate   {"signedTransaction":"<JWS>"}
```

```json
{"mcpUrl":"https://<public host>/mcp/<token>","appUrl":"wss://<public host>/app","activeUntil":"2027-01-27T12:00:00.000Z"}
```

- `rotate` issues a new MCP token; the old address is rejected (401) at once.
- Errors: `400 {"error":"bad_request"}` (not JSON or no `signedTransaction`),
  `403 {"error":"subscription_inactive"}`, `413 {"error":"too_large"}` (the body
  limit is 64 KB), `429 {"error":"rate_limited"}` (per client address).
- The same transaction (or a renewal of it, from any device of the household)
  always returns the same `mcpUrl` until it is rotated.
- `mcpUrl` is a secret: anyone who has it can control the household's IPPYTV
  while the app is connected. Never log it.

On `POST /mcp/<token>` an unknown or rotated token gets 401. For a household
whose subscription has ended, MCP still answers, but every tool returns an
error saying that the IPPYTV Connect subscription has ended.

The bridge keeps one active app connection at a time. It sends a WebSocket ping
every 20 seconds and drops a connection that has not answered for 45 seconds.
The app sends its own ping every 25 seconds and reconnects if the reply is missing.

## Requests

The bridge sends:

```json
{"type":"request","id":"r42","method":"list_channels","params":{"section":"favorites","offset":0,"limit":20}}
```

The app always answers with the same `id`:

```json
{"type":"response","id":"r42","ok":true,"result":{}}
{"type":"response","id":"r42","ok":false,"error":{"code":"not_found","message":"Channel not found."}}
```

Error codes: `not_found`, `no_library`, `sensitive_screen`, `not_playing`,
`busy`, `bad_request`, `unsupported`, `ambiguous`, `internal`. `message` is a short
text (currently Danish) that can be shown as is.

`ambiguous` means several different channels match equally well. The error then
also has `candidates` (`[Candidate]`), and nothing has been played:

```json
{"type":"response","id":"r42","ok":false,"error":{"code":"ambiguous","message":"Several different channels match “svt”.","candidates":[]}}
```

## Events

```json
{"type":"event","event":"state","data":{ "...": "AppState" }}
```

Sent right after `welcome`/`paired` and then on every change of screen, profile,
channel or playback state, at most once per second (the last change is always
sent). A change of `foreground` is sent immediately, bypassing the one-second
limit, because tvOS may suspend the app right after.

## Types

`Program`:

```json
{"title":"TV Avisen","start":"2026-12-05T18:30:00Z","end":"2026-12-05T19:00:00Z"}
```

`Channel`:

```json
{"id":"c_9b1e…","number":1,"name":"DR1","group":"Denmark","isFavorite":true,"now":Program|null}
```

`number` is the channel's 1-based position in the full channel list.

`Candidate` is a `Channel` plus what tells versions of the same channel apart:

```json
{"id":"c_9b1e…","number":12,"name":"DK: DR1 ᵁᴸᵀᴿᴬ ᴿᴬᵂ","group":"DK| DENMARK ᵁᴸᵀᴿᴬ ᴿᴬᵂ ᴰᴼᴸᴮʸ ᴬᵁᴰᴵᴼ",
 "isFavorite":false,"now":Program|null,
 "baseName":"DR 1","country":"DK","quality":"SD|HD|FHD|UHD|null","tags":["Ultra","RAW","Dolby"],
 "isBackup":false,"isRecent":true,
 "matchReason":"id|exact|name|fuzzy|guide_now|guide_next|variant|search","score":1080,"guideMatch":Program|null}
```

Quality and tags are read from the name, also when the source writes them in
superscript characters: "DK: DR1 ᴴᴰ" gives `baseName` "DR 1" and `quality` "HD",
"ᶠᴴᴰ" gives "FHD" and "⁴ᴷ" "UHD". `tags` are readable tags in the order they
appear (e.g. "RAW", "Ultra", "HEVC", "HDR", "Dolby", "Atmos", "50 fps"; unknown
upper-case superscript words) and `[]` when there are none. The group name only
contributes the audio tags "Dolby" and "Atmos", because a group such as
"DENMARK ᴴᴰ/ᴿᴬᵂ" describes a mixed group. Older apps do not send `tags`; the
bridge must not rely on the field.

Variants of the same channel (same `baseName`) never give `ambiguous`. Without a
stated preference the favorite wins, then the most recently watched, then the
preferred country, the highest quality, non-backup, and finally the plain version
with the fewest tags (HD before RAW and Ultra). An explicitly requested quality
or tag ("DR1 raw", "DR1 fhd") wins over favorite and recently watched.

`Account` (Xtream profiles only, never username or password):

```json
{"auth":true,"status":"active|expired|disabled|banned|unknown","expiresAt":"…"|null,
 "activeConnections":1,"maxConnections":1,"atCapacity":true,"updatedAt":"…"|null}
```

`AppState`:

```json
{
  "screen": "launching|onboarding|profiles|library|player|profile_editor|football",
  "profileName": "Living Room",
  "libraryLoaded": true,
  "channelCount": 1234,
  "playback": {
    "state": "idle|connecting|buffering|playing|paused|retrying|failed",
    "statusText": "Live playback running",
    "isFullscreen": true,
    "channel": Channel|null,
    "now": Program|null,
    "next": Program|null
  },
  "liveShare": {"enabled": true, "available": false, "reason": "direct"},
  "foreground": "active|inactive|background",
  "updatedAt": "2026-12-05T18:42:10Z"
}
```

`liveShare` is optional and only sent by apps that have the live-in-browser
setting (see [Live in browser](#live-in-browser)). If the field is missing, the
app is too old.

`foreground` says whether IPPYTV is what the TV is showing. `playback.state` is
only the player's state: under the screen saver the channel keeps playing behind it.

- `active`: IPPYTV is in front (`UIApplication.didBecomeActive`).
- `inactive`: the app is running, but system content covers it, e.g. the screen
  saver, the tvOS user picker or Control Center (`willResignActive`). The
  connection stays up.
- `background`: the app is leaving the screen (Home screen, another app, sleep).
  The app sends this final state within at most 2 seconds and then closes the
  connection; it reconnects when it comes back to the front.

The field is optional for the bridge: if it is missing, the app predates the
visibility check, and the bridge cannot know whether the app is in front. A
channel is on the TV when `foreground` is `active`, `screen` is `player`, and
`playback.state` is `playing` (confirmed video frame).

`screen` is `player` when a channel is shown full screen, and `library` when the
channel list (possibly with a preview) is shown. `football` means the app's
built-in TV schedule window is open on top of the channel list.

## Methods

| Method | Params | Result |
| --- | --- | --- |
| `status` | `{}` | `AppState` |
| `list_groups` | `{}` | `{"totalChannels":n,"favoritesCount":n,"recentCount":n,"groups":[{"name":"Denmark","channelCount":n}]}` |
| `list_channels` | `{"section":"all"\|"favorites"\|"recent"\|"<group>","offset":0,"limit":50}` | `{"section":"…","total":n,"offset":0,"channels":[Channel]}` |
| `search_channels` | `{"query":"danish dr two","limit":20}` | `{"query":"…","interpreted":{"base":"DR 2","country":"DK","quality":null},"total":n,"channels":[Candidate]}` |
| `get_guide` | `{"channel":"<remote id or name>"}` | `{"channel":Channel,"now":Program\|null,"next":Program\|null,"guideAvailable":true}` |
| `play_channel` | `{"channel":"<remote id or name>"}` | `{"channel":Channel,"state":AppState}` |
| `playback` | `{"action":"play\|pause\|toggle\|stop\|back"}` | `{"action":"…","state":AppState}` |
| `screenshot` | `{"maxWidth":1280,"quality":0.7}` | `{"mimeType":"image/jpeg","data":"<base64>","width":1280,"height":720,"screen":"player","videoIncluded":true,"videoReason":null,"foreground":"active"}` |
| `diagnose_channel` | `{"channel":"<optional>"}` | `Diagnosis` |
| `channel_variants` | `{"channel":"…","limit":10}` | `{"channel":Candidate,"variants":[Candidate]}` |
| `probe_channels` | `{"channels":["c_…"]}` (1–5) | `{"results":[ProbeResult],"account":Account\|null,"note":"…"\|null}` |
| `list_profiles` | `{}` | `{"profiles":[Profile]}` |
| `switch_profile` | `{"profile":"<p_ id or name>"}` | `{"profile":Profile,"changed":true,"state":AppState}` |
| `set_favorite` | `{"channel":"<remote id or name>","favorite":true}` | `{"channel":Channel,"changed":true,"favoritesCount":n}` |
| `refresh_library` | `{}` | `Refresh` |
| `set_activity` | `{"active":true,"seconds":60,"sequence":7}` | `{"active":true,"expiresInSeconds":60}` |
| `show_message` | `{"text":"DR2: Deadline, live now.","sequence":3}` | `{"shown":true,"visibleSeconds":9}` |
| `set_live_viewers` | `{"active":true}` | `{"active":true,"sharing":true,"reason":null}` |

`Profile` (never server, playlist address, username or password):

```json
{"id":"p_4c0a…","name":"Living Room","method":"xtream|m3u","isActive":true}
```

`id` is `p_` + 24 hex characters (a truncated HMAC of the profile's id, like
channel ids). A profile without a name is called `Xtream-konto` or
`M3U-playliste` (the app's Danish defaults), never the provider's host name.

`Refresh`:

```json
{"refreshed":true,"message":"…","error":"…"|null,"channelCount":1234,"groupCount":40,
 "libraryUpdatedAt":"…"|null,"guideAvailable":true,"guideUpdatedAt":"…"|null,"guideError":"…"|null}
```

`Diagnosis`:

```json
{"channel":Channel|null,"isCurrent":true,"state":"failed","verdict":"too_many_connections",
 "summary":"…","suggestion":"…","engine":"apple|compatibility|null","fallbackReason":"…"|null,
 "httpStatus":509|null,"technicalCode":"HTTP 509"|null,"host":"cdn.example","transport":"HTTP",
 "metrics":{"secondsSinceStart":42.1,"timeToFirstFrameSeconds":1.1,"serverResponseSeconds":0.4,"stalls":0,
            "retries":2,"restarts":null,"droppedFrames":0,"framesPerSecond":25,"videoBitrateMbps":4.5,
            "networkMbps":12.3,"bufferSeconds":18.2,"resolution":"1920×1080","codec":"avc1"}|null,
 "recentEvents":[{"at":"…","secondsSinceStart":12.5,"kind":"info|success|warning|failure","title":"…","detail":"…"|null}],
 "account":Account|null,
 "findings":[{"code":"video_behind_audio","severity":"info|warning|problem","message":"…","value":4.2|null,"unit":"s"|null}],
 "stream":{
   "video":{"codec":"H.264","width":1280,"height":720,"resolution":"1280×720","nominalFrameRate":50,"currentFrameRate":50}|null,
   "audio":{"codec":"AAC","channels":2,"sampleRate":48000}|null,
   "playlist":{"isMaster":false,"variantCount":null,"selectedVariantBandwidth":null,"announcedCodecs":[],"version":3,
               "targetDurationSeconds":6,"mediaSequence":4711,"segmentCount":6,"shortestSegmentSeconds":6,
               "averageSegmentSeconds":6,"longestSegmentSeconds":6,"windowSeconds":36,"discontinuities":0,
               "programDateTime":false,"independentSegments":false,"endList":false,"encrypted":false,"container":"mpegts"}|null,
   "segment":{"container":"mpegts","bytes":1880000,"truncated":false,"packets":10000,"syncLosses":0,"complete":true,
              "durationSeconds":5.96,"streams":[{"pid":256,"streamType":"0x1B","codec":"H.264","kind":"video|audio|data",
              "pesCount":150,"firstPTSSeconds":10.0,"lastPTSSeconds":15.96,"continuityErrors":0,"ptsDiscontinuities":0}],
              "startsWithKeyframe":true|null,"firstKeyframeOffsetSeconds":0,"keyframeIntervalSeconds":2,"keyframes":3,
              "audioVideoOffsetSeconds":-0.02,"continuityErrors":0,"ptsDiscontinuities":0}|null,
   "inspection":{"status":"analyzed|partial|skipped|failed","reason":"…"|null,"checkedAt":"…"|null,"elapsedMs":420|null,
                 "requests":3,"cached":false}}|null,
 "playback":{"engine":"apple|compatibility",
   "sync":{"observedSeconds":60,"presentedFramesPerSecond":50,"nominalFrameRate":50,"displayRefreshHz":60,"isAdvancing":true,
           "secondsSinceLastNewFrame":0.02,"currentFreezeSeconds":null,"freezes":0,"longestFreezeSeconds":null,"skippedFrames":0,
           "recentFreezes":0,"recentSkippedFrames":0,"measurementGaps":0,"frameIntervalJitterMs":7,"videoLagMs":12,"medianVideoLagMs":10,"maximumVideoLagMs":30,"videoLagSamples":500}|null,
   "audioBeforeVideoSeconds":0.4|null,"audioOutput":{"ports":["HDMI"],"latencyMs":40}|null,"activePlayers":1|null,
   "bufferSeconds":28.1|null,"targetBufferSeconds":30|null,"liveDelaySeconds":18|null,"reconnects":0,
   "accessLog":{"events":1,"playbackType":"LIVE","serverAddressChanges":0,"switchBitrateMbps":null,"indicatedBitrateMbps":4.5,
                "observedBitrateMbps":12,"mediaRequests":30,"downloadOverdue":0,"segmentsDownloadedSeconds":180,
                "durationWatchedSeconds":175,"stalls":0,"droppedFrames":0,"startupSeconds":1.2}|null,
   "errorLog":[{"at":"…"|null,"httpStatus":404|null,"domain":"…","code":-12938|null,"comment":"…"|null}]}|null,
 "timeline":[{"secondsSinceStart":5,"phase":"playing","engine":"apple","bufferSeconds":12|null,"targetBufferSeconds":20|null,
              "networkMbps":8.1|null,"mediaMbps":4.5|null,"framesPerSecond":50|null,"videoLagMs":12|null,"freezes":0,
              "stalls":0,"reconnects":0,"droppedFrames":0|null,"liveDelaySeconds":12|null}],
 "report":"IPPYTV-diagnose · …"}
```

`verdict` is one of `ok`, `starting`, `not_playing`, `no_response`, `timeout`,
`rejected`, `not_found`, `rate_limited`, `too_many_connections`,
`server_error`, `offline`, `connection_lost`, `placeholder`, `no_video`
(black), `frozen` (the picture has stood still for at least 2 s while the player
and audio keep running), `out_of_sync` (the picture lags the player's audio clock
by a median of at least 0.3 s, or audio and video are at least 1 s apart in the
segment's own timestamps), `multiple_players` (more than one player is running),
`stuttering` (stalls, reconnects, freezes or at least 3 skipped frames within the
last minute, or a presented frame rate below 90 % of the stream's; older freezes
appear as `info` in `findings`. `freezes` and `skippedFrames` are session totals,
`recentFreezes` and `recentSkippedFrames` cover the last minute, and
`measurementGaps` counts gaps in measurement caused by a busy main thread, after
which the next frame counts as neither a freeze nor skipped frames), `unsupported_format`,
`compatibility_fallback`, `unknown`. `host` and `transport` are the only parts of
the stream address that may be sent.

`findings` also describe what the provider did, with numbers in `value`:
`provider_invalid_playlist` (the provider answered without a valid playlist; the
message names the HTTP status, content type and size, e.g. an HTML page),
`provider_segment_errors` and `provider_playlist_errors` (HTTP errors or dropped
connections in AVPlayer's error log for video segments and playlist reloads
respectively), `provider_delivery_gaps` (periods without new data while the buffer
fell; `value` is the longest in seconds), `provider_slow_delivery` (segment
downloads that did not finish in time), `provider_gaps_bridged` (`info`: gaps from
the provider that the app skipped without reconnecting), `provider_playlist_stalled`
(the provider's live playlist stopped getting new segments, or the segments stopped
arriving while the connection was otherwise alive; the message names the count, how
long it stood still, how much buffer was left, how long the switch took, and the
route – the stream server or the provider's portal; `value` is the longest stall in
seconds. It is `info` and attributed to the app when the app reconnected by itself
before the buffer ran dry and the viewer noticed nothing; `warning` and attributed
to the provider when the buffer ran dry or the new connection did not start) and
`live_buffer` (`info`: how many seconds behind live the player starts, and the
target buffer) and `playback_settings` (`info`: the settings the channel runs with
– standard or learned from earlier sessions on this device, how soon a stalled
playlist is reconnected, the target buffer, a learned engine, and on Apple TV the
display frame rate that was requested or that "Match Content" is off). `report` has the section "Udbyder eller app" (provider or app),
which weighs the provider's measured errors against the app's own
(`multiple_players`, measurement gaps from the main thread, display refresh rate,
audio output).

All keys are always present; a missing measurement is `null`. `findings`,
`stream`, `playback`, `timeline` and `report` never contain a URL, path, query,
username, password or token. `report` is a finished plain-text report (currently
Danish: verdict, findings with numbers, player, stream, timeline and events) that
the assistant can paste straight into a bug report. `timeline` has one point every
5 seconds, at most 72 (6 minutes), and continues across retries in the same
channel session; it resets on channel change and stop. `recentEvents` holds at
most 20 events, newest last. For a channel that is not playing, `findings` and
`timeline` are empty, and `stream`, `playback` and `metrics` are `null`.

`ProbeResult`:

```json
{"channel":Channel,"status":"live","message":"…","httpStatus":200|null,
 "mediaSequence":4711|null,"targetDuration":12|null,"segmentCount":6|null,"responseMs":230|null}
```

`status` is `live`, `responding` (answers, but live can only be confirmed by
playing), `placeholder` (`EXT-X-ENDLIST`), `http_error`, `timeout`,
`unreachable`, `not_hls`, `not_checkable` (MPEG-TS), `connection_limit`
(the account's connection is in use, or the provider answered HTTP 509),
`not_checked` (not tested, because a channel is playing and the account's
connection limit is unknown) or `error`.

Rules in the app:

- `limit` caps: `list_channels` at most 100 (default 50), `search_channels`
  at most 50 (default 20). An `offset` below 0 is treated as 0.
- `section` matches `all`, `favorites` and `recent` first, then a group name
  (case-insensitive).
- `channel` is looked up as a remote id, then as an exact name (favorites are
  preferred when several names are equal), then as natural language and finally
  through the app's own search. Natural language understands typos, spaces
  ("DR 1" = "DR1"), number words after the first word ("dr two", also Danish
  number words), quality (SD/HD/FHD/4K), country ("danish", "swedish", "danske",
  "DK |", "[NO]") and Now/Next in the programme guide ("TV Avisen"). If the best
  candidates are versions of the same channel, the favorite wins, then the most
  recently watched, then the viewer's country and finally the highest quality. If
  they are different channels with nearly the same score, the answer is `ambiguous`.
- `probe_channels` makes one manifest GET per channel, one after another, through
  `PlaybackStreamResolver` and never creates a player. The playing channel is not
  checked again. If the account allows only one connection (or all are in use)
  while something is playing, nothing is tested, and `note` explains why. The same
  applies when the limit is unknown (always for M3U profiles, which are often an
  Xtream list with one connection): the candidates then get `not_checked`. After
  an HTTP 509 the rest are not tested.
- `diagnose_channel` without a channel examines the playing channel. Account
  status is fetched from `player_api` at most every 30 seconds. For the playing
  channel the app reads the player's tracks, access and error logs, audio output
  and number of active players, and analyses the stream with at most one playlist
  GET (plus one variant GET for a master playlist) and one bounded segment GET (at
  most 6 MB and 8 s), one after another. This only targets the address installed
  in the Apple player (the final one after redirects), never the channel's portal
  address, and the result is reused for 120 s within the same attempt. The
  analysis is skipped, with a human-readable reason in `stream.inspection.reason`,
  for direct MPEG-TS (an extra GET could take the account's connection), the
  compatibility player, placeholder images, fMP4 and encrypted segments. A channel
  that is not playing is never analysed. The bridge gives `diagnose_channel` up to
  60 seconds.
- `play_channel` shows the channel full screen the same way as a click in the
  channel list and never creates an extra player. If the channel is already
  playing, the only effect is that it is shown full screen. If the app is on the
  profile picker, it opens the profile marked as last used (or the only profile)
  the same way as the profile picker before looking up the channel. If there is no
  last-used profile and there are several profiles, the answer is `no_library`
  with the profile names, and no profile is opened. A pending `ippytv://play` link
  for the same start is cancelled, so the channel is shown only once.
- `playback`: `pause` on a paused channel and `play` on a playing channel change
  nothing. `play` on a failed channel starts a new attempt. `stop` closes the
  player. `back` leaves full screen (the channel continues as a preview) or closes
  an open TV schedule window (`football`).
- `screenshot` is refused with `sensitive_screen` while profile or account
  editing is open. `maxWidth` is capped at 1920 (default 1280).
  `videoIncluded` is `false` with a human-readable `videoReason` when the video
  frame could not be captured (e.g. paused in the compatibility player). The image
  is drawn from the app's own window and therefore shows video even when the TV
  shows the screen saver or something else; `foreground` (as in `AppState`) says
  whether the image is also what the TV is showing.
- `status` answers immediately with the current `AppState` without waiting for
  the library. The bridge uses it as a short liveness check (at most 5 seconds)
  before trusting a connection: if the app does not answer, the connection is
  dropped as dead.
- `switch_profile` looks the profile up as a `p_` id, then as an exact name and
  finally as the only profile whose name contains the text (several give
  `ambiguous`). It opens the profile the same way as the profile picker and shows
  the channel list; if the profile changes, playback is stopped first. Refused
  with `sensitive_screen` while profile editing is open. `changed` is `false` when
  the profile was already active.
- `set_favorite` is idempotent: if the channel already has the requested state,
  nothing changes and `changed` is `false`.
- `refresh_library` refreshes the channel list and programme guide the same way as
  the refresh button and answers when both are done. If it fails, `refreshed` is
  `false` with a human-readable `error`, and the last working channel list stays
  in use. If a refresh is already running, the answer is `busy`. The bridge waits
  up to 3 minutes for `refresh_library` and `switch_profile`, and for
  `play_channel` when the app is on `profiles` or `launching` (or the bridge has
  not yet received the app's state), because the app then opens a profile itself.
- While the app is starting, catalogue methods and `play_channel` wait up to 20
  seconds for the profile's channels to load before answering `no_library`.

## Assistant at work

`set_activity` tells the app that an assistant is controlling IPPYTV right now
(the MCP tools `ippytv_working_start` and `ippytv_working_done`). While
`active` is `true`, the app on tvOS shows a living, Siri-like glow around the
whole screen (without text) above everything else, including full-screen
playback. It is drawn by a Metal shader in four narrow edge strips, follows the
screen's square corners, and moves in soft waves along the edge. When turned on,
two light fronts run from the bottom centre up to the top; when turned off, the
light drains into the four corners. With Reduce Motion it stands still and only
fades in and out. It never takes focus or input.

- Params: `active` (required; if it is missing, the answer is `bad_request`),
  `seconds` (remaining seconds as a relative duration, so clock differences
  between the bridge and the Apple TV do not matter) and `sequence`.
- Result: `{"active":bool,"expiresInSeconds":n|null}`. `expiresInSeconds` is the
  number of seconds until the app hides the indicator by itself, `null` when it is
  hidden.
- `sequence` increases with every `set_activity` from the bridge. The app handles
  requests independently and ignores a message whose `sequence` is not higher than
  the last one applied on the connection (it answers with its current state). The
  app forgets the number on every new connection.
- The app clamps `seconds` to 5–600 and uses 60 if the field is missing. It has
  its own deadline: the indicator disappears when the seconds have passed, even if
  the bridge never sends `active: false`. It is shown for at least 1.5 seconds, so
  short tasks do not flicker.
- The app clears the indicator when the connection to the bridge closes or is
  rejected, when remote control is turned off, when the app goes to the
  background, and when a new connection is approved.
- The bridge owns the state: by default 60 seconds without tool calls
  (`timeout_seconds` 15–600), and never more than 10 minutes from
  `ippytv_working_start`. Other tool calls extend it while it is active (long calls
  by their own worst case), but never revive an expired state. The bridge only
  sends an extension when the expiry has moved at least 5 seconds forward, and
  `active: false` when the state ends or expires.
- If the app connects while the state is still active, the bridge sends
  `set_activity` with the remaining seconds.
- Older apps answer `unsupported`. The bridge then does not ask again on that
  connection, and the tool says the app needs an update, without failing.

## Assistant message

`show_message` writes one short sentence from the assistant on the TV (the MCP
tool `ippytv_show_message`), for example what was put on and why. The app on
tvOS shows it in a small dark card at the top of the screen (centred, or left
of the player's signal panel when that is on), above
everything else, including full-screen playback, lit by the same light as the
glow. A soft front of light writes the text character by character in reading
order, like a streamed AI answer; the whole text is laid out from the first
frame, so lines never jump. The message stays a while and then
disappears by itself. It never takes focus or input.

- Params: `text` (required; missing, not a string, or empty after trimming
  gives `bad_request`) and `sequence`. The bridge sends the whole text in one
  request; the streamed reveal is the app's own animation.
- Result: `{"shown":bool,"visibleSeconds":n}`. `visibleSeconds` is the number
  of seconds until the message has gone again (writing plus reading time),
  `0` when it was not shown.
- `sequence` increases with every `show_message` from the bridge. The app
  ignores a message whose `sequence` is not higher than the last one shown on
  the connection and answers `shown: false`. It forgets the number on every new
  connection.
- A new message replaces the one on screen; there is no queue or history.
- The app collapses whitespace and line breaks to single spaces, removes
  control characters and cuts the text at 160 characters on a word boundary
  with "…". The bridge accepts at most 140 characters, removes control and
  invisible formatting characters (keeping the zero-width joiner inside emoji),
  and replaces addresses, with any scheme or starting with `www.`, with
  `[hidden address]` before sending. The app never logs the text.
- Writing takes at most 2.5 seconds. The message then stays for
  3 seconds + 1 second per 15 characters, at least 5 and at most 12 seconds.
- The app clears the message when the connection to the bridge closes or is
  rejected, when remote control is turned off, when the app goes to the
  background, and when a new connection is approved.
- A message is an event, not a state: the bridge does not queue it while the
  app is not connected and never re-sends it after a reconnect.
- Older apps answer `unsupported`. The bridge then does not ask again on that
  connection, and the tool says the app needs an update, without failing.

## Live in browser

The "Vis live i browser" ("Show live in browser") setting lets you watch and hear
what the Apple TV is playing in another client: a browser (e.g. Safari on an
iPhone), VLC, a Home Assistant Generic Camera, or a dashboard. This section is the
contract for those clients. The feature exists only on tvOS, is off by default and
is turned on in the app's remote control card. It requires a paired, connected app.

The provider account often allows only one connection. So neither the bridge,
the browser nor the app opens the channel a second time. With the setting on,
AVPlayer plays the channel through a small proxy on `127.0.0.1` inside the app.
The proxy forwards each of AVPlayer's requests 1:1 to the provider and keeps a copy
of each completed segment (at most 3 segments and 40 MB). While a viewer is
watching, the app posts the copies to the bridge, one at a time. The bridge builds
a sliding live HLS stream from them. Picture and sound are the same bytes the TV
itself plays, and the delay is about one segment (measured at 12 seconds with one
provider).

The setting applies from the next channel; the running channel is not switched
over mid-playback. If an item fails through the proxy, or the proxy is not ready
within 500 ms, the rest of the channel session plays directly. No URL, path,
query or login leaves the app; segments are identified only by a random id per
channel session and the provider's sequence number.

### `AppState.liveShare`

```json
{"enabled":true,"available":true,"reason":null}
```

- `enabled`: the setting is on on the TV.
- `available`: the playing channel can be shared right now.
- `reason`: why not, or `null` when `available` is `true`. The field is always
  sent, also as `null`.

| `reason` | Meaning |
| --- | --- |
| `disabled` | The setting is off. |
| `not_playing` | No channel is playing, or a new channel is starting. |
| `direct` | The channel plays directly from the provider: it started before the setting was turned on, is a placeholder image, the proxy was not ready, or it fell back after an error. Switch channel. |
| `not_hls` | Direct MPEG-TS; only HLS segments can be shared. |
| `compatibility_engine` | The channel plays in the compatibility engine (AetherEngine). |
| `unsupported_format` | fMP4 (`EXT-X-MAP`), encrypted segments, byte ranges or a separate audio track (`EXT-X-MEDIA TYPE=AUDIO` with URI). |

The bridge adds `not_connected` (the app is not connected) and
`app_outdated` (the app does not send `liveShare` or answers `unsupported` to
`set_live_viewers`) in `status.json` itself.

### `set_live_viewers`

Bridge → app. `{"active":true}` when a viewer has fetched the playlist or a
segment; `{"active":false}` when no viewer has asked for 30 seconds.
The bridge sends `true` again on every new approved connection if there are still
viewers.

- Params: `active` (required; if it is missing, the answer is `bad_request`). The
  method does not require a loaded library.
- Result: `{"active":bool,"sharing":bool,"reason":LiveShareReason|null}`.
  `sharing` is `true` when the app is sending segments now; `reason` is the same
  as in `liveShare`.
- When viewers arrive, the app first sends the segments already in its ring
  (oldest first), so playback starts quickly. Without viewers nothing is uploaded.
- Older apps answer `unsupported`. The bridge then does not ask again on that
  connection and reports `app_outdated`.
- Timeout: 3 seconds.

### Ingest: `POST /app/live/segments`

App → bridge, on the app port (8787) and the same host as the WebSocket (`ws` →
`http`, `wss` → `https`). One segment per request, without blocking the
WebSocket's control messages and ping.

```
POST /app/live/segments
Authorization: Bearer <device token>
Content-Type: video/mp2t
X-IPPYTV-Share: 6f1c2a9e-…            # channel session, [A-Za-z0-9-]{1,64}
X-IPPYTV-Sequence: 418273             # provider's EXT-X-MEDIA-SEQUENCE + index
X-IPPYTV-Duration: 12.000             # seconds, (0, 60]
X-IPPYTV-Discontinuity: 0|1           # gap or lost segment before this one

<the segment's bytes, unchanged>
```

| Response | Meaning |
| --- | --- |
| `204` | Received. `X-IPPYTV-Ingest: accepted` or `duplicate`. |
| `400` | Missing or invalid `X-IPPYTV-*` headers, or empty body. |
| `401` | Unknown device token. The app stops uploading until the next approved connection. |
| `405` | Anything other than POST. |
| `409` | The device is paired but is not the connected one, or nobody is watching. |
| `413` | Over 32 MB. |

The token is the same device token the app authenticates the WebSocket with; the
bridge compares only the SHA-256. Only the currently connected device can send.

Rules in the bridge:

- A new `X-IPPYTV-Share` (channel change) clears the window, and the first new
  segment gets `#EXT-X-DISCONTINUITY`.
- A sequence that is not higher than the last one is a duplicate and is ignored,
  unless `X-IPPYTV-Discontinuity` is `1` (the app renumbers after a
  reconnect). A gap in the sequence produces a discontinuity.
- The window is cleared when the app disconnects, when the channel in `AppState`
  changes or stops, when nobody has watched for 30 seconds, and when no segment
  has arrived for 60 seconds.
- The bridge keeps at most 8 segments and 160 MB and drops the oldest.

### Viewer API (stable contract for dashboards and other clients)

Its own port, default `8789` (`IPPYTV_BRIDGE_LIVE_PORT`). All paths begin with
`/live/<token>/`, where `<token>` is 256 bits in base64url, printed by
`ippytv-bridge live-url`. A wrong or missing token gives `404`, just like an
unknown path. All responses have CORS
(`Access-Control-Allow-Origin: *`, `Range` allowed, `Content-Length`,
`Content-Range`, `Accept-Ranges` and `Retry-After` exposed), and `OPTIONS`
answers `204`. Only `GET`, `HEAD` and `OPTIONS`.

**`GET /live/<token>/index.m3u8`**

```
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:12
#EXT-X-MEDIA-SEQUENCE:57
#EXT-X-DISCONTINUITY-SEQUENCE:3
#EXTINF:12.000,
seg/57.ts
#EXT-X-DISCONTINUITY
#EXTINF:12.000,
seg/58.ts
…
```

- `200`, `Content-Type: application/vnd.apple.mpegurl`, `Cache-Control:
  no-cache, no-store`. A live playlist without `#EXT-X-ENDLIST` with the latest
  segments, at most 6 (MPEG-TS, relative paths).
- The bridge numbers the segments itself, from 0 at startup. `EXT-X-MEDIA-SEQUENCE`
  never goes backwards, not even on a channel change, and
  `EXT-X-DISCONTINUITY-SEQUENCE` counts the discontinuities that have slid out of
  the window.
- Every playlist GET counts as a viewer. If the window is empty but a shareable
  channel is playing, the response waits up to 12 seconds for the first segment
  (the app starts sending when it hears about the viewer).
- `503` with `Retry-After: 2` (still waiting for video) or `Retry-After: 5`
  (nothing to show: no channel, not connected or not shareable), and a short
  plain-text explanation. Read `status.json` for the reason.

**`GET /live/<token>/seg/<n>.ts`**

- `200`/`206`, `Content-Type: video/mp2t`, `Accept-Ranges: bytes`,
  `Cache-Control: public, max-age=120, immutable`. Byte-identical to what the app
  sent. `Range: bytes=a-b`, `a-` and `-n` are supported; an invalid range gives
  `416`.
- `404` when the segment has slid out of the window.
- Counts as a viewer.

**`GET /live/<token>/status.json`**

```json
{
  "connected": true,
  "playing": true,
  "state": "playing",
  "channel": {"id":"c_9b1e…","name":"DR1","number":1,"group":"Denmark"},
  "now": Program|null,
  "next": Program|null,
  "video": {"available": true, "reason": null, "viewers": true, "ready": true},
  "updatedAt": "2026-12-05T18:42:10Z"
}
```

- `Cache-Control: no-store`. Does not count as a viewer, so a dashboard can poll
  it continuously (e.g. every 5 seconds) without starting uploads.
- `playing` is `true` for `connecting`, `buffering`, `playing`, `paused` and
  `retrying` with a channel; `state` is the app's playback state or `null`.
- `video.available` is `true` when video can be shown; otherwise `video.reason`
  explains why (`LiveShareReason`, `not_connected` or `app_outdated`).
  `video.viewers` is `true` when a viewer has fetched the playlist or a segment
  within 30 seconds, and `video.ready` when there are segments in the window.
- Never contains a stream URL, a token or login.

Suggested client behaviour: show the channel name and Now from `status.json`,
start HLS playback of `index.m3u8` when `video.available` is `true`, and show the
channel name as a fallback when it is `false`. On `503`, retry after `Retry-After`.

## Deep links

The bridge can open the app via pyatv (`atvremote launch_app=<url>`):

- `ippytv://open` opens the app.
- `ippytv://play?channel=<remote-id>` starts the channel full screen.
- `ippytv://play?name=<URL-encoded name>` starts the best name match (nothing if
  the name is ambiguous; the bridge then sends `play_channel` and gets `ambiguous`).

If the Apple TV rejects the link, the bridge opens the app with `atvremote
launch_app=dk.ippytv` and sends the channel over the connection once the app has
connected.

Links work on cold start and when the app comes to the foreground. They only start
channels from the profile that is already active in the app.
