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
npm run dev            # http://localhost:8796 (redirects to /live/)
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
| Brain | scripted scenarios (`src/brain/mock.ts`) | Gemini `generateContent`, latest frame inline, forced function calling (`mode: ANY`), enums filled from the brief, `store: false`. Default conversation model `gemini-4-hydrogen`. Scene changes and pointing use `gemini-3.5-flash-lite`. Set `GEMINI_MODEL_LIVE_VISION` to select another camera model |
| Highlight box | fixed boxes | second call on the exact frame the brain saw (`GEMINI_MODEL_BOXES`, default `gemini-4-hydrogen`), `box_2d` 0-1000 converted to 0..1, delivered late; the page shows that frozen frame with the box |
| Voice in | energy VAD and scripted lines in mock mode | 16 kHz local PCM to whisper.cpp after a pause or push-to-talk release. Set `LOCAL_WHISPER_MODEL`, and optionally `LOCAL_WHISPER_BIN`. Typing and choices are available when the local model is missing |
| Voice out | silent PCM paced like speech | Gradium TTS WebSocket, `pcm_24000`, voice Jule (de) / Marlowe (en) or `GRADIUM_VOICE_ID`; barge-in closes the socket |

`LIVE_BRAIN` selects the visual provider and `LIVE_VOICE` selects the spoken playback provider. Their `auto` settings select Gemini and Gradium when the relevant key is installed.
The browser samples the camera every 350 ms while it is on. A changed view triggers a model turn, including after the guest has been silent. Stable views send a slower heartbeat. Turning off the camera, speaking, or handing over to a colleague cancels pending visual replies. Optional recording consent controls whether evidence can be saved.

Native Gemini Live accepts the locally transcribed, redacted guest turn and consented camera frames. The assistant's native audio plays when the local transcript matches its approved caption. If the model sends mismatched audio, the guest sees the approved caption. Configure the multilingual local Whisper model and CLI on the host.

## Mounting into the main server

```ts
import { attachLiveWebSocket, attachRoomAudioWebSocket, configFromEnv, createLiveAssets, createLiveInspection } from '../live/src/index.ts'

const config = configFromEnv(process.env)
const live = createLiveInspection({ sink, config, logger, room })   // room optional (Vonage)
attachLiveWebSocket(httpServer, live, { path: '/live/ws', allowedOrigins: [process.env.PUBLIC_BASE_URL!] })
if (room) attachRoomAudioWebSocket(httpServer, room, { path: '/live/room-audio' })
const assets = createLiveAssets({ geminiLive: !!config.realtime, vonageJoiner: !!room, logger })
// GET /live -> 302 /live/ (the page uses relative paths), GET /live/<rest> -> await assets.get(rest): { body, type } or null (404)
const { sessionToken } = await live.create(brief)   // the authenticated guest page hands this to /live/ via sessionStorage
```

