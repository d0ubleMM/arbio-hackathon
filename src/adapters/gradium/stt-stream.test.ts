import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SttStream } from '@core/contracts'
import { GradiumError } from './errors'
import { createGradiumSpeechToText, type GradiumStreamOptions } from './stt'
import type { TimedSegment } from './timing'
import { FakeSocket, fakeDeps, fakeSocketClass, recordingLogger } from './testing'

const KEY = 'gsk_stream_key_abcdef0123'

interface Recorded {
  partials: string[]
  finals: string[]
  turnEnds: number
  errors: Error[]
  words: TimedSegment[]
}

function open(
  options: { sampleRate?: number; languageHint?: string; delayInFrames?: number } = {},
): { stream: SttStream; socket: FakeSocket; seen: Recorded; logger: ReturnType<typeof recordingLogger> } {
  const { WebSocket, sockets } = fakeSocketClass()
  const logger = recordingLogger()
  const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(logger), {
    WebSocket,
    fetch: () => Promise.reject(new Error('no fetch in stream tests')),
    ...(options.delayInFrames === undefined ? {} : { delayInFrames: options.delayInFrames }),
  })
  const seen: Recorded = { partials: [], finals: [], turnEnds: 0, errors: [], words: [] }
  const streamOptions: GradiumStreamOptions = {
    sampleRate: options.sampleRate ?? 16000,
    onPartial: (text) => seen.partials.push(text),
    onFinal: (text) => seen.finals.push(text),
    onTurnEnd: () => {
      seen.turnEnds += 1
    },
    onError: (error) => seen.errors.push(error),
    onWord: (segment) => seen.words.push(segment),
    ...(options.languageHint === undefined ? {} : { languageHint: options.languageHint }),
  }
  const stream = stt.openStream(streamOptions)
  const socket = sockets[0]
  if (socket === undefined) throw new Error('no socket opened')
  return { stream, socket, seen, logger }
}

const quiet = { type: 'step', vad: [{ horizon_s: 0.5, inactivity_prob: 0.95 }, { horizon_s: 2, inactivity_prob: 0.9 }, { horizon_s: 3, inactivity_prob: 0.8 }] }
const speaking = { type: 'step', vad: [{ horizon_s: 0.5, inactivity_prob: 0.2 }, { horizon_s: 2, inactivity_prob: 0.1 }, { horizon_s: 3, inactivity_prob: 0.05 }] }

afterEach(() => {
  vi.useRealTimers()
})

