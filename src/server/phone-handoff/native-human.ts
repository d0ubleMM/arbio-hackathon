import { randomUUID } from 'node:crypto'
import { encodeWav, PcmFramer } from '../../adapters/gradium/audio'
import type { CaseId, HandoverReason } from '@core/contracts'
import { AUDIO_TYPE, MAX_AUDIO_PACKET } from './audio-relay'

interface NativeGuestMedia {
  write(pcm16le: Uint8Array, rate: number): void
  clear(): void
  close(): void
  onAudio(listener: (pcm16le: Uint8Array) => void): void | (() => void)
  onClose(listener: () => void): void | (() => void)
}

interface BrowserRoom {
  openSession(
    caseId: CaseId,
    sender: string,
    ref: string,
    allowed: () => boolean,
    handoverReason?: HandoverReason,
  ): Promise<{ token: string; callId: string } | undefined>
  guestToken(ref: string): string
  setGuestConsent(ref: string, yes: boolean): void
  captureRevision(caseId: CaseId): string | undefined
  captureGranted(caseId: CaseId): boolean
  markBridgeIncomplete(ref: string): void
  disconnectBridge(ref: string): Promise<void>
  app: { fetch(request: Request): Response | Promise<Response> }
}

interface NativeHumanOptions {
  ref: string
  caseId: CaseId
  sender: string
  handoverReason?: HandoverReason
  notes(): boolean
  media: NativeGuestMedia
  browser: BrowserRoom
  active(): boolean
  confirmHangup?(): Promise<boolean>
  onNoAnswer?(): void
}

const initialAnswerWindow = 45_000
const sampleRate = 24_000
const frameMs = 20
const frameSize = ((sampleRate * frameMs) / 1000) * 2
const maxFrames = MAX_AUDIO_PACKET / frameSize
const packetJitterMs = 160

// Local ringback is played only to the handset. Use short fades at either end to avoid clicks.
const ringback = Buffer.alloc(16_000 * 0.24 * 2)
for (let i = 0; i < ringback.length / 2; i++) {
  const envelope = Math.min(1, i / 160, (ringback.length / 2 - 1 - i) / 160)
  ringback.writeInt16LE(Math.round(620 * envelope * Math.sin((2 * Math.PI * 425 * i) / 16_000)), i * 2)
}

type CaptureWindow = { from: number; until: number }

/** These are local gateway-observation bounds, never handset capture times. A complete
 * decoded packet arrives together; the lower edge includes its duration and any observed burst. */
function captureClock() {
  const wallStart = Date.now(),
    monoStart = performance.now()
  let previousWall = wallStart,
    previousMono = monoStart,
    received = false,
    burstMs = 0,
    missingMs = 0
  return {
    stalled: () => missingMs + performance.now() - previousMono > packetJitterMs,
    accept(bytes: number): CaptureWindow | undefined {
      const until = Date.now(),
        now = performance.now(),
        packetMs = bytes / 32 // mono 16-bit PCM at 16 kHz
      const elapsed = now - previousMono
      const clockJump = until < previousWall || Math.abs(until - wallStart - (now - monoStart)) > frameMs
      previousWall = until
      previousMono = now
      burstMs = received ? Math.max(0, burstMs + packetMs - elapsed) : 0
      received = true
      // Catch-up audio can repay a gap. Repeated short deliveries instead accumulate a deficit.
      missingMs = Math.max(0, missingMs + elapsed - packetMs)
      if (clockJump || missingMs > packetJitterMs || burstMs > packetJitterMs) return
      return { from: Math.floor(until - packetMs - burstMs), until }
    },
  }
}

function combineCaptureWindows(
  a: CaptureWindow | undefined | null,
  b: CaptureWindow | undefined,
): CaptureWindow | undefined {
  if (a === null) return b
  if (!a || !b) return
  return { from: Math.min(a.from, b.from), until: Math.max(a.until, b.until) }
}

