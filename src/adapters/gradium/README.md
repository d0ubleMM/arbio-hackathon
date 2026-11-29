# Transcribing voice notes

Private guest recordings and spoken staff answers use the case engine's `createLocalSpeechToText` adapter. Configure local whisper.cpp on the server.

- Set `LOCAL_WHISPER_MODEL` to the path to a local whisper.cpp model.
- Install `whisper-cli` and `ffmpeg` on the server. Set `LOCAL_WHISPER_BIN` if the CLI is outside the server's executable search path.
- The adapter decodes media locally to 24 kHz mono signed little-endian PCM16. It passes a WAV header and the samples to whisper.cpp on stdin, then reads the transcript from stdout. If the local recognizer is unavailable, the private recording returns an error.

To demonstrate Gradium speech recognition with a synthetic recording, vet the sample and supply its PCM SHA-256 digest in the server composition root:

```ts
const speech = createGradiumSpeechToText(config, deps, {
  clearedPcmSha256: [approvedDemoPcmHash],
})
```

Calculate the digest from the normalized PCM returned by `toPcm24k`. Keep the approved digest in server-controlled configuration. The adapter checks the actual decoded samples on every request, so changing the recording requires a separate review. Client filenames, MIME parameters and approval flags cannot add an approved recording.

[Gradium guests' spoken replies](../../../docs/guest-voice.md) use the separate text-to-speech adapter.
