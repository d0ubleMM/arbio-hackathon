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


## Recovery and local case lookup

Room archives require `LIVE_RECORD_ROOM=1`, guest recording consent and the camera on. Keep a persistent, dedicated directory owned by the service account with mode 0700. Set `LIVE_ARCHIVE_STATE_DIR` to its absolute path in the service and operator environments. The main service defaults to `DATA_DIR/live-archives` (`./var/live-archives` by default). The standalone live server defaults to `live/var/live-archives` when `DATA_DIR` is unset. Use separate directories for independent deployments. One process owns each project journal at a time. The journal contains case and provider references, stop status and timestamps. Its files use mode 0600.

From a trusted terminal as the service account, select the same deployment directory and `VONAGE_APPLICATION_ID`. Run `npm run room:archives -- CASE_ID` from the repository root. This opens the local journal read-only for that case. The team can use the returned archive ID in the project’s Vonage archive management tools for manual deletion. The provider archive follows the separate consent term **until our team deletes it**. The case-media retention period applies to the case photos and clips. The journal does not fetch or remove a completed recording.

A journaled intent precedes each provider start. Recovery checks that exact project, session and generated archive name after an ambiguous start. The configured real room checks pending stops at startup and retries with bounded backoff while running, including when `LIVE_RECORD_ROOM=0`. If Live or its transport is switched off, restore the same journal directory and project credentials (`VONAGE_APPLICATION_ID` and `VONAGE_PRIVATE_KEY_PATH`) and run `npm run room:recover-archives`. This command needs exclusive ownership of that deployment’s journal. It runs one recovery pass, reports the number of unconfirmed stops and exits nonzero while work remains. If the ordinary service already holds the journal, its worker owns the retries.

Provider authorization errors, unknown states and missing start acknowledgements stay pending. For a known archive ID, a provider 404 can settle as absent after a five-minute consistency window when a second successful query of that credentialed session also finds no matching archive. A missing acknowledgement without a match remains unresolved for staff to investigate by the journaled archive name. Preserve the private volume, project access and case-scoped output throughout that investigation.
