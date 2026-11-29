import type { HandoverAudioOptions } from './handoverAudio'

const rate = 24_000
const contentType = 'audio/l16;rate=24000;channels=1'
const maxFrames = 8
const interval = 100

/** Duplex audio for an authenticated guest and staff call. Each HTTPS POST swaps a short packet with the other participant. */
export async function connectHttpsAudio(options: HandoverAudioOptions) {
  const url = new URL(options.endpoint, location.href)
  if (url.origin !== location.origin || !url.pathname.endsWith('/signal'))
    throw Error('Invalid audio endpoint')
  url.pathname = url.pathname.slice(0, -'/signal'.length) + '/audio'
  const inputContext = options.audioContext
  if (!inputContext || inputContext.state !== 'running' || inputContext.sampleRate !== rate)
    throw Error('Open the call microphone first')
  const context: AudioContext = inputContext
  options.signal?.throwIfAborted()
  const connection = crypto.randomUUID()
  const capture = new AudioWorkletNode(context, 'arbio-call-microphone')
  const source = context.createMediaStreamSource(options.stream)
  const silent = context.createGain()
  silent.gain.value = 0
  source.connect(capture).connect(silent).connect(context.destination)
  const remote = context.createMediaStreamDestination()
  const playing = new Set<AudioBufferSourceNode>()
  const controller = new AbortController()
  const outgoing: Float32Array[] = []
  let sequence = 0,
    cursor = 0,
    stream = '',
    nextPlayback = 0,
    failures = 0
  let active = true,
    connected = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const send = options.fetch ?? fetch
  options.onRemoteStream(remote.stream)
  options.onState?.('connecting')
  capture.port.onmessage = ({ data }) => {
    if (!(data instanceof Float32Array) || !active || !connected) return
    outgoing.push(data)
    if (outgoing.length > maxFrames) outgoing.shift()
  }
  function discardBufferedAudio() {
    outgoing.length = 0
    nextPlayback = 0
    for (const node of playing) {
      node.stop()
      node.disconnect()
    }
    playing.clear()
  }
  function metadata() {
    return {
      'content-type': contentType,
      'x-requested-with': 'backoffice',
      'x-audio-connection': connection,
      'x-audio-sequence': String(sequence),
      'x-audio-cursor': String(cursor),
      'x-audio-stream': stream,
    }
  }
  function close(state: 'closed' | 'failed' = 'closed') {
    if (!active) return
    active = false
    controller.abort()
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', leave)
    window.removeEventListener('pagehide', leave)
    context.removeEventListener('statechange', checkAudio)
    capture.port.close()
    capture.disconnect()
    source.disconnect()
    silent.disconnect()
    discardBufferedAudio()
    remote.stream.getTracks().forEach((track) => track.stop())
    const finish = new URL(url)
    finish.searchParams.set('leave', '1')
    void send(finish.href, {
      method: 'POST',
      headers: metadata(),
      body: new ArrayBuffer(0),
      credentials: 'same-origin',
      redirect: 'error',
      keepalive: true,
    }).catch(() => {})
    options.onState?.(state)
  }
  function leave() {
    close()
  }
  function checkAudio() {
    if (context.state !== 'running') close('failed')
  }
  function encode() {
    const frames = outgoing.splice(0)
    const packet = new ArrayBuffer(frames.reduce((size, frame) => size + frame.length, 0) * 2)
    const wire = new DataView(packet)
    let offset = 0
    for (const frame of frames)
      for (const sample of frame) {
        wire.setInt16(offset, Math.round(Math.max(-1, Math.min(1, sample)) * 32767))
        offset += 2
      }
    return packet
  }
  function play(packet: ArrayBuffer) {
    if (
      !packet.byteLength ||
      packet.byteLength % 2 ||
      packet.byteLength > 8 * 15_360 ||
      context.state !== 'running'
    )
      return
    const samples = packet.byteLength / 2,
      wire = new DataView(packet)
    const audio = context.createBuffer(1, samples, rate),
      channel = audio.getChannelData(0)
    for (let i = 0; i < samples; i++) channel[i] = wire.getInt16(i * 2) / 32768
    if (nextPlayback - context.currentTime > 0.55) return
    const node = context.createBufferSource()
    node.buffer = audio
    node.connect(remote)
    playing.add(node)
    node.onended = () => {
      playing.delete(node)
      node.disconnect()
    }
    const at = Math.max(nextPlayback, context.currentTime + 0.025)
    node.start(at)
    nextPlayback = at + audio.duration
  }
  async function tick() {
    if (!active) return
    const at = performance.now()
    sequence++
    try {
      const response = await send(url.href, {
        method: 'POST',
        headers: metadata(),
        body: encode(),
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(2500)]),
      })
      if (!active) return
      if ([400, 401, 403, 404, 409, 410, 413, 415].includes(response.status)) {
        close('failed')
        if ([401, 403, 404, 409, 410].includes(response.status)) options.onAccessLost?.()
        return
      }
      if (!response.ok) throw Error('Audio exchange failed')
      if (response.headers.get('x-audio-finish') === '1') {
        try {
          const flushed = await options.flushRemoteTurns?.()
          if (flushed) {
            const done = new URL(url)
            done.searchParams.set('flushed', '1')
            await send(done.href, {
              method: 'POST',
              headers: metadata(),
              body: new ArrayBuffer(0),
              credentials: 'same-origin',
              redirect: 'error',
              signal: AbortSignal.timeout(4000),
            })
          }
        } finally {
          close()
        }
        return
      }
      const packet = await response.arrayBuffer()
      if (!active) return
      const ready = response.headers.get('x-audio-peer') === '1'
      if (ready !== connected) {
        connected = ready
        options.onState?.(ready ? 'connected' : 'disconnected')
      }
      const nextStream = response.headers.get('x-audio-stream') ?? ''
      if (stream !== nextStream) {
        discardBufferedAudio()
        cursor = 0
        stream = nextStream
      }
      const next = Number(response.headers.get('x-audio-cursor'))
      if (next > cursor) {
        play(packet)
        cursor = next
      }
      failures = 0
    } catch {
      if (!active) return
      if (connected) {
        discardBufferedAudio()
        connected = false
        options.onState?.('disconnected')
      }
      if (++failures >= 7) {
        close('failed')
        return
      }
    }
    if (active) timer = setTimeout(() => void tick(), Math.max(30, interval - (performance.now() - at)))
  }
  options.signal?.addEventListener('abort', leave, { once: true })
  window.addEventListener('pagehide', leave)
  context.addEventListener('statechange', checkAudio)
  checkAudio()
  void tick()
  return { close: leave }
}
