import { connectHttpsAudio } from './httpsAudio'
import { audioCaptureInterval, captureClock, serverCaptureInterval, VoiceSegments, type CaptureClock } from './turnCapture'
import { classifyGuestTurn } from '../../../src/shared/human-call-intent'

export type CallCrop = { x: number; y: number; width: number; height: number }
type Options = {
  base: string
  stream: MediaStream
  video: HTMLVideoElement
  crop?: CallCrop
  attempt: string
  output: (type: 'pcm' | 'flush' | 'handover', data?: Float32Array, rate?: number) => void
  status: (text: string) => void
  stopped: () => void
}
function post(path: string, body: unknown, signal?: AbortSignal) {
  return fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal,
    headers: { 'content-type': 'application/json', 'x-requested-with': 'backoffice' },
    body: JSON.stringify(body),
  })
}

/** One WhatsApp leg throughout. The employee and the assistant never feed into the guest transcript source. */
export function whatsAppCallMedia(o: Options) {
  const controller = new AbortController(),
    sig = controller.signal
  const ctx = new AudioContext({ sampleRate: 24000 })
  const sourceTrack = o.stream.getAudioTracks()[0]
  const source = ctx.createMediaStreamSource(new MediaStream([sourceTrack!]))
  const silent = ctx.createGain()
  silent.gain.value = 0
  silent.connect(ctx.destination)
  let phase: 'opening' | 'agent' | 'transfer' | 'team' | 'ended' = 'opening'
  let socket: WebSocket | undefined, input: AudioWorkletNode | undefined, modelMic: AudioWorkletNode | undefined
  let relay: { close: () => void } | undefined, remote: AudioWorkletNode | undefined
  let presence: ReturnType<typeof setInterval> | undefined
  let timer: ReturnType<typeof setInterval> | undefined,
    rate = 24000,
    notes = false,
    connected = false,
    failedTurn = false,
    revision: string | undefined
  let clock: CaptureClock | undefined
  let queue: Promise<void> = Promise.resolve(),
    pending = 0
  let transfer: Promise<void> | undefined,
    finishing: Promise<void> | undefined,
    stopping = false,
    announced = false
  const headers = { 'x-bridge-attempt': o.attempt, 'x-requested-with': 'backoffice' }
  async function readState(path: string) {
    const read = () => fetch(o.base + path, {
      headers,
      cache: 'no-store',
      signal: AbortSignal.any([sig, AbortSignal.timeout(5000)]),
    })
    try {
      const response = await read()
      if (response.status < 500 && response.status !== 429) return response
    } catch {
      sig.throwIfAborted()
    }
    return read()
  }
  const segments = new VoiceSegments((blob, spoken) => {
    if (!notes || !revision || !connected || sig.aborted) return
    if (pending >= 8) {
      failedTurn = true
      return
    }
    pending++
    // Order guest audio at the Mac tab input. Upstream WhatsApp delay is unknown.
    // When the device omits latency, the capture interval includes an uncertainty allowance.
    const captured = serverCaptureInterval(clock, spoken)
    const id = crypto.randomUUID(),
      issued = revision
    queue = queue
      .then(async () => {
        if (!notes || revision !== issued || sig.aborted) return
        for (let i = 0; i < 2; i++) {
          try {
            const r = await fetch(o.base + '/guest/turn', {
              method: 'POST',
              headers: {
                ...headers,
                'content-type': 'audio/wav',
                'x-turn-id': id,
                'x-transcription-revision': issued,
                ...(captured && {
                  'x-turn-capture-from': String(captured.from),
                  'x-turn-capture-until': String(captured.until),
                }),
              },
              body: blob,
              signal: AbortSignal.any([sig, AbortSignal.timeout(12000)]),
            })
            if (r.ok) return
            if (r.status < 500 && r.status !== 429) break
          } catch {
            if (sig.aborted) return
          }
        }
        failedTurn = true
        o.status('Eine Aussage konnte nicht transkribiert werden. Der Desk muss die Folgeaufgabe prüfen.')
      })
      .finally(() => {
        pending--
      })
  })
  function flushModel() {
    clearInterval(timer)
    if (socket) socket.onclose = null
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'end' }))
    socket?.close()
    socket = undefined
    modelMic?.disconnect()
    if (modelMic) modelMic.port.onmessage = null
    o.output('flush')
  }
  function release() {
    if (phase === 'ended') return
    phase = 'ended'
    clearInterval(presence)
    controller.abort()
    flushModel()
    relay?.close()
    segments.discard()
    remote?.disconnect()
    source.disconnect()
    input?.disconnect()
    silent.disconnect()
    for (const t of o.stream.getTracks()) t.stop()
    void ctx.close().catch(() => {})
    o.stopped()
  }
  async function flushTurns() {
    segments.flush()
    await queue
    return !failedTurn
  }
  function finish(): Promise<void> {
    if (finishing) return finishing
    if (phase === 'ended') return Promise.resolve()
    stopping = true
    const human = phase === 'team' || phase === 'transfer'
    // Shut off capture on the click, while the last consented segment finishes uploading.
    for (const track of o.stream.getTracks()) track.stop()
    finishing = Promise.resolve().then(async () => {
      try {
        if (!human) {
          flushModel()
          const response = await post(o.base + '/end', { attempt: o.attempt }, AbortSignal.timeout(5000))
          if (!response.ok) throw Error()
          return
        }
        await transfer?.catch(() => {})
        const complete = await flushTurns()
        const r = await fetch(o.base + '/guest/end' + (complete ? '' : '?incomplete=1'), {
          method: 'POST',
          headers,
          signal: AbortSignal.timeout(16000),
        })
        if (r.status === 409 && phase === 'transfer') {
          const response = await post(o.base + '/end', { attempt: o.attempt }, AbortSignal.timeout(5000))
          if (response.ok) return
        }
        if (!r.ok) throw Error()
      } catch {
        o.status('Das Gespräch ist getrennt. Bitte den Abschluss im Mitarbeiterdesk prüfen.')
      } finally {
        release()
      }
    })
    return finishing
  }
  function leave() {
    if (phase === 'ended') return
    // On navigation the last audio segment cannot be guaranteed complete.
    void fetch(o.base + '/end', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ attempt: o.attempt }),
      keepalive: true,
    }).catch(() => {})
    release()
  }
  async function handover() {
    if (stopping || phase === 'opening' || phase === 'team' || phase === 'ended') return
    if (transfer) return transfer
    if (phase !== 'transfer') flushModel()
    phase = 'transfer'
    o.status('Das Serviceteam wird zum laufenden WhatsApp-Anruf gerufen.')
    transfer = (async () => {
      if (ctx.state !== 'running') await ctx.resume()
      const r = await post(o.base + '/handover', { attempt: o.attempt }, sig)
      if (!r.ok) throw Error('Die Übergabe konnte nicht verbunden werden.')
      sig.throwIfAborted()
      const url = o.base + '/guest/signal'
      phase = 'team'
      if (!stopping && !announced) {
        announced = true
        o.output('handover')
      }
      const status = async () => {
        const sent = performance.now()
        const f = await readState('/guest/state')
        if (!f.ok) throw Error()
        const data = await f.json()
        const sample = captureClock(data.serverTime, sent)
        if (sample) clock = sample
        if (data.state !== 'waiting') {
          release()
          return
        }
        const next = data.notes ? data.consentRevision : undefined
        if (revision !== next) {
          segments.discard()
          input?.port.postMessage({ type: 'consent', revision: next ?? null })
        }
        revision = next
        notes = data.notes === true && typeof revision === 'string'
      }
      let checking = false
      timer = setInterval(() => {
        if (!checking) {
          checking = true
          void status()
            .catch(() => {
              leave()
            })
            .finally(() => {
              checking = false
            })
        }
      }, 700)
      relay = await connectHttpsAudio({
        role: 'guest',
        endpoint: url,
        stream: new MediaStream([sourceTrack!]),
        audioContext: ctx,
        signal: sig,
        fetch: (input, init) =>
          fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...headers } }),
        flushRemoteTurns: flushTurns,
        onAccessLost: () => release(),
        onState: (s) => {
          connected = s === 'connected'
          if (!connected) segments.discard()
          if (connected)
            o.status('Mitarbeiter im Anruf. Die Mitschrift folgt der Freigabe beider Gesprächspartner.')
          else if (s === 'failed') release()
        },
        onRemoteStream: (stream) => {
          const voice = ctx.createMediaStreamSource(stream)
          remote = new AudioWorkletNode(ctx, 'arbio-call-microphone')
          voice.connect(remote).connect(silent)
          remote.port.onmessage = (e) => {
            if (!stopping && connected && phase === 'team' && e.data instanceof Float32Array)
              o.output('pcm', e.data, ctx.sampleRate)
          }
        },
      })
    })()
    try {
      await transfer
    } catch (e) {
      clearInterval(timer)
      relay?.close()
      remote?.disconnect()
      segments.discard()
      if (!sig.aborted) phase = 'transfer'
      transfer = undefined
      o.status('Übergabe unterbrochen. Du kannst sie erneut verbinden.')
      throw e
    }
  }
  async function start() {
    try {
      if (!sourceTrack || sourceTrack.readyState !== 'live') throw Error('Tab-Ton fehlt.')
      await ctx.resume()
      await ctx.audioWorklet.addModule(new URL('./turnCapture.worklet.js?no-inline', import.meta.url).href)
      await ctx.audioWorklet.addModule('/live/mic-worklet.js')
      sig.throwIfAborted()
      if (stopping) return
      input = new AudioWorkletNode(ctx, 'arbio-call-microphone')
      source.connect(input).connect(silent)
      input.port.onmessage = (e) => {
        if (
          !stopping &&
          phase === 'team' &&
          notes &&
          connected &&
          e.data?.revision === revision &&
          e.data?.frame instanceof Float32Array
        )
          segments.push(e.data.frame, audioCaptureInterval(ctx, e.data.startFrame, e.data.frame.length, sourceTrack!))
      }
      modelMic = new AudioWorkletNode(ctx, 'mic-processor')
      source.connect(modelMic).connect(silent)
      const r = await post(o.base + '/start', { attempt: o.attempt, consent: true }, sig)
      if (!r.ok) throw Error('Dieser Anruf ist nicht mehr startbereit.')
      const { token } = await r.json()
      sig.throwIfAborted()
      if (stopping) return
      let pendingPresence = false
      presence = setInterval(() => {
        if (pendingPresence) return
        pendingPresence = true
        void readState('/presence')
          .then(async (res) => {
            if (!res.ok) {
              leave()
              return
            }
            const v = await res.json()
            if ((v.needsTeam && phase === 'agent') || (phase === 'transfer' && !transfer))
              void handover().catch(() => {})
          })
          .catch(() => {
            if (!sig.aborted) leave()
          })
          .finally(() => {
            pendingPresence = false
          })
      }, 3500)
      const ws = new WebSocket(
        (location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + '/live/ws',
      )
      socket = ws
      ws.binaryType = 'arraybuffer'
      modelMic.port.onmessage = (e) => {
        if (
          !stopping &&
          phase === 'agent' &&
          ws.readyState === 1 &&
          ws.bufferedAmount < 256000 &&
          e.data?.type === 'pcm'
        )
          ws.send(e.data.buffer)
      }
      const send = (data: unknown) => {
        if (ws.readyState === 1) ws.send(JSON.stringify(data))
      }
      const canvas = document.createElement('canvas'),
        draw = canvas.getContext('2d')
      const width = o.video.videoWidth,
        height = o.video.videoHeight
      const frame = () => {
        const c = o.crop
        if (stopping || !c || !draw || phase !== 'agent' || ws.bufferedAmount > 256000) return
        if (o.video.videoWidth !== width || o.video.videoHeight !== height) {
          void finish()
          return
        }
        const sw = c.width * width,
          sh = c.height * height,
          scale = Math.min(1, 640 / Math.max(sw, sh))
        canvas.width = Math.round(sw * scale)
        canvas.height = Math.round(sh * scale)
        if (canvas.width < 16 || canvas.height < 16) return
        draw.drawImage(o.video, c.x * width, c.y * height, sw, sh, 0, 0, canvas.width, canvas.height)
        send({
          type: 'frame',
          ts: Date.now(),
          width: canvas.width,
          height: canvas.height,
          jpegBase64: canvas.toDataURL('image/jpeg', 0.65).split(',')[1],
        })
      }
      ws.onopen = () => {
        if (stopping || sig.aborted || phase !== 'opening') {
          ws.close()
          return
        }
        phase = 'agent'
        send({
          type: 'hello',
          sessionToken: token,
          consent: { recording: false, geminiLive: true },
          capabilities: { microphone: true, camera: !!o.crop },
        })
        send({ type: 'audio_format', encoding: 'pcm16', sampleRate: 16000, channels: 1 })
        if (o.crop) {
          send({ type: 'camera', on: true })
          frame()
          timer = setInterval(frame, 900)
        }
        o.status('KI im WhatsApp-Anruf')
      }
      ws.onmessage = (e) => {
        if (stopping || phase !== 'agent') return
        if (e.data instanceof ArrayBuffer) {
          if (!e.data.byteLength || e.data.byteLength % 2) return
          const pcm = new Int16Array(e.data)
          o.output(
            'pcm',
            Float32Array.from(pcm, (n) => n / 32768),
            rate,
          )
          return
        }
        const m = JSON.parse(e.data)
        if (m.type === 'audio_format') rate = m.sampleRate
        if (m.type === 'audio_flush') o.output('flush')
        if (
          (m.type === 'ended' && m.reason === 'needs_human') ||
          (m.type === 'caption' && m.speaker === 'guest' && m.final && classifyGuestTurn(m.text) !== null)
        ) {
          void handover().catch(() => {})
          return
        }
        if (m.type === 'error' || (m.type === 'ended' && m.reason === 'error')) {
          void handover().catch(() => {})
          return
        }
        if (m.type === 'ended') {
          o.status('Das KI-Gespräch ist beendet.')
          void finish()
        }
      }
      ws.onclose = () => {
        if (stopping) return
        if (phase === 'agent') {
          // Losing the model socket does not end the guest's WhatsApp call.
          void handover().catch(() => {})
        } else if (phase === 'opening') {
          o.status('KI-Verbindung getrennt.')
          void finish()
        }
      }
      for (const t of o.stream.getTracks()) t.addEventListener('ended', () => void finish(), { signal: sig })
    } catch (e) {
      release()
      throw e
    }
  }
  return { start, handover, finish, leave }
}
