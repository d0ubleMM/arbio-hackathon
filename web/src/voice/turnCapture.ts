const RATE = 24_000
const FRAME_MS = 40

export interface CaptureInterval { from: number; until: number }
export interface CaptureClock { server: number; sent: number; received: number }

/** The server stamped its reply somewhere between these two monotonically measured instants. */
export function captureClock(server: unknown, sent: number): CaptureClock | undefined {
  const received = performance.now()
  if (typeof server !== 'number' || !Number.isSafeInteger(server) || server <= 0 ||
      received < sent || received - sent > 2000) return
  return { server, sent, received }
}

export function serverCaptureInterval(clock: CaptureClock | undefined, local: CaptureInterval | undefined): CaptureInterval | undefined {
  if (!clock || !local || !Number.isFinite(local.from) || !Number.isFinite(local.until) ||
      local.until < local.from || performance.now() - clock.received > 30_000) return
  // Include one millisecond for the resolution of the server clock.
  return { from: Math.floor(clock.server + local.from - clock.received - 1),
    until: Math.ceil(clock.server + local.until - clock.sent + 1) }
}

/** Map graph sample positions to this tab's monotonic clock at receipt, discounting message-port delay. */
export function audioCaptureInterval(context: AudioContext, startFrame: unknown, samples: number, track: MediaStreamTrack): CaptureInterval | undefined {
  if (typeof startFrame !== 'number' || !Number.isSafeInteger(startFrame) || startFrame < 0 ||
      context.state !== 'running' || !samples) return
  const reading = performance.now()
  const from = reading + (startFrame / context.sampleRate - context.currentTime) * 1000
  const until = from + samples * 1000 / context.sampleRate
  const quantum = 128_000 / context.sampleRate + 1
  if (until > reading + quantum || reading - until > 500) return
  const device = track.getSettings?.() as (MediaTrackSettings & { latency?: number }) | undefined
  const latency = device?.latency
  if (latency !== undefined && (!Number.isFinite(latency) || latency < 0 || latency > 1)) return
  return { from: from - quantum - (latency ?? 0.02) * 1000, until: until + quantum }
}

function pcmWave(frames: Float32Array[], sampleRate: number) {
  const count = frames.reduce((size, frame) => size + frame.length, 0)
  const data = new ArrayBuffer(44 + count * 2)
  const header = new DataView(data)
  const ascii = (offset: number, label: string) => {
    for (let i = 0; i < label.length; i++) header.setUint8(offset + i, label.charCodeAt(i))
  }
  ascii(0, 'RIFF'); header.setUint32(4, 36 + count * 2, true)
  ascii(8, 'WAVE'); ascii(12, 'fmt '); header.setUint32(16, 16, true)
  header.setUint16(20, 1, true); header.setUint16(22, 1, true); header.setUint32(24, sampleRate, true)
  header.setUint32(28, sampleRate * 2, true); header.setUint16(32, 2, true); header.setUint16(34, 16, true)
  ascii(36, 'data'); header.setUint32(40, count * 2, true)
  let offset = 44
  for (const frame of frames) {
    for (const value of frame) {
      const sample = Math.max(-1, Math.min(1, value))
      header.setInt16(offset, Math.round(sample * (sample < 0 ? 32768 : 32767)), true)
      offset += 2
    }
  }
  return new Blob([data], { type: 'audio/wav' })
}

/** A short pre-roll preserves initial consonants. A click or a permission prompt does not create a turn. */
export class VoiceSegments {
  private before: { frame: Float32Array; loud: boolean; interval?: CaptureInterval }[] = []
  private active: Float32Array[] | null = null
  private speech = 0
  private silence = 0
  private floor = 0.003

  private spoken?: CaptureInterval
  private timingComplete = true

  constructor(private readonly emit: (blob: Blob, spoken?: CaptureInterval) => void, private readonly rate = RATE, private readonly speechStarted?: () => void) {}

  private includeSpeech(interval?: CaptureInterval) {
    if (!interval) this.timingComplete = false
    else if (!this.spoken) this.spoken = { ...interval }
    else {
      this.spoken.from = Math.min(this.spoken.from, interval.from)
      this.spoken.until = Math.max(this.spoken.until, interval.until)
    }
  }

  push(frame: Float32Array, interval?: CaptureInterval) {
    let square = 0
    for (const sample of frame) square += sample * sample
    const rms = Math.sqrt(square / Math.max(1, frame.length))
    const loud = rms > Math.max(0.009, this.floor * 3)
    if (!loud && !this.active) this.floor = Math.max(0.001, Math.min(0.015, this.floor * 0.96 + rms * 0.04))
    if (this.active === null) {
      this.before.push({ frame, loud, interval })
      if (this.before.length > 7) this.before.shift()
      this.speech = loud ? this.speech + 1 : 0
      if (this.speech >= 3) {
        this.speechStarted?.()
        this.active = this.before.map(part => part.frame)
        for (const part of this.before) if (part.loud) this.includeSpeech(part.interval)
        this.before = []
      }
      return
    }
    if (loud) this.includeSpeech(interval)
    this.active.push(frame)
    this.silence = loud ? 0 : this.silence + 1
    if (this.silence * FRAME_MS >= 640 || this.active.length * FRAME_MS >= 20_000) this.flush()
  }

