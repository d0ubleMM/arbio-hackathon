# Vonage Video room (`LiveMediaRoom`)

Media room for the live inspection: the guest joins a Vonage Video session from the browser, the assistant's
voice is bridged in and out through the Audio Connector, a colleague can join and take over, the call can be
recorded. Contract: `LiveMediaRoom` / `LiveRoomAudio` in `src/core/contracts/live.ts`.

```ts
import { createVonageVideoRoom, vonageVideoOptionsFromEnv } from './src/adapters/vonage-video/index.ts'
import { attachRoomAudioWebSocket, createLiveInspection } from './live/src/index.ts'

const room = createVonageVideoRoom({ ...vonageVideoOptionsFromEnv(process.env)!, logger })
const live = createLiveInspection({ sink, config, logger, room })
attachRoomAudioWebSocket(httpServer, room, { path: '/live/room-audio' })   // Vonage connects here
// staff token for the case engine: await room.token({ roomId, role: 'staff', ttlSeconds: 3600 })
// guest page: serve browser/vonage-joiner.js at /vendor/vonage-joiner.js (live/client/room.js loads it)
```

Settings: `VONAGE_APPLICATION_ID`, `VONAGE_PRIVATE_KEY_PATH`, and the public `wss://` URL of the audio endpoint
as `LIVE_ROOM_AUDIO_URL` or derived from `PUBLIC_BASE_URL` (+ `/live/room-audio`). Video needs a positive
account balance (trial: 75,000 participant minutes, 5,000 Audio Connector minutes).

## How it maps to Vonage

| Contract | Vonage |
|---|---|
| `create` | `createSession` with the defaults: routed media (needed for the Audio Connector and archives), manual archiving |
| `token` | client JWT (`scope session.connect`, role `publisher`, `connection_data {"role":"guest"}`, `initial_layout_class_list guest`, `iat`/`exp`/`jti`, at most 24 h) |
| `connectAudio` | waits for the guest's audio stream, then `POST /v2/project/{app}/connect` with `streams` = the guest's audio streams only, `audioRate` 16000, `bidirectional: true` |
| `onAudio` | binary 16-bit PCM frames, 20 ms (640 bytes at 16 kHz) |
| `write` / `whenPlayed` | queued, cut into 20 ms frames, sent in real time 60 ms ahead; `whenPlayed` resolves after the last frame was sent (playout follows within network latency) |
| `clear` | drops the queue and sends `{"action":"CLEAR"}` |
| `onParticipants` | stream listing (`GET .../session/{id}/stream`) every 1.5 s; the role comes from `layoutClassList`, which only the server sets. A colleague counts once they publish |
| `startRecording` / `stopRecording` / `fetchRecording` | archive (composed, audio and video); the download URL appears at status `available` and lives 10 minutes, so `fetchRecording` downloads it at once (max 500 MB) |
| `close` | disconnects the Audio Connector (`DELETE .../session/{id}/connection/{connectionId}`) |

Security of the audio endpoint: Vonage sends our custom headers with the WebSocket upgrade. They carry the room
id, an expiry, a nonce and an HMAC-SHA256 over all three (process-local secret); `verifyAudioUpgrade` checks
them in constant time before the upgrade, only one socket per bridge is accepted, binary frames must be even
and at most 4 frames long, text messages at most 4 KB, `maxPayload` 64 KB. A socket that drops is given 3 s
for Vonage's own retry before the session sees a close and reconnects.

The browser helper (`browser/vonage-joiner.js`) loads OpenTok.js 2.36.0 from its versioned `video.standard.vonage.com` URL with browser-enforced SHA-384 subresource integrity, publishes the page's own microphone track as an audio-only
stream named `audio` and the camera track as a separate stream named `camera` (no second getUserMedia),
subscribes to the assistant (audio) and to colleagues (audio and video) by the role in their connection data.

## Tested and not tested

- `live/test/vonage-room.test.ts` (13 tests) runs the adapter through the real `@vonage/server-sdk` against
  `live/test/fake-vonage.ts`, which checks the RS256 JWT of every REST call and plays the Audio Connector side
  over a real WebSocket: tokens, stream selection, signed upgrade, pacing, CLEAR, participants, republish,
  Vonage's reconnect, archives, close, and a whole live session over it.
- The browser helper was run on the guest page against a stand-in `OT` object (session, connect, subscribe
  by role, colleague picture).
- Not yet against real Vonage (no credentials yet): whether the Audio Connector sends exactly the listed
  streams and nothing of its own output, the header echo on the upgrade, the CSP the SDK needs, publishing
  existing tracks on iOS Safari, and autoplay of the assistant's audio on iOS.
