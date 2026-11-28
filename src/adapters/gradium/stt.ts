import type { AdapterDeps, GradiumConfig, SpeechToText, SttStream, Transcript } from '@core/contracts'
import { GRADIUM_PROVIDER, SPEECH_TO_TEXT_MODEL, SPEECH_TO_TEXT_PATH, type GradiumLanguage } from './constants'
import { GradiumError, errorFromProviderMessage, isGradiumError } from './errors'
import { createGradiumHttp, readJsonLines, type GradiumHttp } from './http'
import { parseSpeechToTextMessage } from './messages'
import { resolveSettings, type GradiumAdapterOptions, type Settings } from './options'
import { checkDuration, checkRecording, prepareUpload } from './recording'
import { GradiumSttSession } from './stt-stream'
import { gradiumLanguage, joinWords } from './text'
import { SegmentCollector, type TimedSegment } from './timing'

/**
 * Hearing: Gradium speech-to-text behind the SpeechToText port.
 *
 * Data protection: a recording is personal by nature (a voice, and whatever the speaker says) and cannot
 * be redacted before it is understood. This adapter sends it to Gradium for transcription and nowhere else;
 * the transcript it returns is untrusted text that the caller redacts before any model sees it. No text
 * goes to Gradium from here except the optional keyword list, which must not contain anything personal.
 * Where audio must not leave the building, use createLocalSpeechToText instead.
 */

type StreamOptions = Parameters<NonNullable<SpeechToText['openStream']>>[0]

/** A Transcript plus the timed words, for lining a narration up with video frames. */
export interface GradiumTranscript extends Transcript {
  segments: TimedSegment[]
}

/** The port's stream options plus an optional per-word callback with corrected timestamps. */
export interface GradiumStreamOptions extends StreamOptions {
  onWord?(segment: TimedSegment): void
}

/** The SpeechToText port with the two Gradium extensions; assignable to SpeechToText. */
export interface GradiumSpeechToText extends SpeechToText {
  transcribe(input: Parameters<SpeechToText['transcribe']>[0]): Promise<GradiumTranscript>
  openStream(options: GradiumStreamOptions): SttStream
}

interface Context {
  settings: Settings
  http: GradiumHttp
}

const ACTION = 'transcription'
/** A transcript of the longest allowed session is well below 1 MB; this only stops a runaway response. */
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024
const MAX_REQUEST_TIMEOUT_MS = 15 * 60_000

export function modelConfig(language: GradiumLanguage | undefined, keywords: readonly string[], delayInFrames: number): string {
  // "language" is mandatory; "any" lets the model detect it (https://docs.gradium.ai/guides/transcription-settings).
  // delay_in_frames is always explicit: the REST default is far above the documented one, and the
  // timestamp correction needs to know it.
  const config: Record<string, unknown> = { language: language ?? 'any', delay_in_frames: delayInFrames }
  if (keywords.length > 0) config.keywords = { words: [...keywords], boost: 3 }
  return JSON.stringify(config)
}

/** Grows with the recording: a minute for short notes, more for long ones, never without an end. */
function requestTimeout(settings: Settings, durationSeconds: number | undefined): number {
  if (settings.requestTimeoutMs !== undefined) return settings.requestTimeoutMs
  if (durationSeconds === undefined) return 5 * 60_000
  return Math.min(MAX_REQUEST_TIMEOUT_MS, Math.ceil(60_000 + durationSeconds * 1000))
}

/** Reads the NDJSON answer: one "text" line per word, possibly an "error" line that ends everything. */
async function collectTranscript(response: Response, apiKey: string, delayInFrames: number): Promise<TimedSegment[]> {
  const collector = new SegmentCollector(delayInFrames)
  let lines = 0
  let understood = 0
  const { skipped } = await readJsonLines(
    response,
    (value) => {
      lines += 1
      const message = parseSpeechToTextMessage(value)
      if (message === undefined) return
      understood += 1
      if (message.type === 'text') collector.text(message.text, message.start_s)
      if (message.type === 'end_text') collector.endText(message.stop_s)
      if (message.type === 'error') throw errorFromProviderMessage(message.message, message.code, ACTION, [apiKey])
    },
    { maxBytes: MAX_RESPONSE_BYTES, action: ACTION },
  )
  if (understood === 0 && lines + skipped > 0) {
    throw new GradiumError('bad_response', 'Gradium answered the transcription request in an unknown format')
  }
  return collector.segments()
}

