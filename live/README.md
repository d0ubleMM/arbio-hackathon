# Live inspection engine (`/live`)

Voice-first live session with camera: the assistant asks what is wrong, asks for the camera when seeing helps,
guides the guest ("closer", "show the type plate"), marks things on a frozen frame, coaches a self-help step
while watching, records stills and clips for the craftsman (only with consent, red indicator while recording)
and hands a `LiveInspectionResult` back to the case engine. It never creates tickets and never promises times,
money or visits.

Self-contained sub-project: own `package.json`, own `node_modules` (`ws`, `zod`, `@mediapipe/tasks-vision`; dev: `typescript`, types).
Runs on Node 24+ with native TypeScript type stripping, no build step.

## Start

```bash
cd live
npm install            # only here, never in the repo root
npm run dev            # http://localhost:8796
npm test               # 30 tests: tool-call validation, session state machine, resume, 4 scenarios x 2 languages
npm run typecheck
node dev/smoke.ts      # plays the dripping-tap scenario over a real WebSocket against the running server
```

Dev page parameters: `?scenario=s01|s03|s05|tap` (default `tap`), `?lang=de|en`, `?speak=browser`
(reads the assistant's captions with the browser's speech synthesis while the voice is mocked).

| Scenario | Arbio situation | What the session does |
|---|---|---|
| `s01` | S01 gas boiler shows F.28 | display + code, pressure gauge (1-2 bar, no refilling), asks if reset was done today; if not, coaches **one** reset and watches with a clip; type plate |
| `s05` | S05 flat not clean on arrival | walks kitchen, bedroom, towels, washing machine "defekt", one still per finding |
| `s03` | S03 mould | ceiling overview, close-up, behind the washing machine, musty smell question |
| `tap` | (team scenario) | dripping tap, coached "close it fully", 5 s watch clip, result "still drips" |

### On a phone (camera needs HTTPS)

```bash
LIVE_ALLOWED_ORIGINS='https://*.trycloudflare.com' npm run dev
npm run tunnel         # cloudflared quick tunnel, prints https://<random>.trycloudflare.com
```

Open the printed URL on the phone. On iPhone the page defaults to push-to-talk (hold the green button):
echo cancellation is not guaranteed for assistant audio played from a WebSocket, and iOS 27.0/27.0.1 crackles
with an echo-cancelled microphone open. Hands-free can be switched on in the consent screen.

## Real services

Keys are read from the repository-wide `../.env` (names in `.env.example`), only on the server.

| Part | Mock (no key) | Real |
|---|---|---|
| Brain | scripted scenarios (`src/brain/mock.ts`) | Gemini `generateContent`, latest frame inline, forced function calling (`mode: ANY`), enums filled from the brief, `store: false`. Default model `gemini-4-hydrogen` (thinking LOW); `GEMINI_MODEL_LIVE_BRAIN=gemini-3.5-flash-lite` is the faster option |
| Highlight box | fixed boxes | second call on the exact frame the brain saw (`GEMINI_MODEL_BOXES`, default `gemini-4-hydrogen`), `box_2d` 0-1000 converted to 0..1, delivered late; the page shows that frozen frame with the box |
| Voice in | energy VAD + scripted lines; typing and choice buttons always work | Gradium STT WebSocket, `pcm_16000`, `delay_in_frames: 10`, end of turn from the `step` VAD (1 s horizon > 0.7) or push-to-talk release, then `flush` |
| Voice out | silent PCM paced like speech | Gradium TTS WebSocket, `pcm_24000`, voice Jule (de) / Marlowe (en) or `GRADIUM_VOICE_ID`; barge-in closes the socket |

`LIVE_BRAIN` / `LIVE_VOICE`: `auto` (real if the key exists), `gemini|gradium`, or `mock`.
The real adapters are written against the docs read on 2026-11-28 but have **not run against the live
services yet** (no keys on this machine). Latency is logged per call (`gemini decided ms=…`, `gradium tts first audio ms=…`).

Gemini Live API as the brain was evaluated and not built: it answers with audio only (no text modality
documented), so Gradium would not be the voice; audio plus video sessions end after 2 minutes without context
compression; and a third-party benchmark put the cascade ahead. The `Brain` interface leaves room for it.

## Mounting into the main server

```ts
import { createLiveInspection, attachLiveWebSocket, configFromEnv } from '../live/src/index.ts'

const live = createLiveInspection({ sink, config: configFromEnv(), logger })   // sink: LiveSessionSink
attachLiveWebSocket(httpServer, live, { path: '/live/ws', allowedOrigins: [process.env.PUBLIC_BASE_URL!] })
const { sessionToken } = await live.create(brief)   // put the token into the guest's link
```

The guest page (`client/`) connects to `/live/ws` on its own origin and reads `?token=`.
It is plain ES modules with no build step: `store.js` (state), `view.js` (rendering only), `connection.js`,
`media.js`, `mic-worklet.js`, `gesture.js`, `hand.js`, `app.js` (wiring), `i18n.js` (German and English).

### Natural hand pointing & air-circling

While the camera is on, guests can indicate objects directly in the video without any extra UI chrome:

