# Guest voice with Gradium

Put `GRADIUM_API_KEY` in the root `.env` on the server. The defaults are Annika for German and Taylor for English. An optional `GRADIUM_VOICE_ID` overrides both. The provider uses its stable `default` speech model.

## Listen to a sample

From the repository root, run either command to render an Arbio greeting with real Gradium audio:

```sh
node --env-file-if-exists=.env --import tsx scripts/gradium-audition.ts de
node --env-file-if-exists=.env --import tsx scripts/gradium-audition.ts en
```

The command prints the path to a WAV file under `var/voice/`. It uses a fixed example phrase and makes one billable synthesis request per run.

## Guest conversation

`createGuestVoiceRoutes(httpDeps, redactor)` mounts on the Hono app with `app.route('/', routes)`. The GET route accepts a guest token, case ID and message ID. It verifies reservation ownership, selects the assistant's reply from the guest projection and applies the reservation redactor before calling Gradium. The browser receives streamed Ogg Opus or, with `?format=wav`, WAV. Stopping playback cancels the upstream response.

Render `GuestVoicePlayback` alongside the guest conversation with `token`, `caseId`, `language` and the projected `messages`. Set `available={false}` when voice is disabled. Guests can enable spoken replies, stop reading, or replay the last answer. Opening a case leaves the existing history silent.

The separate `live/` project handles two-way voice during camera inspections.

Guest microphone and voice note transcription uses whisper.cpp on the host. Set `LOCAL_WHISPER_MODEL` and install `whisper-cli` and FFmpeg. A confident speech-language estimate selects the English or German acoustic model, with the case language as a fallback. A strong acoustic indication can request staff help. When the local call decoder is unavailable, callers can still type or use the audio connection without transcription. [Speech adapter setup](../src/adapters/gradium/README.md), [Acoustic model evaluation](../src/adapters/voice-emotion/README.md).

The separate phone callback browser uses its transcription consent for local dictation and call notes. Acoustic analysis is disabled in that fallback.