function transcriptOf(
  segments: TimedSegment[],
  language: GradiumLanguage | undefined,
  durationSeconds: number | undefined,
): GradiumTranscript {
  const transcript: GradiumTranscript = { text: joinWords(segments.map((segment) => segment.text)), segments }
  // The language is only known if we told the model which one to expect.
  if (language !== undefined) transcript.language = language
  if (durationSeconds !== undefined) transcript.durationSeconds = durationSeconds
  return transcript
}

async function transcribe(context: Context, input: Parameters<SpeechToText['transcribe']>[0]): Promise<GradiumTranscript> {
  const { settings, http } = context
  const started = settings.clock.now().getTime()
  checkRecording(input.audio, settings)
  const language = gradiumLanguage(input.languageHint)
  const upload = await prepareUpload(input.audio, input.mime, settings, settings)
  checkDuration(upload.durationSeconds, settings)
  // Nothing to hear (no audio track, or an empty one): no request, no cost.
  if (upload.durationSeconds === 0) return transcriptOf([], language, 0)

  const response = await http.post({
    path: settings.speechToTextPath,
    query: { json_config: modelConfig(language, settings.keywords, settings.delayInFrames) },
    body: upload.body,
    contentType: upload.contentType,
    timeoutMs: requestTimeout(settings, upload.durationSeconds),
    action: ACTION,
  })
  const segments = await collectTranscript(response, settings.apiKey, settings.delayInFrames)
  const transcript = transcriptOf(segments, language, upload.durationSeconds)
  const text = transcript.text
  if (text === '' && (upload.durationSeconds === undefined || upload.durationSeconds > 2)) {
    // Gradium answers a malformed json_config with an empty 200 and no error (gradium-ai/skills SKILL.md).
    settings.logger.warn('gradium.stt.empty_transcript', { seconds: upload.durationSeconds === undefined ? undefined : Math.round(upload.durationSeconds) })
  }
  settings.logger.info('gradium.stt.transcribed', {
    ms: settings.clock.now().getTime() - started,
    bytes: upload.body.byteLength,
    contentType: upload.contentType,
    converted: upload.converted,
    seconds: upload.durationSeconds === undefined ? undefined : Math.round(upload.durationSeconds),
    language: language ?? 'any',
    chars: text.length,
    residency: response.headers.get('x-gradium-residency') ?? undefined,
  })
  return transcript
}

function asGradiumError(error: unknown): GradiumError {
  return isGradiumError(error) ? error : new GradiumError('bad_response', 'Transcription failed unexpectedly', { cause: error })
}

const closedStream: SttStream = {
  write: () => undefined,
  end: () => Promise.resolve(),
  close: () => undefined,
}

function openStream(settings: Settings, options: GradiumStreamOptions): SttStream {
  try {
    return new GradiumSttSession(
      {
        url: settings.baseUrl.replace(/^http/, 'ws') + SPEECH_TO_TEXT_PATH,
        apiKey: settings.apiKey,
        WebSocket: settings.WebSocket,
        logger: settings.logger,
        sampleRate: options.sampleRate,
        language: gradiumLanguage(options.languageHint) ?? 'any',
        delayInFrames: settings.delayInFrames,
        keywords: settings.keywords,
        turn: settings.turn,
        connectTimeoutMs: settings.connectTimeoutMs,
        endTimeoutMs: settings.endTimeoutMs,
        flushTimeoutMs: settings.flushTimeoutMs,
      },
      options,
    )
  } catch (error) {
    // The session reports its own failures; this only catches the unforeseen, and still does not throw.
    queueMicrotask(() => {
      try {
        options.onError(new GradiumError('network', 'Live transcription could not be started', { cause: error }))
      } catch {
        settings.logger.warn('gradium.stt.callback_failed', { callback: 'onError' })
      }
    })
    return closedStream
  }
}

export function createGradiumSpeechToText(
  config: GradiumConfig,
  deps: AdapterDeps,
  options: GradiumAdapterOptions = {},
): GradiumSpeechToText {
  const settings = resolveSettings(config, deps, options)
  const context: Context = { settings, http: createGradiumHttp(settings) }
  return {
    ref: { provider: GRADIUM_PROVIDER, model: SPEECH_TO_TEXT_MODEL },
    async transcribe(input) {
      try {
        return await transcribe(context, input)
      } catch (error) {
        const failure = asGradiumError(error)
        settings.logger.warn('gradium.stt.failed', { kind: failure.kind, status: failure.status, code: failure.code })
        throw failure
      }
    },
    openStream: (streamOptions) => openStream(settings, streamOptions),
  }
}
