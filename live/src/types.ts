/**
 * Local types of the live engine. The wire types come from the shared contract src/core/contracts/live.ts.
 */
import type { LiveBox, LiveFactValue, LiveSessionBrief, LiveSessionState, LiveEndReason } from '../../src/core/contracts/live.ts'

export type * from '../../src/core/contracts/live.ts'

// ---------------------------------------------------------------------------------------------
// Logging (never pass frames, audio, keys or guest personal data)
// ---------------------------------------------------------------------------------------------

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void
  info(msg: string, meta?: Record<string, unknown>): void
  warn(msg: string, meta?: Record<string, unknown>): void
  error(msg: string, meta?: Record<string, unknown>): void
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} }

export function consoleLogger(prefix = 'live'): Logger {
  const out = (level: string) => (msg: string, meta?: Record<string, unknown>) => {
    const line = `${new Date().toISOString()} ${level} [${prefix}] ${msg}`
    if (meta && Object.keys(meta).length) console.log(line, JSON.stringify(meta))
    else console.log(line)
  }
  return { debug: process.env.LIVE_DEBUG ? out('debug') : () => {}, info: out('info'), warn: out('warn'), error: out('error') }
}

// ---------------------------------------------------------------------------------------------
// Brain: sees the latest frame and the transcript, decides tool calls
// ---------------------------------------------------------------------------------------------

export type BrainEvent =
  | { kind: 'start' }
  | { kind: 'utterance'; text: string }
  | { kind: 'camera'; on: boolean }
  | { kind: 'choice'; id: string; label: string }
  /** The guest pointed at or circled something in the video (with their hand or directly on the picture). */
  | {
      kind: 'point'
      mode: 'point' | 'circle'
      source: 'hand' | 'pointer'
      x: number
      y: number
      box?: LiveBox
      frame: BrainFrame
    }
  /** Periodic look at the picture while the camera is on and the assistant is waiting for something visible. */
  | { kind: 'observe'; sceneChanged?: boolean }
  | { kind: 'captured'; what: 'still' | 'clip'; label: string; evidenceId?: string; ok: boolean; reason?: string }
  | { kind: 'time_low'; secondsLeft: number }

export interface BrainFrame {
  jpegBase64: string
  detail?: { box: LiveBox; jpegBase64: string }
  ts: number
  width: number
  height: number
  /** Milliseconds since the frame arrived. */
  ageMs: number
}

export interface HistoryLine {
  role: 'guest' | 'assistant' | 'event'
  text: string
}

/** Read-only snapshot handed to the brain with every event. Contains no personal data. */
export interface BrainContext {
  /** The immediately preceding processed camera view, ephemeral and scoped to the same camera session. */
  previousImage?: string
  brief: LiveSessionBrief
  state: LiveSessionState
  facts: { key: string; value: LiveFactValue; confidence: number }[]
  /** A step the guest is currently trying, including a repeat after an earlier result. */
  activeStepId?: string
  instructedSteps: string[]
  stepResults: { stepId: string; worked: boolean | null; observation: string }[]
  capturedEvidence: string[]
  stillsTaken: number
  clipActive: boolean
  choices: { prompt: string; choices: { id: string; label: string }[] } | null
  history: HistoryLine[]
  frame: BrainFrame | null
  elapsedSeconds: number
  secondsLeft: number
  recordingConsent: boolean
}

export interface Brain {
  readonly name: string
  /**
   * Returns raw, untrusted tool calls. The session validates every one of them.
   * `emit` delivers calls that become ready later (for example a highlight box that needs a second model
   * call on the frozen frame); they are validated the same way and ignored once the session has ended.
   */
  decide(event: BrainEvent, ctx: BrainContext, signal: AbortSignal, emit: (calls: unknown[]) => void): Promise<unknown[]>
  /**
   * Optional check before an evidence still is kept: is `what` visible in the picture?
   * false = not visible (the still is dropped), null = could not check (the still is kept).
   */
  verifyEvidence?(jpegBase64: string, what: string, signal: AbortSignal): Promise<boolean | null>
  close?(): void
}

export type BrainFactory = (brief: LiveSessionBrief) => Brain

// ---------------------------------------------------------------------------------------------
// Voice in (speech to text with turn detection) and voice out (text to speech)
// ---------------------------------------------------------------------------------------------

export interface VoiceInHandlers {
  /** Guest started talking (used for barge-in). */
  onSpeechStart(): void
  onPartial(text: string): void
  /** End of the guest's turn with the full text. */
  onFinal(text: string, emotion?: import('../../src/core/contracts/voice-emotion-types.ts').VoiceEmotionResult): void
  onError(err: Error): void
}

