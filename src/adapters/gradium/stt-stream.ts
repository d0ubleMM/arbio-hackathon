import type { Logger, SttStream } from '@core/contracts'
import { PcmFramer, toBase64 } from './audio'
import { API_KEY_HEADER, PCM_SAMPLE_RATES, STREAM_FALLBACK_RATE, STREAM_FRAME_MS } from './constants'
import { GradiumError, errorFromProviderMessage, errorFromSocketClose } from './errors'
import { parseSpeechToTextMessage, type SpeechToTextMessage } from './messages'
import type { WebSocketConstructorLike, WebSocketLike } from './options'
import { joinWords } from './text'
import { SegmentCollector, type TimedSegment } from './timing'

/**
 * One live transcription session on wss://.../speech/asr
 * (protocol: https://docs.gradium.ai/guides/websocket-lifecycle, turn-taking:
 * https://docs.gradium.ai/guides/recipes/turn-taking).
 *
 * How Gradium's messages map onto the port's callbacks:
 * - "text" carries one more word of the current turn. Words are appended, never revised, so onPartial
 *   gets the whole text of the turn so far each time.
 * - "step" arrives every 80 ms with the probability that the speaker stays silent. When that says the
 *   turn is over, we ask the server to "flush"; its "flushed" answer means every word of the turn has
 *   arrived: onFinal with the complete turn, then onTurnEnd.
 * - After end(), the server sends what is left and "end_of_stream": onFinal with the rest, no onTurnEnd,
 *   because ending the stream was the caller's decision and not something the model detected.
 * - Optional onWord gets every word with start (from "text") and stop (from "end_text") in seconds since
 *   the start of the stream, corrected by delay_in_frames x 80 ms; it fires once per word, when the word
 *   is closed by "end_text", or with the start time only if the turn ends first.
 *
 * Nothing in here throws into the caller: failures go to onError exactly once and close the session.
 */

export interface SttStreamCallbacks {
  onPartial(text: string): void
  onFinal(text: string): void
  onTurnEnd?(): void
  onError(error: Error): void
  onWord?(segment: TimedSegment): void
}

export interface SttStreamSetup {
  url: string
  apiKey: string
  WebSocket: WebSocketConstructorLike | undefined
  logger: Logger
  /** Rate of the PCM the caller will write. */
  sampleRate: number
  /** One of Gradium's languages, or "any". */
  language: string
  delayInFrames: number
  keywords: readonly string[]
  turn: { horizonSeconds: number; threshold: number; steps: number }
  connectTimeoutMs: number
  endTimeoutMs: number
  flushTimeoutMs: number
}

const SOCKET_OPEN = 1
/** 1000: normal closure. 1005: closed without a code. */
const NORMAL_CLOSE: ReadonlySet<number> = new Set([1000, 1005])
/** Upper bound for audio waiting to leave this process (about 3 minutes of 24 kHz speech as base64). */
const MAX_WAITING_CHARS = 12 * 1024 * 1024
const ACTION = 'live transcription'

type Timer = ReturnType<typeof setTimeout>

const ignore = (): void => undefined

function isPlausibleRate(rate: number): boolean {
  return Number.isInteger(rate) && rate >= 4000 && rate <= 192_000
}

/** Rates the socket knows are sent as they are; everything else is resampled. */
export function wireSampleRate(rate: number): number {
  return (PCM_SAMPLE_RATES as readonly number[]).includes(rate) ? rate : STREAM_FALLBACK_RATE
}

/** The model's probability that the speaker stays silent, for the horizon closest to the wanted one. */
function silenceProbability(vad: readonly { horizon_s: number; inactivity_prob: number }[], horizonSeconds: number): number | undefined {
  let best: { horizon_s: number; inactivity_prob: number } | undefined
  for (const entry of vad) {
    const closer = best === undefined || Math.abs(entry.horizon_s - horizonSeconds) <= Math.abs(best.horizon_s - horizonSeconds)
    if (closer) best = entry
  }
  return best?.inactivity_prob
}

