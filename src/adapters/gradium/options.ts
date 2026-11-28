import type { AdapterDeps, Clock, GradiumConfig, Logger } from '@core/contracts'
import {
  DEFAULT_DELAY_IN_FRAMES,
  DELAY_IN_FRAMES_VALUES,
  FFMPEG_TIMEOUT_MS,
  GRADIUM_BASE_URL,
  PCM_SAMPLE_RATES,
  SPEECH_TO_TEXT_PATH,
  TEXT_TO_SPEECH_PATH,
  STT_MAX_AUDIO_SECONDS,
  STT_MAX_INPUT_BYTES,
  TTS_MAX_CHARS_PER_REQUEST,
  TTS_MAX_TOTAL_CHARS,
  TTS_SAMPLE_RATE,
} from './constants'
import { GradiumError } from './errors'
import { createFfmpegRunner, type FfmpegRunner } from './ffmpeg'

/** Parameters are checked both ways, which lets the platform's own WebSocket class fit this shape. */
type Handler<E> = { bivarianceHack(event: E): void }['bivarianceHack']

/** The part of the standard WebSocket interface this adapter uses. */
export interface WebSocketLike {
  readonly readyState: number
  readonly bufferedAmount?: number
  onopen: Handler<unknown> | null
  onmessage: Handler<{ data: unknown }> | null
  onerror: Handler<unknown> | null
  onclose: Handler<{ code?: number; reason?: string }> | null
  send(data: string): void
  close(code?: number, reason?: string): void
}

/**
 * How a socket is opened. Node's global WebSocket accepts request headers in its second argument, which
 * is how a server authenticates with Gradium (browsers cannot do this and need a short-lived token).
 */
export interface WebSocketConstructorLike {
  new (url: string, init: { headers: Record<string, string> }): WebSocketLike
}

/**
 * Optional third argument of both factories. The composition root does not need it; it exists for tests
 * (fetch, WebSocket, ffmpeg) and for tuning without code changes.
 */
export interface GradiumAdapterOptions {
  /** Used instead of deps.fetch and the global fetch. */
  fetch?: typeof fetch
  /** Used instead of the global WebSocket. */
  WebSocket?: WebSocketConstructorLike
  /** Used instead of the ffmpeg binary on PATH. */
  ffmpeg?: FfmpegRunner
  /** API base URL; "https://eu.api.gradium.ai/api" pins processing to the EU once the organisation is enrolled. */
  baseUrl?: string
  /**
   * Path of the file transcription endpoint below baseUrl. Default: the documented "/speech/asr".
   * Gradium's own tested scripts use "/post/speech/asr" (SPEECH_TO_TEXT_PATH_SKILLS); switch if the
   * documented path answers with a redirect. The live socket always uses the documented path.
   */
  speechToTextPath?: string
  /** Path of the synthesis endpoint below baseUrl. Default: the documented "/speech/tts". */
  textToSpeechPath?: string

  /** Largest recording accepted for transcription, in bytes. */
  maxInputBytes?: number
  /** Longest recording accepted for transcription, in seconds (documented session limit: 3000). */
  maxAudioSeconds?: number
  /** Fixed time limit for one HTTP request. By default it grows with the length of the audio or text. */
  requestTimeoutMs?: number
  ffmpegTimeoutMs?: number
  /**
   * Terms the recogniser should prefer: brands, appliance models, product names, as single words without
   * spaces, at most 500. Never names of people, streets or anything else personal: they go to Gradium.
   */
  keywords?: readonly string[]

  /** Characters per synthesis request (free plan: 1500). Longer texts are split at sentence ends. */
  maxCharsPerRequest?: number
  /** Longest text accepted by one synthesize or stream call. */
  maxTotalChars?: number
  /** Sample rate of synthesised audio: 8000, 16000, 22050, 24000, 44100 or 48000. */
  speechSampleRate?: number

  /**
   * Context the recogniser waits for before it emits text, in 80 ms frames; one of DELAY_IN_FRAMES_VALUES.
   * Sent explicitly on both the file endpoint and the socket, and used to correct timestamps.
   */
  delayInFrames?: number
  /**
   * End-of-turn detection on the live socket: the turn is over once the model gives more than `threshold`
   * probability that the speaker stays silent for `horizonSeconds`, for `steps` reports (80 ms each) in a row.
   */
  turn?: { horizonSeconds?: number; threshold?: number; steps?: number }
  connectTimeoutMs?: number
  /** How long end() waits for the server to hand over the last words. */
  endTimeoutMs?: number
  /** How long a turn waits for the server to confirm that it has processed everything it was sent. */
  flushTimeoutMs?: number
}

