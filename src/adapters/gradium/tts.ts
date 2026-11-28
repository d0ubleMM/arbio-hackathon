import type { AdapterDeps, GradiumConfig, TextToSpeech } from '@core/contracts'
import { SampleAligner, concatBytes, encodeWav, fromBase64, parseWav } from './audio'
import { DEFAULT_VOICES, GRADIUM_PROVIDER, TEXT_TO_SPEECH_MODEL, TEXT_TO_SPEECH_PATH, type GradiumLanguage } from './constants'
import { GradiumError, errorFromProviderMessage, isGradiumError } from './errors'
import { createGradiumHttp, readBytes, readJsonLines, type GradiumHttp } from './http'
import { parseTextToSpeechMessage } from './messages'
import { resolveSettings, type GradiumAdapterOptions, type Settings } from './options'
import { gradiumLanguage, splitForSpeech } from './text'

/**
 * Speaking: Gradium text-to-speech behind the TextToSpeech port.
 *
 * Data protection: the text is sent to Gradium as it is. It must not contain personal data or secrets;
 * the callers guarantee that (guest-facing texts come from playbooks and never carry secrets, and
 * anything written by a person is redacted before it gets here). Nothing in this file logs the text.
 */

type SpeechInput = Parameters<TextToSpeech['synthesize']>[0]
type ChunkHandler = (pcm16: Uint8Array, sampleRate: number) => void

interface Context {
  settings: Settings
  http: GradiumHttp
}

interface Voice {
  id: string
  source: 'call' | 'config' | 'default'
  /** Language whose reading rules (numbers, dates, codes) to apply when the voice's own may differ. */
  rewriteRules: GradiumLanguage | undefined
}

const ACTION = 'synthesis'
/** Two minutes of 48 kHz audio, the most one request can produce, is under 12 MB. */
const MAX_AUDIO_BYTES = 64 * 1024 * 1024

/** Marks an error thrown by the caller's own chunk handler, so that it is passed on untouched. */
class ConsumerFailure {
  constructor(readonly error: unknown) {}
}

function chooseVoice(input: SpeechInput, settings: Settings): Voice {
  const language = gradiumLanguage(input.language)
  const requested = input.voiceId?.trim()
  if (requested !== undefined && requested !== '') return { id: requested, source: 'call', rewriteRules: language }
  if (settings.configuredVoiceId !== undefined) return { id: settings.configuredVoiceId, source: 'config', rewriteRules: language }
  if (language === 'de') return { id: DEFAULT_VOICES.de, source: 'default', rewriteRules: undefined }
  // The English voice also reads French, Spanish and Portuguese; it then needs that language's reading rules.
  return { id: DEFAULT_VOICES.en, source: 'default', rewriteRules: language === 'en' ? undefined : language }
}

/** Body of POST /speech/tts (https://docs.gradium.ai/api-reference/endpoint/tts-post). */
function requestBody(text: string, voice: Voice, sampleRate: number, onlyAudio: boolean): string {
  const body: Record<string, unknown> = { text, voice_id: voice.id, output_format: `pcm_${sampleRate}`, only_audio: onlyAudio }
  // Without this the engine reads numbers and dates by the rules of the voice's language, not the text's.
  if (voice.rewriteRules !== undefined) body.json_config = JSON.stringify({ rewrite_rules: voice.rewriteRules })
  return JSON.stringify(body)
}

function piecesOf(input: SpeechInput, settings: Settings): string[] {
  const text = input.text.trim()
  if (text === '') throw new GradiumError('invalid_input', 'There is no text to speak')
  if (text.length > settings.maxTotalChars) {
    throw new GradiumError('too_large', `The text is longer than the limit of ${settings.maxTotalChars} characters`)
  }
  return splitForSpeech(text, settings.maxCharsPerRequest)
}

function requestTimeout(settings: Settings, chars: number): number {
  return settings.requestTimeoutMs ?? 30_000 + chars * 200
}

function post(context: Context, piece: string, voice: Voice, onlyAudio: boolean): Promise<Response> {
  const { settings, http } = context
  return http.post({
    path: TEXT_TO_SPEECH_PATH,
    body: requestBody(piece, voice, settings.speechSampleRate, onlyAudio),
    contentType: 'application/json',
    timeoutMs: requestTimeout(settings, piece.length),
    action: ACTION,
  })
}

interface Pcm {
  pcm: Uint8Array
  sampleRate: number
}

/** The audio of one request with only_audio: raw PCM at the requested rate. A WAV answer is unwrapped. */
async function readAudio(response: Response, requestedRate: number): Promise<Pcm> {
  const type = (response.headers.get('content-type') ?? '').toLowerCase()
  if (type.includes('json') || type.startsWith('text/')) {
    throw new GradiumError('bad_response', 'Gradium answered the synthesis request with text instead of audio')
  }
  const bytes = await readBytes(response, MAX_AUDIO_BYTES, ACTION)
  const wav = parseWav(bytes)
  if (wav !== undefined && (wav.format !== 1 || wav.channels !== 1 || wav.bitsPerSample !== 16)) {
    throw new GradiumError('bad_response', 'Gradium returned audio in an unexpected format')
  }
  const data = wav === undefined ? bytes : bytes.subarray(wav.dataOffset, wav.dataOffset + wav.dataLength)
  const pcm = data.subarray(0, data.byteLength - (data.byteLength % 2))
  if (pcm.byteLength === 0) throw new GradiumError('bad_response', 'Gradium returned no audio')
  return { pcm, sampleRate: wav?.sampleRate ?? requestedRate }
}