/** Include prior receipts that may still contribute a partial frame or interpolation sample. */
function timedFramer() {
  const audio = new PcmFramer(16_000, sampleRate, frameMs)
  // null means no input yet; undefined means an input's timing could not be established.
  let carry: CaptureWindow | undefined | null = null,
    prior: CaptureWindow | undefined | null = null
  return {
    push(chunk: Uint8Array, observed?: CaptureWindow) {
      const window = combineCaptureWindows(carry, observed),
        frames = audio.push(chunk)
      carry = frames.length ? combineCaptureWindows(prior, observed) : window
      prior = observed
      return { frames, window }
    },
    drain() {
      return { pcm: audio.drain(), window: carry ?? undefined }
    },
  }
}

/** Only submitted guest speech can become a note. Silence and short clicks do not make turns. */
function guestSpeech(emit: (wav: Uint8Array, window?: CaptureWindow) => void) {
  let frames: { pcm: Buffer; window?: CaptureWindow }[] = [],
    loudFrames = 0,
    quietFrames = 0,
    speaking = false
  function discard() {
    for (const frame of frames) frame.pcm.fill(0)
    frames = []
    loudFrames = quietFrames = 0
    speaking = false
  }
  function flush() {
    if (speaking) {
      // A late-arriving burst can widen an interior frame earlier than the first frame.
      const window = frames.reduce<CaptureWindow | undefined | null>(
        (all, frame) => combineCaptureWindows(all, frame.window),
        null,
      )
      emit(encodeWav(Buffer.concat(frames.map((frame) => frame.pcm)), sampleRate), window ?? undefined)
    }
    discard()
  }
  function push(frame: Buffer, window?: CaptureWindow) {
    let squares = 0
    for (let offset = 0; offset < frame.length; offset += 2) squares += frame.readInt16LE(offset) ** 2
    const loud = squares / (frame.length / 2) > 420 ** 2
    frames.push({ pcm: Buffer.from(frame), window })
    if (!speaking) {
      if (frames.length > 9) frames.shift()!.pcm.fill(0)
      loudFrames = loud ? loudFrames + 1 : 0
      if (loudFrames >= 5) speaking = true
    } else {
      quietFrames = loud ? 0 : quietFrames + 1
      if (quietFrames * frameMs >= 640 || frames.length * frameMs >= 20_000) flush()
    }
  }
  return { push, flush, discard, pending: () => speaking || loudFrames > 0 }
}