export interface Settings {
  apiKey: string
  /** Without a trailing slash. */
  baseUrl: string
  speechToTextPath: string
  textToSpeechPath: string
  configuredVoiceId: string | undefined
  fetch: typeof fetch
  WebSocket: WebSocketConstructorLike | undefined
  ffmpeg: FfmpegRunner
  logger: Logger
  clock: Clock
  maxInputBytes: number
  maxAudioSeconds: number
  requestTimeoutMs: number | undefined
  ffmpegTimeoutMs: number
  keywords: readonly string[]
  maxCharsPerRequest: number
  maxTotalChars: number
  speechSampleRate: number
  delayInFrames: number
  turn: { horizonSeconds: number; threshold: number; steps: number }
  connectTimeoutMs: number
  endTimeoutMs: number
  flushTimeoutMs: number
}

function invalid(message: string): GradiumError {
  return new GradiumError('invalid_input', message)
}

/**
 * The key ends up in a request header. Characters that are not allowed there would make the HTTP client
 * throw an error that quotes the value, so they are rejected here, without quoting anything.
 */
function checkedApiKey(raw: string): string {
  const key = raw.trim()
  if (key === '') throw new GradiumError('auth', 'The Gradium API key is empty')
  if (!/^[\x21-\x7e]+$/.test(key)) throw new GradiumError('auth', 'The Gradium API key contains characters that cannot be sent in a header')
  return key
}

/** The key must not travel unencrypted; plain http is accepted for a server on this machine only. */
function checkedBaseUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw invalid('The Gradium base URL is not a valid URL')
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw invalid('The Gradium base URL must use https')
  return url.toString().replace(/\/+$/, '')
}

/** A path below the base URL: letters, digits, "-", "_" and single slashes; no query, no "..". */
function checkedPath(raw: string, what: string): string {
  const path = raw.trim()
  if (!/^(\/[A-Za-z0-9_-]+)+$/.test(path)) throw invalid(`The Gradium ${what} path is not a plain path`)
  return path
}

function checkedDelay(frames: number): number {
  if (!(DELAY_IN_FRAMES_VALUES as readonly number[]).includes(frames)) {
    throw invalid(`delayInFrames must be one of ${DELAY_IN_FRAMES_VALUES.join(', ')}`)
  }
  return frames
}

function checkedKeywords(keywords: readonly string[]): readonly string[] {
  if (keywords.length > 500) throw invalid('At most 500 keywords can be boosted')
  if (keywords.some((word) => word.trim() === '' || /\s/.test(word))) throw invalid('Keywords must be single words without spaces')
  return [...keywords]
}

function checkedSpeechRate(rate: number): number {
  if (!(PCM_SAMPLE_RATES as readonly number[]).includes(rate)) throw invalid(`Unsupported speech sample rate ${rate}`)
  return rate
}

/** Validates the configuration once, when the adapter is created, so that mistakes show at start-up. */
export function resolveSettings(config: GradiumConfig, deps: AdapterDeps, options: GradiumAdapterOptions = {}): Settings {
  const globalSocket: WebSocketConstructorLike | undefined = typeof WebSocket === 'undefined' ? undefined : WebSocket
  const voice = config.voiceId?.trim()
  return {
    apiKey: checkedApiKey(config.apiKey),
    baseUrl: checkedBaseUrl(options.baseUrl ?? GRADIUM_BASE_URL),
    speechToTextPath: checkedPath(options.speechToTextPath ?? SPEECH_TO_TEXT_PATH, 'speech-to-text'),
    textToSpeechPath: checkedPath(options.textToSpeechPath ?? TEXT_TO_SPEECH_PATH, 'text-to-speech'),
    configuredVoiceId: voice === undefined || voice === '' ? undefined : voice,
    fetch: options.fetch ?? deps.fetch ?? ((input, init) => fetch(input, init)),
    WebSocket: options.WebSocket ?? globalSocket,
    ffmpeg: options.ffmpeg ?? createFfmpegRunner(),
    logger: deps.logger,
    clock: deps.clock ?? { now: () => new Date() },
    maxInputBytes: options.maxInputBytes ?? STT_MAX_INPUT_BYTES,
    maxAudioSeconds: options.maxAudioSeconds ?? STT_MAX_AUDIO_SECONDS,
    requestTimeoutMs: options.requestTimeoutMs,
    ffmpegTimeoutMs: options.ffmpegTimeoutMs ?? FFMPEG_TIMEOUT_MS,
    keywords: checkedKeywords(options.keywords ?? []),
    maxCharsPerRequest: options.maxCharsPerRequest ?? TTS_MAX_CHARS_PER_REQUEST,
    maxTotalChars: options.maxTotalChars ?? TTS_MAX_TOTAL_CHARS,
    speechSampleRate: checkedSpeechRate(options.speechSampleRate ?? TTS_SAMPLE_RATE),
    delayInFrames: checkedDelay(options.delayInFrames ?? DEFAULT_DELAY_IN_FRAMES),
    turn: {
      horizonSeconds: options.turn?.horizonSeconds ?? 2,
      threshold: options.turn?.threshold ?? 0.5,
      steps: options.turn?.steps ?? 3,
    },
    connectTimeoutMs: options.connectTimeoutMs ?? 10_000,
    endTimeoutMs: options.endTimeoutMs ?? 10_000,
    flushTimeoutMs: options.flushTimeoutMs ?? 2_000,
  }
}