export class GradiumSttSession implements SttStream {
  private socket: WebSocketLike | undefined
  private connection: 'connecting' | 'open' | 'closed' = 'connecting'
  private inputEnded = false
  private readonly waiting: string[] = []
  private waitingChars = 0
  private readonly wireRate: number
  private readonly framer: PcmFramer
  private readonly words: SegmentCollector
  /** The last word that has not been handed to onWord yet. */
  private openWord: TimedSegment | undefined
  private quietSteps = 0
  private lastFlushId = 0
  private pendingFlush: number | undefined
  private connectTimer: Timer | undefined
  private flushTimer: Timer | undefined
  private endTimer: Timer | undefined
  private ended: Promise<void> | undefined
  private resolveEnded: (() => void) | undefined

  constructor(
    private readonly setup: SttStreamSetup,
    private readonly callbacks: SttStreamCallbacks,
  ) {
    this.words = new SegmentCollector(setup.delayInFrames)
    this.wireRate = wireSampleRate(setup.sampleRate)
    this.framer = new PcmFramer(isPlausibleRate(setup.sampleRate) ? setup.sampleRate : this.wireRate, this.wireRate, STREAM_FRAME_MS)
    const problem = this.connect()
    // Reported after the caller has received the stream object, like every later failure.
    if (problem !== undefined) queueMicrotask(() => this.fail(problem))
  }

  write(pcm16: Uint8Array): void {
    if (this.isClosed() || this.inputEnded) return
    try {
      for (const frame of this.framer.push(pcm16)) this.sendAudio(frame)
    } catch (error) {
      this.fail(new GradiumError('invalid_input', 'An audio chunk could not be processed', { cause: error }))
    }
  }

  end(): Promise<void> {
    if (this.ended !== undefined) return this.ended
    if (this.isClosed()) {
      this.ended = Promise.resolve()
      return this.ended
    }
    this.ended = new Promise<void>((resolve) => {
      this.resolveEnded = resolve
    })
    const rest = this.framer.drain()
    if (rest !== undefined) this.sendAudio(rest)
    this.inputEnded = true
    this.send({ type: 'end_of_stream' })
    if (!this.isClosed()) {
      this.endTimer = setTimeout(() => {
        this.setup.logger.warn('gradium.stt.stream_end_timeout', {})
        this.finishStream()
      }, this.setup.endTimeoutMs)
    }
    return this.ended
  }

  close(): void {
    this.teardown()
  }

  // ---- connection ------------------------------------------------------------------------------

  private connect(): GradiumError | undefined {
    const { setup } = this
    if (!isPlausibleRate(setup.sampleRate)) return new GradiumError('invalid_input', 'The sample rate of the audio stream is not usable')
    if (setup.WebSocket === undefined) return new GradiumError('network', 'This runtime has no WebSocket implementation')
    try {
      // The key travels in the handshake header only; it is not part of the URL.
      this.socket = new setup.WebSocket(setup.url, { headers: { [API_KEY_HEADER]: setup.apiKey } })
    } catch (error) {
      return new GradiumError('network', 'The connection to Gradium could not be opened', { cause: error })
    }
    this.socket.onopen = () => this.handleOpen()
    this.socket.onmessage = (event) => this.handleMessage(event.data)
    this.socket.onerror = () => this.fail(new GradiumError('network', 'The Gradium live transcription connection failed'))
    this.socket.onclose = (event) => this.handleClose(event)
    this.connectTimer = setTimeout(
      () => this.fail(new GradiumError('timeout', 'The Gradium live transcription connection did not open in time')),
      setup.connectTimeoutMs,
    )
    return undefined
  }

  private isClosed(): boolean {
    return this.connection === 'closed'
  }