  flush() {
    if (this.active?.length) this.emit(pcmWave(this.active, this.rate), this.timingComplete ? this.spoken : undefined)
    this.discard()
  }

  discard() {
    this.spoken = undefined
    this.timingComplete = true
    this.active = null
    this.before = []
    this.speech = 0
    this.silence = 0
  }
}

interface StaffCallView { callId?: string; ownerId?: string; ownsCall?: boolean }

/** A permission gesture belongs to this staff session, even when a second tab replaces the login cookie. */
export function staffMicrophoneSeat(view?: StaffCallView) {
  if (!view?.ownsCall || !view.callId || !view.ownerId) return
  const { callId, ownerId } = view
  return { ownerId, current: (v?: StaffCallView) => v?.ownsCall === true && v.callId === callId && v.ownerId === ownerId }
}

export interface CallMicrophone {
  context: AudioContext
  stream: MediaStream
  stop(flush: boolean): Promise<void>
}

/** Call from a user gesture. The caller owns the microphone and both peer and transcript use this same stream. */
export async function openCallMicrophone(
  onTurn: (blob: Blob, consentRevision?: string, spoken?: CaptureInterval) => void,
  onLost: () => void,
  onSpeechStarted?: () => void,
  captureAllowed = () => true,
  openingSignal?: AbortSignal,
  consentRevision?: () => string | undefined,
): Promise<CallMicrophone> {
  openingSignal?.throwIfAborted()
  const context = new AudioContext({ sampleRate: RATE })
  let stream: MediaStream | undefined
  let source: MediaStreamAudioSourceNode | undefined
  let node: AudioWorkletNode | undefined
  const cancelOpening = () => {
    stream?.getTracks().forEach(t => t.stop())
    void context.close().catch(() => {})
  }
  openingSignal?.addEventListener('abort', cancelOpening, {once: true})
  try {
    // Resume in the gesture's call stack (especially important on iOS).
    const resumed = context.resume()
    void resumed.catch(() => {})
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })
    openingSignal?.throwIfAborted()
    await resumed
    openingSignal?.throwIfAborted()
    await context.audioWorklet.addModule(new URL('./turnCapture.worklet.js?no-inline', import.meta.url).href)
    openingSignal?.throwIfAborted()
    if (context.sampleRate !== RATE) throw new Error('Microphone sample rate unavailable')
    let revision = consentRevision?.()
    const segments = new VoiceSegments((blob, spoken) => onTurn(blob, revision, spoken), context.sampleRate, onSpeechStarted)
    function mayCapture() {
      const current = consentRevision?.()
      if (current !== revision) {
        segments.discard()
        revision = current
        node?.port.postMessage({type: 'consent', revision: current ?? null})
      }
      return captureAllowed()
    }
    source = context.createMediaStreamSource(stream)
    node = new AudioWorkletNode(context, 'arbio-call-microphone')
    const silent = context.createGain()
    silent.gain.value = 0
    source.connect(node).connect(silent).connect(context.destination)
    const worklet = node
    if (revision) worklet.port.postMessage({type: 'consent', revision})
    let done: (() => void) | undefined
    let stopping: Promise<void> | undefined
    let accepting = true
    worklet.port.onmessage = event => {
      if (event.data === 'flushed') done?.()
      else if (accepting) {
        const frame = event.data instanceof Float32Array ? event.data : event.data?.frame
        if (frame instanceof Float32Array && mayCapture() && (event.data?.revision ?? undefined) === revision)
          segments.push(frame, revision ? audioCaptureInterval(context, event.data.startFrame, frame.length, track) : undefined)
        else segments.discard()
      }
    }
    const microphone = stream
    const track = microphone.getAudioTracks()[0]
    const discardInterruptedSpeech = () => {
      if (context.state !== 'running') segments.discard()
    }
    context.addEventListener('statechange', discardInterruptedSpeech)
    track.addEventListener('ended', onLost)
    worklet.addEventListener('processorerror', onLost)
    return {
      stream: microphone, context,
      stop(flush) {
        if (stopping) return stopping
        stopping = (async () => {
          accepting = flush
          context.removeEventListener('statechange', discardInterruptedSpeech)
          track.removeEventListener('ended', onLost)
          worklet.removeEventListener('processorerror', onLost)
          microphone.getTracks().forEach(t => t.stop())
          source?.disconnect()
          if (flush) {
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, 200)
              done = () => { clearTimeout(timer); resolve() }
              worklet.port.postMessage('flush')
            })
            if (mayCapture()) segments.flush()
            else segments.discard()
          }
          accepting = false
          worklet.port.close()
          worklet.disconnect()
          silent.disconnect()
          await context.close().catch(() => {})
        })()
        return stopping
      },
    }
  } catch (error) {
    stream?.getTracks().forEach(track => track.stop())
    source?.disconnect()
    node?.disconnect()
    await context.close().catch(() => {})
    throw error
  } finally {
    openingSignal?.removeEventListener('abort', cancelOpening)
  }
}