- Everything the page loads sits under `/live/`: the page and its modules, MediaPipe hand tracking
  (`vendor/mediapipe/...`, from `@mediapipe/tasks-vision`), the hand model (`models/hand_landmarker.task`, fetched
  once from Google's model storage and cached in `live/var/models`, or `handModelFile` + `handModelUrl: null`), and
  the Vonage join helper (`vendor/vonage-joiner.js`, only with a room). `assets.get` refuses paths outside these
  folders and other file types.
- The socket is `/live/ws` (the page connects to it on its own origin).
- The guest page's CSP needs `script-src 'self' 'wasm-unsafe-eval'` and `connect-src 'self' blob:` for the hand
  tracking, `media-src 'self' blob:`, `img-src 'self' blob: data:`; with Vonage also
  `script-src https://video.standard.vonage.com`, `connect-src https: wss:`, `media-src mediastream:`,
  `worker-src 'self' blob:`, `style-src 'unsafe-inline'` (see `dev/server.ts`).
- Root TypeScript: `live/src` imports with `.ts` extensions (Node runs it without a build), so the root
  `tsconfig.json` needs `"allowImportingTsExtensions": true` (fine with `noEmit`).
- `/dev/*` routes exist only in `dev/server.ts`; without a `?token=` the page falls back to `/dev/session`, which
  the main server does not have (guests always come with a token).
- Plain ES modules, no build step: `store.js` (state), `compositor.js` (annotated return-video-stream `<canvas>` compositor + `captureStream(30)`), `view.js` (call-shell DOM binding), `connection.js`, `media.js`,
  `mic-worklet.js`, `hand.js` / `gesture.js` (pointing and circling), `room.js` (media room), `app.js` (wiring),
  `i18n.js` (German and English). During a call, `#return-stream` renders Arbio's warm-linen verification cards,
  Persona-style framing, 2.2× zoom loupe, and stabilized frozen-frame pins while `#pip` keeps the raw camera live
  (and publishes the composited stream into Vonage Video rooms when active).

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
- Real Vonage: `LIVE_ROOM=vonage npm run dev` with `VONAGE_APPLICATION_ID`, `VONAGE_PRIVATE_KEY_PATH` and a public
  `LIVE_ROOM_AUDIO_URL` (or `PUBLIC_BASE_URL`) in `../.env`; the audio endpoint is `attachRoomAudioWebSocket` on
  `/live/room-audio`, the page loads `/vendor/vonage-joiner.js`. Adapter: `src/adapters/vonage-video/` (own README).
- Team page: `/dev/staff` lists the running calls; "Beitreten" joins as staff (Vonage: camera and microphone,
  the guest's video big; test room: counted as a colleague without media) and the assistant goes listen-only
  until the colleague leaves. The page's API answers only requests straight from localhost; through a tunnel it
  needs `LIVE_DEV_PASSCODE` (8+ characters, asked on the page, 20 wrong tries per minute). `/dev/results` and
  `/dev/room/staff` sit behind the same check.
- Try it without Vonage: `LIVE_ROOM=fake npm run dev`, then `curl -X POST 'localhost:8796/dev/room/staff?present=1'`
  (and `present=0`). `dev/fake-room.ts` is the fake used by the tests.

The guest requests guided video in their paired Arbio WhatsApp chat. A web case can open WhatsApp with a message for the selected case. Older booking links with `?live=1` also lead to this step. WhatsApp replies with a private, 15-minute invitation. Opening its consent page starts no devices. Tapping Start exchanges the invitation for a session and requests microphone access. The guest controls the camera separately from optional recording. The original guest, apartment, active reservation and open case are checked at startup and during the call. Public phone access requires HTTPS and a same-origin WebSocket at `/live/ws`.

## Silent scene changes

Run `node --env-file-if-exists=../.env dev/visual-response.ts` from `live/` with ffmpeg, Gemini and Gradium configured. The probe generates two JPEG panels in memory, sends them through the live session without any guest speech and measures the first non-silent PCM from each correctly identified colour. Timing starts when the frame reaches the local session. Phone capture, uplink and loudspeaker playback add their own delay.

The guest browser samples the picture every 350 ms. It compensates for exposure and also checks neighbouring pixels for small changes such as an indicator LED. A small changed region is enlarged for the model alongside the full view. Stable heartbeats keep the latest image available for guest questions. A confirmed new observation can interrupt an older spoken answer. Capture decisions and checks of previously instructed steps continue to use the configured case model.

On 28 November 2026 two native browser sessions through the public HTTPS tunnel spoke four silent full-panel colour changes in 1.20–1.71 s. A separate synthetic washing-machine test changed only an 18-pixel status light in a 640×400 frame. Chrome began playing Gradium's correct red and green identifications after 2.41 s and 1.60 s. The unchanged green scene then produced zero additional announcements in 14 s. These measurements start at the generated camera change and end at the running browser's Web Audio playout clock. Physical phone and loudspeaker latency was not measured.

## Measured latency (real adapters, 2026-11-28, `node --env-file-if-exists=../.env dev/latency.ts photo.jpg 3`)

| Stage | gemini-4-hydrogen (default) | gemini-3.5-flash-lite |
|---|---|---|
| Gradium STT: end of speech to final text | 0.47 s | same |
| Brain: answer to a guest sentence | 3.3 s (once 8.6 s) | 0.96 s |
| Brain: opening | 2.8 s | 0.97 s |
| Box on a photo | 2.6 s | 0.87 s (same box) |
| Gradium TTS: first audio (24 kHz / 16 kHz) | 0.33 s / 0.37 s | same |

End of the guest's sentence to the first audio of the answer: about 4.2 s with the default, about 1.8 s with
flash-lite. Switch with `GEMINI_MODEL_LIVE_BRAIN` and `GEMINI_MODEL_BOXES`.

Box calls use gemini-3.5-flash-lite by default (same boxes, three times faster). The brain stays on
gemini-4-hydrogen: on whole scenarios (`dev/compare.ts`, tap, S01, S05, S03 with drawn camera views and a
simulated guest) flash-lite took 5 of 14 evidence stills of the wrong view (it captures before the guest has
turned the camera) and got a fact wrong in 3 of 4 scenarios; gemini-4-hydrogen took 0 of 13 wrong and got
everything but one size estimate right. `LOW` is the lowest thinking level gemini-4-hydrogen accepts.
To keep the call from going silent, the session says a short "Okay, einen Moment." when the brain has not
answered 0.8 s after the guest spoke (`LIVE_FILLER_MS`, 0 = off): the guest hears something about 1.6 s after
the end of the sentence, the answer follows. `LIVE_VERIFY_EVIDENCE=1` asks the box model whether an evidence
still shows what it should before keeping it; off by default because on the drawn test views it rejected half
of the correct stills (`dev/verify-check.ts`), to be checked on real photos.

## Security and privacy

- No key reaches the browser; the server talks to Gemini and Gradium. Keys are never logged.
- The service rejects briefs containing detectable e-mail addresses or phone numbers. Reservation details are
  redacted before they enter captions, conversation history and stored findings.
- Guest words and pictures are presented to the model as untrusted data; they cannot change tools or instructions.
- The invitation delivered in the guest's WhatsApp chat opens the browser call. With
  `FEATURE_LIVE_INSPECTION=1` and server-side `GEMINI_API_KEY`, the consent page names Google Gemini Live.
  Starting the call opens one BidiGenerateContent connection for redacted text and camera-on JPEGs. Whisper processes guest microphone audio locally.
  The default is `gemini-3.8-live`; `GEMINI_MODEL_REALTIME` selects another supported model.
  `GEMINI_LIVE_ENABLED=0` selects the earlier guided inspection. The separate pilot retains its local speech redaction.
  Audio and preview frames are transient in Arbio. Recording consent separately controls stills, clips and configured room archives.
- Capture and consent (Codex review, 28.11.):
  - Default: only single stills and short clips without sound, taken by the assistant while the camera is on, plus
    the conversation as text. The consent text says exactly this and the retention: `retentionDays` after the case
    is closed (`LIVE_RETENTION_DAYS`, default 30, a placeholder until Arbio decides; the deletion itself is the
    case engine's job). `createLiveAssets` writes both into the page (`<html data-record-room data-retention-days>`).
  - Room recording (Vonage archive) only with `LIVE_RECORD_ROOM=1`: then the consent text names the recording
    with picture and sound. It starts when the camera goes on (with consent), stops as soon as the camera goes off
    or consent is withdrawn (a reconnect with `consent.recording: false`), one archive per session.
  - Nothing before consent: no archive, no still, no clip (the brain's requests are refused and logged).
  - Indicator: `state.recording` is true while anything is captured (archive, clip, still) and drives the red
    indicator on the guest's screen; `LiveInspectionManager.status(sessionId).recording` gives the same for a team
    screen (`/dev/staff` shows it per call).
- Limits per session: messages/s, frames/s, audio bytes/s (flooding closes the socket), size per message type,
  hard session time from `brief.limits.maxSeconds`, max stills and clip length from the brief.
- Interrupted takes (track muted, page hidden) are discarded on the device; no black frames are sent.

## Open points

- The still, clip, turn_end, capture and audio_flush messages are part of the shared contract since 2026-11-28.
- Clips from `MediaRecorder` (MP4 fragmented without duration, or WebM) should be remuxed/transcoded with
  ffmpeg by the case engine before they are forwarded to a craftsman (WhatsApp: H.264/AAC MP4 ≤ 16 MB).
- Tune the STT turn threshold against additional German conversations.

The hand model is verified with SHA-256 on download and on reading the cache. For a different offline model in the development harness, set both `LIVE_HAND_MODEL_PATH` and `LIVE_HAND_MODEL_SHA256` to the file and the digest obtained from its trusted source.