  private setupMessage(): Record<string, string> {
    const { setup } = this
    const config: Record<string, unknown> = { language: setup.language, delay_in_frames: setup.delayInFrames }
    if (setup.keywords.length > 0) config.keywords = { words: [...setup.keywords], boost: 3 }
    return {
      type: 'setup',
      model_name: 'default',
      input_format: `pcm_${this.wireRate}`,
      // Sent as a JSON string, which is what Gradium's own SDK does; the server takes an object as well.
      json_config: JSON.stringify(config),
    }
  }

  private handleOpen(): void {
    if (this.connection !== 'connecting') return
    this.connection = 'open'
    clearTimeout(this.connectTimer)
    this.transmit(JSON.stringify(this.setupMessage()))
    for (const text of this.waiting.splice(0)) this.transmit(text)
    this.waitingChars = 0
  }

  private handleClose(event: { code?: number; reason?: string }): void {
    if (this.isClosed()) return
    const code = typeof event.code === 'number' ? event.code : undefined
    if (this.inputEnded && (code === undefined || NORMAL_CLOSE.has(code))) {
      this.finishStream()
      return
    }
    const reason = typeof event.reason === 'string' ? event.reason : undefined
    this.fail(errorFromSocketClose(code, reason, ACTION, [this.setup.apiKey]))
  }

  private send(message: Record<string, unknown>): void {
    if (this.isClosed()) return
    const text = JSON.stringify(message)
    if (this.connection === 'open') {
      this.transmit(text)
      return
    }
    this.waitingChars += text.length
    if (this.waitingChars > MAX_WAITING_CHARS) {
      this.fail(new GradiumError('network', 'Too much audio was written before the Gradium connection opened'))
      return
    }
    this.waiting.push(text)
  }

  private transmit(text: string): void {
    const socket = this.socket
    if (socket === undefined || this.isClosed()) return
    if ((socket.bufferedAmount ?? 0) > MAX_WAITING_CHARS) {
      this.fail(new GradiumError('network', 'The Gradium connection cannot keep up with the audio'))
      return
    }
    try {
      socket.send(text)
    } catch (error) {
      this.fail(new GradiumError('network', 'Sending audio to Gradium failed', { cause: error }))
    }
  }

  private sendAudio(frame: Uint8Array): void {
    this.send({ type: 'audio', audio: toBase64(frame) })
  }

  // ---- messages from Gradium -------------------------------------------------------------------

  private handleMessage(data: unknown): void {
    if (this.isClosed() || typeof data !== 'string') return
    let value: unknown
    try {
      value = JSON.parse(data)
    } catch {
      return
    }
    const message = parseSpeechToTextMessage(value)
    if (message !== undefined) this.dispatch(message)
  }

  private dispatch(message: SpeechToTextMessage): void {
    switch (message.type) {
      case 'ready':
        this.setup.logger.info('gradium.stt.stream_ready', {
          requestId: message.request_id,
          residency: message.residency,
          sampleRate: this.wireRate,
          resampled: this.wireRate !== this.setup.sampleRate,
        })
        return
      case 'text':
        this.addWord(message.text, message.start_s)
        return
      case 'step':
        this.observeSilence(message.vad)
        return
      case 'flushed':
        if (this.pendingFlush !== undefined && message.flush_id === this.pendingFlush) this.finishTurn()
        return
      case 'end_of_stream':
        if (this.inputEnded) this.finishStream()
        else this.endedByServer()
        return
      case 'error':
        this.fail(errorFromProviderMessage(message.message, message.code, ACTION, [this.setup.apiKey]))
        return
      case 'end_text':
        this.closeWord(message.stop_s)
        return
    }
  }

  private addWord(text: string, startSeconds: number | undefined): void {
    const segment = this.words.text(text, startSeconds)
    if (segment === undefined) return
    this.emitOpenWord()
    this.openWord = segment
    const soFar = joinWords(this.words.words())
    this.notify('onPartial', () => this.callbacks.onPartial(soFar))
  }

