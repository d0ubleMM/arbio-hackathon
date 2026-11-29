import type {
  CaseId,
  HandoverReason,
  Engine,
  LiveClientMessage,
  LiveEndReason,
  LiveInspectionService,
  LiveSocket,
} from '@core/contracts'
import { classifyGuestTurn } from '../../shared/human-call-intent'
import { negation, normalize } from '../../shared/speech-clauses'
import type { NativeMedia } from './native-media'

type Callback = () => void | Promise<void>
type Input = {
  caseId: CaseId
  active: () => boolean
  engine: Pick<Engine, 'startLiveSession'>
  service: Pick<LiveInspectionService, 'attach' | 'end'>
  media: NativeMedia
  onHandoff: (reason: HandoverReason) => void | Promise<void>
  onEnd: Callback
}

function needsHandoff(text: string): HandoverReason | undefined {
  // A new subject or a new finite verb can introduce a separate assertion. Keep coordinated objects together
  // so "I don't see smoke in the hall or smell gas" stays negated throughout.
  const statements = /\b(?:but|aber|sondern|because|weil|denn)\b|\b(?:and|und)\s+(?=(?:i|we|it|there|the|my|our|ich|wir|es|der|die|das|mein\w*|unser\w*|riecht|no|kein\w*|cannot|can't|don't|do not|weiß nicht|weiss nicht)\b)/u
  const clauses = text.split(/[,.!?;\n]+/u).flatMap((part) => normalize(part).split(statements))
  const hazard =
    /\b(?:notfall|emergency|gasgeruch|feuer ausgebrochen|es brennt|smells? (?:of )?gas|riecht (?:es )?nach gas|nach gas riecht|rieche gas|rauch (?:in|aus)|smoke (?:in|coming from)|(?:there is |there's |on )fire|water (?:near|in) (?:the )?(?:socket|outlet)|wasser (?:in|an) der steckdose)\b/u
  const affirmed = clauses.filter((clause) => !negation.test(clause) && !/\bcannot\b/u.test(clause))
  if (affirmed.some((clause) => hazard.test(clause))) return 'safety'
  if (affirmed.some((clause) => /\b(?:urgent|dringend)\b/u.test(clause)))
    return 'always_human'
  const intent = classifyGuestTurn(text)
  if (intent === 'human_requested') return 'guest_requested'
  if (intent === 'severe_upset') return 'guest_distress'
}

/** Called only after separate consent to share this caller's voice with the digital assistant. */
export async function startNativeGemini({
  caseId,
  active,
  engine,
  service,
  media,
  onHandoff,
  onEnd,
}: Input): Promise<() => Promise<void>> {
  let stopped = false
  let finishingPlayback = false
  let attached = false
  let liveId: string | undefined
  let input: ((message: LiveClientMessage | Uint8Array) => void) | undefined
  let disconnected: Callback | undefined
  let endReason: LiveEndReason = 'guest_ended'
  let ending: Promise<void> | undefined
  let rate = 0
  let notifyStopped!: () => void
  const done = new Promise<void>((resolve) => {
    notifyStopped = resolve
  })
  const readyTimer = setTimeout(() => handoff('model_failure'), 15_000)
  readyTimer.unref()

  function callActive() {
    try {
      return active()
    } catch {
      return false
    }
  }
  const authorized = () => !stopped && callActive()
  function endOwnedSession() {
    if (liveId && !ending) ending = service.end(liveId, endReason).catch(() => {})
    return ending
  }
  function cancelFinalPlayback() {
    if (!finishingPlayback) return false
    finishingPlayback = false
    media.clear()
    return true
  }
  async function finishCall(callback: Callback) {
    if (finishingPlayback) {
      // The model is already detached. Keep only its last queued reply on this caller's media leg.
      let revoked = false
      const stillAuthorized = () => {
        if (!callActive()) revoked = true
        return finishingPlayback && !revoked
      }
      try {
        await media.flushPlayback?.(stillAuthorized)
      } catch {
        // A failed media drain still releases the call.
      }
      if (!finishingPlayback) return
      finishingPlayback = false
      if (revoked || !callActive()) {
        media.clear()
        media.close()
        return
      }
    } else await Promise.resolve()
    try {
      await callback()
    } finally {
      media.close()
    }
  }
  function stop(reason: LiveEndReason, callback?: Callback) {
    if (stopped) return
    stopped = true
    endReason = reason
    clearTimeout(readyTimer)
    notifyStopped()
    input = undefined
    finishingPlayback = reason === 'complete'
    if (!finishingPlayback) media.clear()
    // Detaching closes the live provider conversation synchronously, including when its report is still filing.
    void disconnected?.()
    disconnected = undefined
    void endOwnedSession()
    // The phone controller can transfer the caller before the provider-facing media socket is closed.
    if (callback) void finishCall(callback).catch(() => {})
    else media.close()
  }
  function current() {
    if (stopped) return false
    if (authorized()) return true
    stop('guest_ended')
    return false
  }
  function handoff(reason: HandoverReason) {
    if (current()) stop('needs_human', () => onHandoff(reason))
  }
  const socket: LiveSocket = {
    onMessage(handler) {
      input = handler
    },
    onClose(handler) {
      disconnected = handler
    },
    close() {
      handoff('model_failure')
    },
    send(message) {
      if (!current()) return
      if (message instanceof Uint8Array) {
        if (attached && rate && message.byteLength && message.byteLength % 2 === 0) {
          clearTimeout(readyTimer)
          media.write(message, rate)
        }
        return
      }
      switch (message.type) {
        case 'audio_format':
          if (
            message.encoding !== 'pcm16' ||
            message.channels !== 1 ||
            !Number.isSafeInteger(message.sampleRate) ||
            message.sampleRate < 8000 ||
            message.sampleRate > 96000
          )
            return handoff('model_failure')
          rate = message.sampleRate
          break
        case 'audio_flush':
          media.clear()
          break
        case 'state':
          if (message.state.phase !== 'connecting') clearTimeout(readyTimer)
          break
        case 'caption': {
          if (!message.final || message.speaker !== 'guest') break
          const reason = needsHandoff(message.text)
          if (reason) handoff(reason)
          break
        }
        case 'ended':
          if (message.reason === 'complete' || message.reason === 'guest_ended') stop(message.reason, onEnd)
          else handoff(message.reason === 'needs_human' ? 'low_confidence' : 'model_failure')
          break
        case 'room':
        case 'capture':
        case 'error':
          handoff('model_failure')
          break
      }
    },
  }

  media.onClose(() => {
    if (!cancelFinalPlayback() && current()) stop('guest_ended', onEnd)
  })
  const cleanup = async () => {
    if (cancelFinalPlayback()) media.close()
    else stop('guest_ended')
    await ending
  }
  if (!current()) return cleanup

  async function connect() {
    const result = await engine.startLiveSession({ caseId, onlyIfIdle: true, audioOnly: true, authorized })
    if (!result.ok) return handoff('model_failure')
    liveId = result.sessionId
    if (!current()) {
      void endOwnedSession()
      return
    }
    if (!service.attach(result.sessionToken, socket) || !input) return handoff('model_failure')
    if (!current()) return
    attached = true
    input({
      type: 'hello',
      sessionToken: result.sessionToken,
      consent: { recording: false, geminiLive: true },
      capabilities: { microphone: true, camera: false },
    })
    if (!current()) return
    input({ type: 'audio_format', encoding: 'pcm16', sampleRate: 16000, channels: 1 })
    if (!current()) return
    media.onAudio((pcm) => {
      if (current() && pcm.byteLength && pcm.byteLength % 2 === 0) input?.(pcm)
    })
  }
  await Promise.race([done, connect().catch(() => handoff('model_failure'))])
  return cleanup
}