describe('Gradium live transcription', () => {
  it('authenticates in the handshake header and sends setup with delay_in_frames first', () => {
    const { socket, stream } = open({ sampleRate: 16000, languageHint: 'de-AT', delayInFrames: 20 })
    expect(socket.url).toBe('wss://api.gradium.ai/api/speech/asr')
    expect(socket.url).not.toContain(KEY)
    expect(socket.init.headers['x-api-key']).toBe(KEY)

    // Written before the socket opened: queued, then sent after setup.
    stream.write(new Uint8Array(2560))
    expect(socket.sent).toHaveLength(0)
    socket.open()
    const [setup, audio] = socket.messages()
    expect(setup).toMatchObject({ type: 'setup', model_name: 'default', input_format: 'pcm_16000' })
    expect(JSON.parse(String(setup?.json_config))).toEqual({ language: 'de', delay_in_frames: 20 })
    expect(audio?.type).toBe('audio')
    stream.close()
  })

  it('cuts written audio into 80 ms frames, whatever the chunk sizes', () => {
    const { socket, stream } = open({ sampleRate: 16000 })
    socket.open()
    // 80 ms at 16 kHz = 1280 samples = 2560 bytes; write 1.5 frames, then an odd byte count.
    stream.write(new Uint8Array(3840))
    stream.write(new Uint8Array(1281))
    const audio = socket.messages().filter((message) => message.type === 'audio')
    expect(audio).toHaveLength(2)
    for (const message of audio) expect(Buffer.from(String(message.audio), 'base64').byteLength).toBe(2560)
    stream.close()
  })

  it('resamples a rate the socket does not know to 24 kHz', () => {
    const { socket, stream } = open({ sampleRate: 32000 })
    socket.open()
    expect(socket.messages()[0]).toMatchObject({ input_format: 'pcm_24000' })
    // 80 ms at 32 kHz in, 80 ms at 24 kHz out (1920 samples).
    stream.write(new Uint8Array(32000 * 2 * 0.08 + 8))
    const audio = socket.messages().filter((message) => message.type === 'audio')
    expect(audio).toHaveLength(1)
    expect(Buffer.from(String(audio[0]?.audio), 'base64').byteLength).toBe(3840)
    stream.close()
  })

  it('maps text to partials, silence to a flush, and flushed to final plus turn end, with corrected timestamps', () => {
    vi.useFakeTimers()
    const { socket, stream, seen } = open({ delayInFrames: 16 })
    socket.open()
    socket.receive({ type: 'ready', request_id: 'req_9', delay_in_frames: 16 })
    socket.receive({ type: 'text', text: 'Wasser', start_s: 1.48 })
    socket.receive(speaking)
    socket.receive({ type: 'end_text', stop_s: 1.9 })
    socket.receive({ type: 'text', text: 'tropft', start_s: 2.0 })
    expect(seen.partials).toEqual(['Wasser', 'Wasser tropft'])
    expect(seen.finals).toEqual([])

    // Three quiet steps in a row on the 2 s horizon end the turn.
    socket.receive(quiet)
    socket.receive(quiet)
    expect(socket.messages().some((message) => message.type === 'flush')).toBe(false)
    socket.receive(quiet)
    const flush = socket.messages().find((message) => message.type === 'flush')
    expect(flush).toEqual({ type: 'flush', flush_id: 1 })

    socket.receive({ type: 'text', text: 'immer.', start_s: 2.5 })
    socket.receive({ type: 'end_text', stop_s: 2.9 })
    socket.receive({ type: 'flushed', flush_id: 1 })
    expect(seen.finals).toEqual(['Wasser tropft immer.'])
    expect(seen.turnEnds).toBe(1)
    // 16 frames x 80 ms = 1.28 s earlier than reported.
    expect(seen.words).toEqual([
      { text: 'Wasser', startSeconds: 0.2, stopSeconds: 0.62 },
      { text: 'tropft', startSeconds: 0.72 },
      { text: 'immer.', startSeconds: 1.22, stopSeconds: 1.62 },
    ])

    // The next turn starts empty.
    socket.receive({ type: 'text', text: 'Danke', start_s: 4 })
    expect(seen.partials.at(-1)).toBe('Danke')
    expect(seen.errors).toEqual([])
    stream.close()
  })

  it('ends the turn without the confirmation if flushed never arrives', () => {
    vi.useFakeTimers()
    const { socket, stream, seen } = open()
    socket.open()
    socket.receive({ type: 'text', text: 'Hallo', start_s: 2 })
    socket.receive(quiet)
    socket.receive(quiet)
    socket.receive(quiet)
    expect(seen.finals).toEqual([])
    vi.advanceTimersByTime(2_000)
    expect(seen.finals).toEqual(['Hallo'])
    expect(seen.turnEnds).toBe(1)
    stream.close()
  })

  it('does not end a turn on silence before anything was said', () => {
    const { socket, stream, seen } = open()
    socket.open()
    for (let step = 0; step < 10; step += 1) socket.receive(quiet)
    expect(socket.messages().some((message) => message.type === 'flush')).toBe(false)
    expect(seen.turnEnds).toBe(0)
    stream.close()
  })

  it('end() sends end_of_stream, hands over the rest without a turn end, resolves once and is idempotent', async () => {
    const { socket, stream, seen } = open({ sampleRate: 16000 })
    socket.open()
    stream.write(new Uint8Array(1000))
    socket.receive({ type: 'text', text: 'Letzte', start_s: 1.5 })
    const first = stream.end()
    const second = stream.end()
    expect(second).toBe(first)
    const types = socket.messages().map((message) => message.type)
    // The partial frame left in the buffer is sent before end_of_stream.
    expect(types.slice(-2)).toEqual(['audio', 'end_of_stream'])
    stream.write(new Uint8Array(2560))
    expect(socket.messages().filter((message) => message.type === 'end_of_stream')).toHaveLength(1)

    socket.receive({ type: 'text', text: 'Worte', start_s: 1.9 })
    socket.receive({ type: 'end_of_stream' })
    await first
    expect(seen.finals).toEqual(['Letzte Worte'])
    expect(seen.turnEnds).toBe(0)
    expect(seen.errors).toEqual([])
    expect(socket.closeCalls).toBe(1)

    stream.close()
    stream.close()
    await stream.end()
    expect(socket.closeCalls).toBe(1)
  })

  it('a normal close after end() also finishes the stream', async () => {
    const { socket, stream, seen } = open()
    socket.open()
    socket.receive({ type: 'text', text: 'Fertig', start_s: 2 })
    const ended = stream.end()
    socket.serverClose(1000)
    await ended
    expect(seen.finals).toEqual(['Fertig'])
    expect(seen.errors).toEqual([])
  })

  it('end() gives up after the end timeout', async () => {
    vi.useFakeTimers()
    const { socket, stream, logger } = open()
    socket.open()
    const ended = stream.end()
    vi.advanceTimersByTime(10_000)
    await ended
    expect(logger.lines.some((line) => line.message === 'gradium.stt.stream_end_timeout')).toBe(true)
  })

  it('close() is idempotent and silences every later callback', () => {
    const { socket, stream, seen } = open()
    socket.open()
    stream.close()
    stream.close()
    expect(socket.closeCalls).toBe(1)
    socket.receive({ type: 'text', text: 'zu spät', start_s: 3 })
    socket.fail()
    expect(seen.partials).toEqual([])
    expect(seen.errors).toEqual([])
    stream.write(new Uint8Array(2560))
    expect(socket.messages().filter((message) => message.type === 'audio')).toHaveLength(0)
  })

  it('reports a network error once through onError and closes', () => {
    const { socket, seen } = open()
    socket.open()
    socket.fail()
    socket.serverClose(1006)
    expect(seen.errors).toHaveLength(1)
    expect(seen.errors[0]).toBeInstanceOf(GradiumError)
    expect(seen.errors[0]).toMatchObject({ kind: 'network', retryable: true })
  })

  it('maps a provider error message (1008, bad key) without leaking the key', () => {
    const { socket, seen, logger } = open()
    socket.open()
    socket.receive({ type: 'error', message: `API key ${KEY} is revoked or expired`, code: 1008 })
    expect(seen.errors).toHaveLength(1)
    const error = seen.errors[0]
    expect(error).toMatchObject({ kind: 'auth', code: 1008 })
    expect(error instanceof GradiumError ? error.providerMessage : '').not.toContain(KEY)
    expect(error?.message).not.toContain(KEY)
    expect(JSON.stringify(logger.lines)).not.toContain(KEY)
  })

  it('maps an unexpected close while still sending', () => {
    const { socket, seen } = open()
    socket.open()
    socket.serverClose(1011, 'internal')
    expect(seen.errors[0]).toMatchObject({ kind: 'server', code: 1011 })
  })

  it('reports a server end_of_stream before end() as an error after handing over the words', () => {
    const { socket, seen } = open()
    socket.open()
    socket.receive({ type: 'text', text: 'Abgeschnitten', start_s: 2 })
    socket.receive({ type: 'end_of_stream' })
    expect(seen.finals).toEqual(['Abgeschnitten'])
    expect(seen.errors[0]).toMatchObject({ kind: 'server' })
  })

  it('times out a connection that never opens', () => {
    vi.useFakeTimers()
    const { seen } = open()
    vi.advanceTimersByTime(10_000)
    expect(seen.errors[0]).toMatchObject({ kind: 'timeout' })
  })

  it('drops messages that do not match the closed schema', () => {
    const { socket, stream, seen } = open()
    socket.open()
    socket.receive('not json')
    socket.receive({ type: 'text', text: 42 })
    socket.receive({ type: 'log', level: 'warning', message: 'unused json_config keys: x' })
    socket.receive({ type: 'step', vad: 'nope' })
    expect(seen.partials).toEqual([])
    expect(seen.errors).toEqual([])
    stream.close()
  })

  it('a callback that throws does not break the session', () => {
    const { WebSocket, sockets } = fakeSocketClass()
    const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { WebSocket })
    const finals: string[] = []
    const stream = stt.openStream({
      sampleRate: 24000,
      onPartial: () => {
        throw new Error('consumer bug')
      },
      onFinal: (text) => finals.push(text),
      onError: () => undefined,
    })
    const socket = sockets[0]
    socket?.open()
    socket?.receive({ type: 'text', text: 'eins', start_s: 1 })
    socket?.receive({ type: 'text', text: 'zwei', start_s: 1.5 })
    void stream.end()
    socket?.receive({ type: 'end_of_stream' })
    expect(finals).toEqual(['eins zwei'])
  })

  it('reports a socket that cannot be constructed through onError, not by throwing', async () => {
    const errors: Error[] = []
    class Refusing extends FakeSocket {
      constructor(url: string, init: { headers: Record<string, string> }) {
        super(url, init)
        throw new Error('refused')
      }
    }
    const stt = createGradiumSpeechToText({ apiKey: KEY }, fakeDeps(), { WebSocket: Refusing })
    const stream = stt.openStream({ sampleRate: 24000, onPartial: () => undefined, onFinal: () => undefined, onError: (error) => errors.push(error) })
    expect(errors).toEqual([])
    await Promise.resolve()
    expect(errors[0]).toMatchObject({ kind: 'network' })
    stream.write(new Uint8Array(10))
    await stream.end()
  })
})