  private closeWord(stopSeconds: number | undefined): void {
    this.words.endText(stopSeconds)
    this.emitOpenWord()
  }

  /** Hands the pending word to onWord once, with whatever times are known by now. */
  private emitOpenWord(): void {
    const segment = this.openWord
    this.openWord = undefined
    if (segment === undefined || this.callbacks.onWord === undefined || this.isClosed()) return
    const copy: TimedSegment = { ...segment }
    this.notify('onWord', () => this.callbacks.onWord?.(copy))
  }

  private observeSilence(vad: readonly { horizon_s: number; inactivity_prob: number }[]): void {
    const { turn } = this.setup
    const probability = silenceProbability(vad, turn.horizonSeconds)
    this.quietSteps = probability !== undefined && probability > turn.threshold ? this.quietSteps + 1 : 0
    const turnOver = this.quietSteps >= turn.steps && this.words.words().length > 0
    if (!turnOver || this.pendingFlush !== undefined || this.inputEnded) return
    this.lastFlushId += 1
    this.pendingFlush = this.lastFlushId
    // The recogniser lags behind the audio; flush makes it hand over the last words of the turn now.
    this.send({ type: 'flush', flush_id: this.pendingFlush })
    if (this.isClosed()) return
    // If the confirmation gets lost, the turn still ends, with the words that have arrived.
    this.flushTimer = setTimeout(() => this.finishTurn(), this.setup.flushTimeoutMs)
  }

  private finishTurn(): void {
    if (this.isClosed()) return
    clearTimeout(this.flushTimer)
    this.pendingFlush = undefined
    this.quietSteps = 0
    this.emitOpenWord()
    const text = joinWords(this.words.words())
    this.words.clear()
    if (text !== '') this.notify('onFinal', () => this.callbacks.onFinal(text))
    if (!this.isClosed()) this.notify('onTurnEnd', () => this.callbacks.onTurnEnd?.())
  }

  private handOverRest(): void {
    this.emitOpenWord()
    const text = joinWords(this.words.words())
    this.words.clear()
    if (text !== '') this.notify('onFinal', () => this.callbacks.onFinal(text))
  }

  /** Regular end: hand over what is left and close. */
  private finishStream(): void {
    if (this.isClosed()) return
    this.handOverRest()
    this.teardown()
  }

  /** The server stopped although we were still sending (e.g. session limit): the caller has to know. */
  private endedByServer(): void {
    this.handOverRest()
    this.fail(new GradiumError('server', 'Gradium ended the live transcription session', { retryable: true }))
  }

  // ---- ending ----------------------------------------------------------------------------------

  private fail(error: GradiumError): void {
    if (this.isClosed()) return
    this.teardown()
    this.setup.logger.warn('gradium.stt.stream_failed', { kind: error.kind, code: error.code })
    this.notify('onError', () => this.callbacks.onError(error))
  }

  /** Idempotent. After this, no callback fires and nothing is sent. */
  private teardown(): void {
    if (this.isClosed()) return
    this.connection = 'closed'
    clearTimeout(this.connectTimer)
    clearTimeout(this.flushTimer)
    clearTimeout(this.endTimer)
    this.waiting.length = 0
    this.waitingChars = 0
    this.words.clear()
    this.openWord = undefined
    const socket = this.socket
    if (socket !== undefined) {
      socket.onopen = null
      socket.onmessage = null
      socket.onclose = null
      // A socket we walk away from may still report an error; nobody is listening any more.
      socket.onerror = ignore
      try {
        if (socket.readyState <= SOCKET_OPEN) socket.close(1000)
      } catch {
        // Already gone.
      }
    }
    this.resolveEnded?.()
  }

  /** A callback that throws must not take the session down with it. */
  private notify(callback: string, call: () => void): void {
    try {
      call()
    } catch {
      this.setup.logger.warn('gradium.stt.callback_failed', { callback })
    }
  }
}