async function synthesize(context: Context, input: SpeechInput): Promise<{ audio: Uint8Array; mime: string }> {
  const { settings } = context
  const started = settings.clock.now().getTime()
  const pieces = piecesOf(input, settings)
  const voice = chooseVoice(input, settings)
  const parts: Pcm[] = []
  // One request after the other: the order matters and the free plan allows two sessions at a time.
  for (const piece of pieces) {
    parts.push(await readAudio(await post(context, piece, voice, true), settings.speechSampleRate))
  }
  const sampleRate = parts[0]?.sampleRate ?? settings.speechSampleRate
  if (parts.some((part) => part.sampleRate !== sampleRate)) {
    throw new GradiumError('bad_response', 'Gradium returned parts with different sample rates')
  }
  const audio = encodeWav(concatBytes(parts.map((part) => part.pcm)), sampleRate)
  settings.logger.info('gradium.tts.synthesized', {
    ms: settings.clock.now().getTime() - started,
    chars: pieces.reduce((sum, piece) => sum + piece.length, 0),
    requests: pieces.length,
    bytes: audio.byteLength,
    sampleRate,
    voice: voice.source,
  })
  return { audio, mime: 'audio/wav' }
}

/** Forwards the audio of one streamed request and returns how many bytes it delivered. */
async function forwardAudio(context: Context, response: Response, onChunk: ChunkHandler): Promise<number> {
  const { settings } = context
  const sampleRate = settings.speechSampleRate
  const aligner = new SampleAligner()
  let delivered = 0
  let lines = 0
  let understood = 0
  const { skipped } = await readJsonLines(
    response,
    (value) => {
      lines += 1
      const message = parseTextToSpeechMessage(value)
      if (message === undefined) return
      understood += 1
      if (message.type === 'error') throw errorFromProviderMessage(message.message, message.code, ACTION, [settings.apiKey])
      if (message.type === 'ready' && message.sample_rate !== undefined && message.sample_rate !== sampleRate) {
        // The output format we asked for names the rate, so that is what we announce; worth a look if this shows up.
        settings.logger.warn('gradium.tts.sample_rate_differs', { requested: sampleRate, reported: message.sample_rate })
      }
      if (message.type !== 'audio') return
      const chunk = aligner.push(fromBase64(message.audio))
      if (chunk.byteLength === 0) return
      delivered += chunk.byteLength
      try {
        onChunk(chunk, sampleRate)
      } catch (error) {
        throw new ConsumerFailure(error)
      }
    },
    { maxBytes: 2 * MAX_AUDIO_BYTES, action: ACTION },
  )
  if (understood === 0 && lines + skipped > 0) {
    throw new GradiumError('bad_response', 'Gradium answered the synthesis request in an unknown format')
  }
  return delivered
}

async function streamSpeech(context: Context, input: SpeechInput, onChunk: ChunkHandler): Promise<void> {
  const { settings } = context
  const started = settings.clock.now().getTime()
  const pieces = piecesOf(input, settings)
  const voice = chooseVoice(input, settings)
  let delivered = 0
  for (const piece of pieces) {
    delivered += await forwardAudio(context, await post(context, piece, voice, false), onChunk)
  }
  if (delivered === 0) throw new GradiumError('bad_response', 'Gradium returned no audio')
  settings.logger.info('gradium.tts.streamed', {
    ms: settings.clock.now().getTime() - started,
    chars: pieces.reduce((sum, piece) => sum + piece.length, 0),
    requests: pieces.length,
    bytes: delivered,
    sampleRate: settings.speechSampleRate,
    voice: voice.source,
  })
}

/** Typed errors out, with one log line; an error from the caller's own chunk handler passes untouched. */
async function guarded<T>(settings: Settings, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof ConsumerFailure) throw error.error
    const failure = isGradiumError(error) ? error : new GradiumError('bad_response', 'Synthesis failed unexpectedly', { cause: error })
    settings.logger.warn('gradium.tts.failed', { kind: failure.kind, status: failure.status, code: failure.code })
    throw failure
  }
}

export function createGradiumTextToSpeech(config: GradiumConfig, deps: AdapterDeps, options: GradiumAdapterOptions = {}): TextToSpeech {
  const settings = resolveSettings(config, deps, options)
  const context: Context = { settings, http: createGradiumHttp(settings) }
  return {
    ref: { provider: GRADIUM_PROVIDER, model: TEXT_TO_SPEECH_MODEL },
    synthesize: (input) => guarded(settings, () => synthesize(context, input)),
    stream: (input, onChunk) => guarded(settings, () => streamSpeech(context, input, onChunk)),
  }
}
