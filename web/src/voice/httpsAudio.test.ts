import { expect, it, vi } from 'vitest'
import { connectHttpsAudio } from './httpsAudio'

it('drops buffered audio before first contact and when the remote participant changes', async () => {
  const local = new URL('https://desk.test')
  const capture = { onmessage: (_event: { data: Float32Array }) => {}, close: vi.fn() }
  const tone = () => capture.onmessage({ data: new Float32Array([0.25, -0.25]) })
  const remoteTrack = { stop: vi.fn() }
  const source = { stop: vi.fn(), start: vi.fn(), disconnect: vi.fn(), connect: vi.fn() }
  const context = Object.assign(new EventTarget(), {
    sampleRate: 24_000, state: 'running', currentTime: 1,
    createMediaStreamSource: () => ({ connect: (node: unknown) => node, disconnect: vi.fn() }),
    createGain: () => ({ gain: {}, connect: vi.fn(), disconnect: vi.fn() }),
    createMediaStreamDestination: () => ({ stream: { getTracks: () => [remoteTrack] } }),
    createBuffer: (_channels: number, samples: number, rate: number) => ({
      duration: samples / rate, getChannelData: () => new Float32Array(samples),
    }),
    createBufferSource: () => source,
  })
  vi.stubGlobal('location', local)
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('AudioWorkletNode', class {
    port = capture
    connect(node: unknown) { return node }
    disconnect() {}
  })
  const exchanges: { bytes: number; stream: string; respond(response: Response): void }[] = []
  const fetcher: typeof fetch = async (url, options) => {
    if (new URL(String(url)).searchParams.has('leave')) return new Response(null, { status: 204 })
    const headers = new Headers(options?.headers)
    return new Promise<Response>(respond => exchanges.push({
      bytes: (options?.body as ArrayBuffer).byteLength, stream: headers.get('x-audio-stream')!, respond,
    }))
  }
  const reply = (stream: string, bytes?: ArrayBuffer) => new Response(bytes, { headers: {
    'x-audio-peer': stream ? '1' : '0', 'x-audio-stream': stream, 'x-audio-cursor': bytes ? '1' : '0',
  } })
  const abort = new AbortController()
  const onAccessLost = vi.fn()
  vi.useFakeTimers()
  try {
    await connectHttpsAudio({
      role: 'guest', endpoint: '/case/call/signal', stream: {} as MediaStream,
      audioContext: context as unknown as AudioContext, signal: abort.signal, fetch: fetcher, onRemoteStream: () => {}, onAccessLost,
    })
    tone()
    exchanges[0].respond(reply(''))
    await vi.advanceTimersByTimeAsync(100)
    expect(exchanges).toHaveLength(2)
    expect(exchanges[1].bytes).toBe(0)
    exchanges[1].respond(reply('first', new ArrayBuffer(4)))
    await vi.advanceTimersByTimeAsync(0)
    expect(source.start).toHaveBeenCalledOnce()
    tone()
    await vi.advanceTimersByTimeAsync(100)
    expect(exchanges).toHaveLength(3)
    expect(exchanges[2]).toMatchObject({ bytes: 4, stream: 'first' })
    tone() // Captured while the old peer's last exchange was in flight.
    exchanges[2].respond(reply('second'))
    await vi.advanceTimersByTimeAsync(100)
    expect(exchanges).toHaveLength(4)
    expect(exchanges[3]).toMatchObject({ bytes: 0, stream: 'second' })
    expect(source.stop).toHaveBeenCalledOnce()
    exchanges[3].respond(new Response(null, { status: 409 }))
    await vi.advanceTimersByTimeAsync(0)
    expect(onAccessLost).toHaveBeenCalledOnce()
    expect(remoteTrack.stop).toHaveBeenCalledOnce()
    expect(capture.close).toHaveBeenCalledOnce()
  } finally {
    abort.abort()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