export interface VoiceInSession {
  /** A local utterance is in progress or is still being transcribed. */
  isSpeaking?(): boolean
  /** 16 kHz, 16-bit little-endian mono PCM. */
  push(pcm: Uint8Array): void
  /** The guest's turn is over (push-to-talk released): finalise what was heard. */
  endTurn(): void
  close(): void
}

export interface VoiceIn {
  readonly name: string
  /** category is only used by the mock to pick scripted lines. */
  open(opts: { language: string; category?: string | null }, handlers: VoiceInHandlers): VoiceInSession
}

export interface VoiceOutStream {
  /** Resolves when all audio was delivered or the stream was cancelled. Rejects on provider errors. */
  readonly done: Promise<void>
  cancel(): void
}

export interface VoiceOut {
  readonly name: string
  /** Default sample rate of the PCM16 mono audio this voice produces. */
  readonly sampleRate: number
  /** Other rates the voice can produce directly (a media room wants 16 kHz). */
  readonly supportedRates?: readonly number[]
  /** Prepare an empty synthesis connection while the model decides whether it has something to say. */
  prepare?(opts: { language: string; sampleRate?: number }): void
  speak(text: string, opts: { language: string; sampleRate?: number }, onAudio: (pcm: Uint8Array) => void): VoiceOutStream
  close?(): void
}

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

export interface LiveLimits {
  /** Largest JPEG preview frame (decoded bytes). */
  maxFrameBytes: number
  maxStillBytes: number
  maxClipBytes: number
  maxTextChars: number
  framesPerSecond: number
  messagesPerSecond: number
  audioBytesPerSecond: number
  /** Close the socket after this many rate-limit violations. */
  maxViolations: number
}

export interface LiveConfig {
  realtime?: { apiKey: string; model: string }
  brain: 'mock' | 'gemini'
  voice: 'mock' | 'gradium'
  localWhisper?: { modelPath: string; executable?: string }
  gemini?: { apiKey: string; model: string; visualModel?: string; boxModel: string; thinkingLevel: string; baseUrl: string; timeoutMs: number }
  gradium?: {
    apiKey: string
    voiceId: string
    ttsModel: string
    sttUrl: string
    ttsUrl: string
    /** Index into the STT "step" vad array (horizons 0.5, 1, 2, 3 s) used for end of turn. */
    turnHorizonIndex: number
    turnThreshold: number
  }
  /** Lifetime of a fresh session token before the first attach. */
  tokenTtlSeconds: number
  /** How long a session survives a dropped connection. */
  resumeGraceSeconds: number
  helloTimeoutMs: number
  brainTimeoutMs: number
  /** Look at the picture this often while waiting for something visible. */
  observeEveryMs: number
  /** How long after a visual request the brain keeps looking. */
  watchWindowMs: number
  captureTimeoutMs: number
  /**
   * Ask the brain whether an evidence still shows what it should before keeping it (Brain.verifyEvidence).
   * Off by default: on drawn test pictures it rejected half of the correct stills (dev/verify-check.ts, 28.11.).
   */
  verifyEvidence: boolean
  /**
   * When the guest has spoken and the brain has not answered after this many ms, say a short "one moment"
   * (0 = never). Gemini 4 takes 2.5 to 3.5 s per turn; this keeps the call from going silent.
   */
  fillerAfterMs: number
  /**
   * Media room only: record the room (Vonage archive) while the camera is on. Off by default; the guest's
   * consent text then says so (createLiveAssets gets the same flag). Stops when the camera goes off.
   */
  recordRoom: boolean
  /**
   * Days the photos, clips and recordings are kept after the case is closed; shown in the consent text.
   * 0 = no period is named (until the case engine deletes media on its own).
   */
  retentionDays: number
  /** First wait before retrying a failed stop of a recording (doubles each time, 5 retries). */
  stopRetryBaseMs: number
  /** Media room only: how long to wait for the room's audio bridge (the guest has to join and publish). */
  roomConnectTimeoutMs: number
  tickMs: number
  /** Mock voice: speaking time per character (0 = instant, for tests). */
  mockMsPerChar: number
  limits: LiveLimits
}

export interface SessionEndInfo {
  sessionId: string
  reason: LiveEndReason
}

/** A provider failure that carries only what is safe to log: provider, HTTP status, provider error code. */
export class ProviderError extends Error {
  override readonly name = 'ProviderError'
}

/**
 * What may go into a log line for an error: its name and code, or a ProviderError's own message.
 * Never the raw message of other errors, which can quote a provider body and with it the guest's words.
 */
export function errorInfo(err: unknown): string {
  if (err instanceof ProviderError) return err.message.slice(0, 120)
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code
    return `${err.name}${typeof code === 'string' || typeof code === 'number' ? ` ${code}` : ''}`
  }
  return typeof err
}