/** Native callers occupy only the guest seat in the ordinary, staff-authenticated browser room. */
export async function startNativeHuman({
  ref,
  caseId,
  sender,
  notes,
  media,
  browser,
  active,
  handoverReason,
  confirmHangup,
  onNoAnswer,
}: NativeHumanOptions): Promise<() => Promise<void>> {
  let session: Awaited<ReturnType<BrowserRoom['openSession']>>
  try {
    if (!active()) throw new Error('Native call expired')
    session = await browser.openSession(caseId, sender, ref, active, handoverReason)
    if (!session || session.token !== browser.guestToken(ref)) throw new Error('Native handoff unavailable')
  } catch (error) {
    media.close()
    throw error
  }
  const base = 'http://native-guest.invalid/api/phone/web/' + encodeURIComponent(session.token)
  const connection = randomUUID()
  const { callId } = session
  let sequence = 0,
    cursor = 0,
    peer = ''
  let generation = 0,
    speechRevision: string | undefined
  let receiving = false,
    transcriptOK = true,
    consent = notes(),
    jobs = 0
  let timer: ReturnType<typeof setTimeout> | undefined, finishing: Promise<void> | undefined
  const answerBy = performance.now() + initialAnswerWindow
  let answered = false,
    nextRing = performance.now() + 1500
  let removeAudio: void | (() => void), removeClose: void | (() => void)
  let framer = timedFramer()
  const frames: Buffer[] = []
  let timing: ReturnType<typeof captureClock> | undefined
  let writes = Promise.resolve()
  const request = (path: string, init: RequestInit = {}) =>
    browser.app.fetch(
      new Request(base + path, {
        method: 'POST',
        redirect: 'error',
        ...init,
        headers: { 'x-requested-with': 'backoffice', 'x-call-id': callId, ...init.headers },
      }),
    )
  function markIncomplete() {
    if (!transcriptOK) return
    transcriptOK = false
    browser.markBridgeIncomplete(ref)
  }
  function updateConsent() {
    const current = notes()
    if (current !== consent) {
      browser.setGuestConsent(ref, current)
      consent = current
    }
  }
  function noteRevision() {
    if (!active() || !peer || !notes() || !consent || !browser.captureGranted(caseId)) return
    const revision = browser.captureRevision(caseId)
    return revision?.startsWith(ref + '/') ? revision : undefined
  }
  const speech = guestSpeech((wav, window) => {
    if (!speechRevision || noteRevision() !== speechRevision || jobs >= 3) {
      if (jobs >= 3) markIncomplete()
      wav.fill(0)
      return
    }
    const revision = speechRevision,
      epoch = generation
    jobs++
    writes = writes
      .then(async () => {
        if (epoch !== generation || revision !== noteRevision()) return
        const response = await request('/call/turn', {
          headers: {
            'content-type': 'audio/wav',
            'x-turn-id': randomUUID(),
            'x-transcription-revision': revision,
            ...(window && {
              'x-turn-capture-from': String(window.from),
              'x-turn-capture-until': String(window.until),
            }),
          },
          body: Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength),
        })
        if (!response.ok) markIncomplete()
      })
      .catch(() => {
        markIncomplete()
      })
      .finally(() => {
        wav.fill(0)
        jobs--
      })
  })
  function setCaptureRevision(revision: string | undefined) {
    if (revision === speechRevision) return
    speech.discard()
    // Start a new observation interval when both participants consent, even if no first
    // packet ever arrives. Pre-consent timing and partial audio belong to the old interval.
    framer = timedFramer()
    speechRevision = revision
    timing = revision ? captureClock() : undefined
  }
  function resetAudio() {
    generation++
    speechRevision = undefined
    timing = undefined
    speech.discard()
    for (const frame of frames.splice(0)) frame.fill(0)
    framer = timedFramer()
    media.clear()
  }
  function packet(path = '', bytes: Buffer<ArrayBufferLike> = Buffer.alloc(0)) {
    return request('/call/audio' + path, {
      headers: {
        'content-type': AUDIO_TYPE,
        'x-audio-connection': connection,
        'x-audio-sequence': String(++sequence),
        'x-audio-cursor': String(cursor),
        'x-audio-stream': peer,
      },
      body: new Uint8Array(bytes),
    })
  }
  function receive(chunk: Uint8Array) {
    if (!receiving || !active()) return
    if (!chunk.byteLength || chunk.byteLength % 2 || chunk.byteLength > 2560) {
      if (noteRevision()) markIncomplete()
      return
    }
    if (!peer) return
    updateConsent()
    const revision = noteRevision()
    setCaptureRevision(revision)
    const { frames: resampled, window } = framer.push(chunk, timing?.accept(chunk.byteLength))
    if (revision && !window) markIncomplete()
    for (const frame of resampled) {
      const pcm = Buffer.from(frame)
      if (revision) speech.push(pcm, window)
      if (frames.length >= maxFrames) {
        if (revision) markIncomplete()
        frames.shift()!.fill(0)
      }
      frames.push(pcm.swap16())
    }
  }
  function stop(kind: 'end' | 'flush' | 'disconnect' | 'socket-close' | 'unanswered'): Promise<void> {
    if (finishing) return finishing
    const unanswered = kind === 'unanswered'
    if (unanswered) kind = 'disconnect'
    receiving = false
    clearTimeout(timer)
    removeAudio?.()
    removeClose?.()
    if (kind === 'socket-close' || kind === 'disconnect') {
      // A transport gap makes the record incomplete, even if the guest's signed end arrives later.
      // Persist it before yielding so a concurrent desk hangup cannot file an older agreement.
      markIncomplete()
      generation++
      speechRevision = undefined
      speech.discard()
    }
    // Assign before closing the media, which can synchronously notify the provider's close listener.
    finishing = Promise.resolve().then(async () => {
      let ended = false
      try {
        if (unanswered && active()) onNoAnswer?.()
        // Give the independent provider completion a bounded window to end this guest leg.
        if (kind === 'socket-close') {
          let deadline: ReturnType<typeof setTimeout> | undefined
          try {
            const confirmed =
              confirmHangup &&
              (await Promise.race([
                confirmHangup(),
                new Promise<boolean>((resolve) => {
                  deadline = setTimeout(() => resolve(false), 5_000)
                }),
              ]))
            kind = confirmed ? 'end' : 'disconnect'
          } catch {
            kind = 'disconnect'
          } finally {
            clearTimeout(deadline)
          }
        }
        if (kind !== 'disconnect' && active()) {
          if (timing?.stalled()) markIncomplete()
          if (speechRevision && noteRevision() === speechRevision) {
            const tail = framer.drain()
            if (tail.pcm?.length) speech.push(Buffer.from(tail.pcm), tail.window)
            speech.flush()
          } else speech.discard()
          // The staff's finalization waits up to twelve seconds for the guest's last note.
          let deadline: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              writes,
              new Promise<void>((resolve) => {
                deadline = setTimeout(() => {
                  markIncomplete()
                  resolve()
                }, 8_000)
              }),
            ])
          } finally {
            clearTimeout(deadline)
          }
          if (transcriptOK && active()) {
            const result = kind === 'flush' ? await packet('?flushed=1') : await request('/end')
            ended = result.ok
          }
        }
      } finally {
        generation++
        speech.discard()
        try {
          if (!ended) await browser.disconnectBridge(ref)
        } finally {
          try {
            await packet('?leave=1')
          } finally {
            resetAudio()
            media.close()
          }
        }
      }
    })
    return finishing
  }
  async function exchange() {
    if (!active()) {
      await stop('disconnect')
      return
    }
    updateConsent()
    setCaptureRevision(noteRevision())
    if (timing?.stalled()) markIncomplete()
    const response = await packet('', Buffer.concat(frames.splice(0)))
    if (!receiving || !active()) {
      if (!finishing) await stop('disconnect')
      return
    }
    if (response.headers.get('x-audio-finish') === '1') {
      await stop('flush')
      return
    }
    if (response.status === 429) {
      if (speechRevision) markIncomplete()
      return
    }
    if (!response.ok) throw new Error('Native audio lease ended')
    const next =
      response.headers.get('x-audio-peer') === '1' ? (response.headers.get('x-audio-stream') ?? '') : ''
    const now = performance.now()
    if (!next && !answered && now >= nextRing && now < answerBy) {
      media.write(ringback, 16_000)
      nextRing = now + 4000
    }
    if (next !== peer) {
      if (next) answered = true
      // A dropped staff seat can interrupt a correction to an earlier agreement.
      if (peer && speechRevision && (speech.pending() || jobs > 0)) markIncomplete()
      resetAudio()
      peer = next
      cursor = 0
    }
    setCaptureRevision(noteRevision())
    const nextCursor = Number(response.headers.get('x-audio-cursor'))
    if (
      peer &&
      Number.isSafeInteger(nextCursor) &&
      nextCursor > cursor &&
      response.headers.get('content-type') === AUDIO_TYPE
    ) {
      const bytes = Buffer.from(await response.arrayBuffer())
      if (!receiving || !active()) return
      if (!bytes.length || bytes.length % 2 || bytes.length > 8 * MAX_AUDIO_PACKET)
        throw new Error('Invalid relay packet')
      media.write(bytes.swap16(), sampleRate)
      cursor = nextCursor
    }
  }
  async function tick() {
    try {
      // Probe the real staff seat at the deadline as well: a receptionist may have joined
      // since the preceding heartbeat. An ordinary case claim alone does not answer audio.
      const finalProbe = !answered && performance.now() >= answerBy
      await exchange()
      if (finalProbe && !answered && receiving) {
        await stop('unanswered')
        return
      }
      if (receiving) {
        const remaining = answerBy - performance.now()
        // Leave room for the relay's minimum heartbeat interval before that last probe.
        const delay = !answered && remaining <= 120 ? Math.max(1, Math.ceil(remaining)) : 80
        timer = setTimeout(() => void tick(), delay)
        timer.unref()
      }
    } catch {
      await stop('disconnect').catch(() => {})
    }
  }
  try {
    if (!active()) throw new Error('Native guest unavailable')
    consent = notes()
    browser.setGuestConsent(ref, consent)
    receiving = true
    removeClose = media.onClose(() => {
      void stop('socket-close').catch(() => {})
    })
    // NativeMedia immediately reports an already closed socket during registration.
    if (receiving) {
      removeAudio = media.onAudio(receive)
      void tick()
    }
    return () => stop('end')
  } catch (error) {
    await stop('disconnect')
    throw error
  }
}
