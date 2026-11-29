import type { AdapterDeps, SpeechToText, Transcript } from '@core/contracts'
import { FFMPEG_TIMEOUT_MS } from './constants'
import { GradiumError, isGradiumError } from './errors'
import { createFfmpegRunner, type FfmpegRunner } from './ffmpeg'
import { transcribeGuestLocally, transcribeLocally, type LocalSpeechResult, type LocalWhisperConfig } from './local-stt'
import { checkRecording, decodeRecording, type RecordingLimits } from './recording'
import { baseLanguage } from './text'

/**
 * Hearing without the recording leaving this machine: the "Gradium guest voice" team's whisper.cpp
 * wrapper (transcribeLocally in local-stt.ts, which takes 24 kHz mono PCM16) behind the SpeechToText port.
 * Any container is decoded to that PCM with the same fenced ffmpeg run as the Gradium path.
 * No streaming: whisper.cpp works on finished recordings only.
 */

export type LocalTranscriber = (config: LocalWhisperConfig, pcm: Buffer, languageHint?: string) => Promise<string>

export interface LocalSpeechToTextOptions {
  /** Used instead of transcribeLocally (tests). */
  transcribe?: LocalTranscriber
  /** Used instead of the ffmpeg binary on PATH (tests). */
  ffmpeg?: FfmpegRunner
  maxInputBytes?: number
  /** whisper.cpp on a CPU is slow; ten minutes is far above any voice note. */
  maxAudioSeconds?: number
  ffmpegTimeoutMs?: number
}

const DEFAULT_MAX_INPUT_BYTES = 100 * 1024 * 1024
const DEFAULT_MAX_AUDIO_SECONDS = 600
/** whisper.cpp output is untrusted text from a subprocess; a transcript of ten minutes is far below this. */
const MAX_TRANSCRIPT_CHARS = 20_000

/** One line of plain text: no control characters, bounded. */
function cleanTranscript(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TRANSCRIPT_CHARS)
}

function languageOf(hint: string | undefined): string | undefined {
  if (hint === undefined) return undefined
  const base = baseLanguage(hint)
  return /^[a-z]{2,3}$/.test(base) ? base : undefined
}

export function createLocalSpeechToText(
  config: LocalWhisperConfig,
  deps: AdapterDeps,
  options: LocalSpeechToTextOptions = {},
): SpeechToText {
  if (config.modelPath.trim() === '') throw new GradiumError('invalid_input', 'The local whisper.cpp model path is empty')
  const transcribe = options.transcribe ?? transcribeLocally
  const tools = { ffmpeg: options.ffmpeg ?? createFfmpegRunner(), logger: deps.logger }
  const limits: RecordingLimits = {
    maxInputBytes: options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES,
    maxAudioSeconds: options.maxAudioSeconds ?? DEFAULT_MAX_AUDIO_SECONDS,
    ffmpegTimeoutMs: options.ffmpegTimeoutMs ?? FFMPEG_TIMEOUT_MS,
  }
  const clock = deps.clock ?? { now: () => new Date() }

  return {
    ref: { provider: 'whisper.cpp', model: 'local' },
    async transcribe(input): Promise<Transcript> {
      const started = clock.now().getTime()
      try {
        checkRecording(input.audio, limits)
        const decoded = await decodeRecording(input.audio, input.mime, tools, limits)
        const language = languageOf(input.languageHint)
        const transcript: Transcript = { text: '', durationSeconds: decoded.durationSeconds }
        if (language !== undefined) transcript.language = language
        if (decoded.pcm.byteLength === 0) return transcript
        let result: LocalSpeechResult
        try {
          const pcm = Buffer.from(decoded.pcm)
          result = input.detectLanguage && !options.transcribe ? await transcribeGuestLocally(config, pcm, { languageHint: language })
            : { text: await transcribe(config, pcm, language) }
        } catch (error) {
          throw new GradiumError('server', 'Local speech transcription failed', { cause: error, retryable: false })
        }
        transcript.text = cleanTranscript(result.text)
        if (result.detectedLanguage) transcript.detectedLanguage = result.detectedLanguage
        deps.logger.info('local.stt.transcribed', {
          ms: clock.now().getTime() - started,
          seconds: Math.round(decoded.durationSeconds),
          language: language ?? 'auto',
          chars: transcript.text.length,
        })
        return transcript
      } catch (error) {
        const failure = isGradiumError(error) ? error : new GradiumError('bad_response', 'Local transcription failed unexpectedly', { cause: error })
        deps.logger.warn('local.stt.failed', { kind: failure.kind })
        throw failure
      }
    },
  }
}