- **In-video hand tracking (`client/hand.js`, `client/gesture.js`)**: lazily loads self-hosted MediaPipe
  `HandLandmarker` (`/client/vendor/mediapipe/*` and `/client/models/hand_landmarker.task`, cached on first
  request in `live/var/models/` or overridden via `LIVE_HAND_MODEL_PATH`). Hold an index finger steady to
  point, or trace a circle in the air (index finger or thumb-index pinch) to circle an area.
- **Direct tap / circle on the video**: tapping/clicking points; dragging/drawing circles an area (also works
  on frozen highlight frames and whenever client-side hand tracking is unavailable).
- **Raw video fallback (e.g. phone / WhatsApp / Vonage video)**: Gemini's system and observation prompts also
  watch raw camera frames for a guest physically pointing at or circling an object with their hand, and anchor
  `highlight` (`locateBox`) onto the object itself rather than the hand. Full-resolution evidence stills
  (`camera.still()`) remain completely clean.

## How it works

- `src/session.ts`: one session. Phases `connecting → listening/thinking/speaking/inspecting → ended`.
  Brain events: start, utterance, camera, choice, observe (a fresh frame while waiting for something visible),
  captured, time_low. Tools after a `say` run once the sentence was spoken ("hold still, I am taking a photo" → photo).
- `src/validate.ts`: every model output is checked against the contract's `LiveToolCall` union with zod
  (strict objects, unknown tools and fields dropped and logged), then against the brief: `report_fact` only for
  listed keys and fitting values, `instruct_step` only for listed ids, `report_step_result` only after
  `instruct_step`, evidence ids only with the matching kind. Client messages are schema-checked the same way.
- `src/service.ts`: `LiveInspectionService`. 256-bit token, stored hashed, 15 min to first attach.
  Re-attaching with the same token resumes the session (state, open question, instruction and highlight are replayed);
  a newer connection replaces an older one; 60 s grace after a drop, then the session ends.
- `src/ws.ts`: origin allow-list (exact or `https://*.domain`), first message must be `hello` with the token
  within 10 s, max message size, keepalive pings.

## Media room (optional, Vonage Video)

Pass a `LiveMediaRoom` to `createLiveInspection({ ..., room })` (the adapter from `src/adapters/vonage-video`).
Without one nothing changes. With one:

- After `hello` the server creates the room (progress `room_ready` with the room id, so the case engine can mint
  staff tokens), sends the guest's credentials as `{ type: 'room', ... }` (a fresh guest token on resume, never a
  staff token) and bridges the audio with `connectAudio({ sampleRate: 16000, include: 'guest' })`.
- The opening waits until the bridge is up. Guest audio comes from `LiveRoomAudio.onAudio`; device audio on the
  socket is ignored meanwhile. The assistant speaks through `write` (Gradium is asked for `pcm_16000`, other
  voices are resampled), the next tool waits for `whenPlayed`, barge-in calls `clear`.
- `onParticipants`: while `staff > 0` the assistant only listens (speech stopped, brain paused, guest words kept
  in the transcript, no time-out end). The device gets `{ type: 'colleague', present }`, the sink
  `colleague_changed`. When the colleague leaves, the assistant says one sentence and carries on.
- Recording of the room starts when the camera goes on, only with consent, and stays on with the indicator until
  the end; `result.roomRecording` carries the id for `fetchRecording`.
- Fallback: if creating the room fails, or the bridge is not up within `roomConnectTimeoutMs` (45 s), the device
  gets `error: room_unavailable` and the call continues over the socket exactly as without a room. A dropped
  bridge is connected again.
- Device: `client/room.js` is the join interface (`join(creds, { micTrack, micEnabled, videoTrack, onError })` →
  `setVideo`, `setMicEnabled`, `renew`, `leave`). It holds a stub until the Vonage helper is registered with
  `setRoomJoiner(...)`. Frames, stills and clips for the assistant still go over the socket.
- Try it without Vonage: `LIVE_ROOM=fake npm run dev`, then `curl -X POST 'localhost:8796/dev/room/staff?present=1'`
  (and `present=0`). `dev/fake-room.ts` is the fake used by the tests.

## Security and privacy

- No key reaches the browser; the server talks to Gemini and Gradium. Keys are never logged.
- No personal data to a model: briefs that look personal (e-mail, phone numbers) are refused; guest words are
  redacted (e-mail, phone numbers, codes after "Code/PIN/Tür…") before they enter history. Names cannot be detected.
- Guest words and pictures are presented to the model as untrusted data; they cannot change tools or instructions.
- Frames and audio stay in memory and are never logged; media leaves only through `LiveSessionSink.storeMedia`.
- Recording only after explicit consent in the first screen; `state.recording` drives the red indicator the whole time.
- Limits per session: messages/s, frames/s, audio bytes/s (flooding closes the socket), size per message type,
  hard session time from `brief.limits.maxSeconds`, max stills and clip length from the brief.
- Interrupted takes (track muted, page hidden) are discarded on the device; no black frames are sent.

## Open points

- The still, clip, turn_end, capture and audio_flush messages are part of the shared contract since 2026-11-28.
- Clips from `MediaRecorder` (MP4 fragmented without duration, or WebM) should be remuxed/transcoded with
  ffmpeg by the case engine before they are forwarded to a craftsman (WhatsApp: H.264/AAC MP4 ≤ 16 MB).
- Run the real adapters once keys exist, measure latency, tune the STT turn threshold for German.
