import { LocalVoiceBusy, LocalVoiceUnclear } from './voice/local.ts'
/**
 * One live inspection session: state machine, tool execution, media capture, resume and limits.
 *
 * Trust model: the brain's output and everything from the device are untrusted. Tool calls are validated
 * (validate.ts) before they have any effect; client messages are schema-checked and rate-limited.
 * Live audio and preview frames go to the consented provider. Evidence is persisted through the sink.
 */
import { randomUUID } from 'node:crypto'
import { guardIssueReply } from '../../src/core/service-recovery/paid-offers.ts'
import type {
  Brain,
  BrainContext,
  BrainEvent,
  BrainFrame,
  HistoryLine,
  LiveBox,
  LiveChoice,
  LiveClientMessage,
  LiveClip,
  LiveConfig,
  LiveEndReason,
  LiveFactValue,
  LiveGuidance,
  LiveInspectionResult,
  LiveServerMessage,
  LiveSessionBrief,
  LiveSessionSink,
  LiveSessionState,
  LiveSocket,
  LiveStill,
  LiveToolCall,
  Logger,
  VoiceIn,
  VoiceInSession,
  VoiceOut,
  VoiceOutStream,
  LiveMediaRoom,
  LiveRoomAudio,
} from './types.ts'
import { audioPhoneTool, type Conversation, type OpenConversation } from './brain/conversation.ts'
import { Resampler } from './audio.ts'
import { CleanlinessComparison } from './cleanliness-comparison.ts'
import { errorInfo } from './types.ts'
import { checkToolCall, clientMessageSchema, parseClientMessage } from './validate.ts'
import { redactPersonalData } from './privacy.ts'

export interface SessionDeps {
  config: LiveConfig
  sink: LiveSessionSink
  logger: Logger
  brain: Brain
  audioOnly?: true
  openConversation?: OpenConversation
  voiceIn: VoiceIn
  voiceOut: VoiceOut
  now?: () => number
  onEnded?: (sessionId: string) => void
  /** Optional media room (Vonage Video). Without it the device's own socket carries audio, as before. */
  room?: LiveMediaRoom
  /** The host's redactor for this reservation; runs before the session's own pattern redaction. */
  redact?: (text: string) => string
  /** The host may revoke access while the camera is open (checkout, apartment move or case closure). */
  active?: () => boolean
  requestsTeamAudio?: (guestText: string) => boolean
}

const ROOM_RATE = 16000
const ROOM_TOKEN_TTL = 2 * 60 * 60
const NATIVE_AUDIO_RATE = 24_000
const MAX_NATIVE_PLAYOUT_MS = 15_000
const ROOM_PLAYOUT_TAIL_MS = 300

interface PendingCapture {
  captureId: string
  kind: 'still' | 'clip'
  label: string
  evidenceId?: string
  room?: string
  box?: LiveBox
  requestedAt: number
  timer: ReturnType<typeof setTimeout>
  /** Consent was withdrawn: the device must still confirm the stop, but its bytes are never kept. */
  discard?: boolean
}

interface ActiveClip {
  captureId: string
  label: string
  evidenceId?: string
  startedAtSeconds: number
  stopTimer: ReturnType<typeof setTimeout>
  stopRequested: boolean
  /** Consent was withdrawn while the clip ran: its bytes are dropped when they arrive. */
  discard?: boolean
}

const CLIP_MIME = /^video\/(webm|mp4|quicktime)(;.*)?$/i

export class LiveSession {
  readonly id: string
  readonly brief: LiveSessionBrief
  readonly createdAt: number

  private deps: SessionDeps
  private log: Logger
  private now: () => number
  private schema: ReturnType<typeof clientMessageSchema>

  private socket: LiveSocket | null = null
  private helloSeen = false
  private started = false
  private startedAt = 0
  private endedAt = 0
  private ended = false
  private endReason: LiveEndReason | null = null
  private consent = false
  private clientAudioOk = false

  private state: LiveSessionState
  private facts = new Map<string, { value: LiveFactValue; confidence: number }>()
  private stepResults = new Map<string, { worked: boolean | null; observation: string }>()
  private instructed = new Set<string>()
  private stills: LiveStill[] = []
  private clips: LiveClip[] = []
  private transcript: LiveInspectionResult['transcript'] = []
  private history: HistoryLine[] = []
  private summary: string[] = []
  private evidenceDone = new Set<string>()
  private choices: { prompt: string; choices: LiveChoice[] } | null = null
  private lastGuide: { instruction: LiveGuidance; target?: string } | null = null
  private lastInstruction: { stepId: string; text: string } | null = null
  private highlight: { box: LiveBox; label: string; frameTs: number; until: number } | null = null

  private frame: (Omit<BrainFrame, 'ageMs'> & { at: number; changeKnown: boolean }) | null = null
  private lastObservedFrameAt = 0
  private watchUntil = 0
  private changedViewPending = false
  private lastObservedImage: string | null = null
  private visualEpoch = 0
  private cleaningSceneChangedAt = -Infinity
  private cleaning = new CleanlinessComparison()
  private activeVisualTurn = false
  private visualTimer: ReturnType<typeof setTimeout> | null = null
  private guestSpeakingUntil = 0

  private pending = new Map<string, PendingCapture>()
  private clip: ActiveClip | null = null

  private conversation: Conversation | null = null
  private conversationReady = false
  private nativePlaysUntil = 0
  private nativeTurnTimer: ReturnType<typeof setTimeout> | null = null
  private nativeRoomDrain: Promise<void> | null = null
  private voiceIn: VoiceInSession | null = null
  private speechQueue: { text: string; filler: boolean; visual?: boolean }[] = []
  /** Count of real sentences queued, to tell whether the brain already answered. */
  private saysQueued = 0
  private fillerIndex = -1
  private speaking: VoiceOutStream | null = null
  private speakingVisual = false
  private speechLoop: Promise<void> | null = null

  private events: BrainEvent[] = []
  private brainBusy = false
  private brainAbort: AbortController | null = null
  private brainFailures = 0
  private finishing = false

  private tickTimer: ReturnType<typeof setInterval> | null = null
  private graceTimer: ReturnType<typeof setTimeout> | null = null
  private helloTimer: ReturnType<typeof setTimeout> | null = null
  private timeLowSent = false
  private lastObserveTick = 0

  private rate = { windowStart: 0, messages: 0, frames: 0, audioBytes: 0, violations: 0 }

  // Media room (optional)
  private roomId: string | null = null
  private roomAudio: LiveRoomAudio | null = null
  private roomFailed = false
  private roomUnsub: (() => void) | null = null
  /** active = may be recording (until the provider confirmed the stop); stopping = a stop is in progress. */
  private roomRecording: { recordingId: string; unconfirmed?: boolean; durationSeconds?: number; active: boolean; stopping?: boolean } | null = null
  private roomStopping: Promise<void> | null = null
  private archiveRetry?: ReturnType<typeof setTimeout>
  private recordingLabel = ''
  /** A colleague from the team is in the room: the assistant only listens. */
  private listenOnly = false
  /** The opening was held back (room still connecting, or a colleague was already there). */
  private openingPending = false

  constructor(brief: LiveSessionBrief, deps: SessionDeps) {
    this.id = randomUUID()
    this.brief = brief
    this.deps = deps
    this.log = deps.logger
    this.now = deps.now ?? Date.now
    this.createdAt = this.now()
    this.schema = clientMessageSchema(deps.config.limits)
    this.state = {
      phase: 'connecting',
      cameraRequested: false,
      cameraOn: false,
      recording: false,
      evidence: brief.wantedEvidence.map((e) => ({ id: e.id, description: e.description, done: false })),
      steps: [],
      secondsLeft: brief.limits.maxSeconds,
    }
  }

  get isEnded(): boolean {
    return this.ended
  }

  get hasStarted(): boolean {
    return this.started
  }

  checkAccess(): boolean {
    if (this.deps.active && !this.deps.active()) {
      void this.end('timeout')
      return false
    }
    return true
  }

  // -------------------------------------------------------------------------------------------
  // Connection handling
  // -------------------------------------------------------------------------------------------

  /** Attach a guest connection. A second attach replaces the first one (resume). */
  attach(socket: LiveSocket): void {
    if (this.ended) {
      socket.send({ type: 'ended', reason: this.endReason ?? 'error' })
      socket.close(4410)
      return
    }
    if (this.socket && this.socket !== socket) {
      this.closeVoiceIn()
      this.closeConversation()
      this.stopSpeaking()
      this.send({ type: 'audio_flush' })
      this.clientAudioOk = false
      if (this.state.cameraOn) this.setCamera(false, false)
      const old = this.socket
      this.socket = null
      try {
        old.close(4000)
      } catch {
        /* ignore */
      }
    }
    if (this.graceTimer) {
      clearTimeout(this.graceTimer)
      this.graceTimer = null
    }
    this.socket = socket
    this.helloSeen = false
    this.helloTimer = setTimeout(() => {
      if (this.socket === socket && !this.helloSeen) {
        this.log.warn('hello timeout', { sessionId: this.id })
        this.dropSocket(socket, 4408)
      }
    }, this.deps.config.helloTimeoutMs)
    socket.onMessage((m) => this.onMessage(socket, m))
    socket.onClose(() => this.onSocketClosed(socket))
  }

  private dropSocket(socket: LiveSocket, code: number): void {
    try {
      socket.close(code)
    } catch {
      /* ignore */
    }
    this.onSocketClosed(socket)
  }

  private onSocketClosed(socket: LiveSocket): void {
    if (this.socket !== socket) return
    this.socket = null
    this.closeVoiceIn()
    this.closeConversation()
    this.clientAudioOk = false
    if (this.helloTimer) clearTimeout(this.helloTimer)
    if (this.ended) return
    // The guest's camera is gone with the connection.
    if (this.state.cameraOn) this.setCamera(false, false)
    this.stopSpeaking()
    this.log.info('connection lost, waiting for resume', { sessionId: this.id, graceSeconds: this.deps.config.resumeGraceSeconds })
    this.graceTimer = setTimeout(() => {
      if (!this.socket) void this.end('guest_ended')
    }, this.deps.config.resumeGraceSeconds * 1000)
  }

  private send(message: LiveServerMessage | Uint8Array): void {
    const s = this.socket
    if (!s) return
    try {
      s.send(message)
    } catch (err) {
      this.log.warn('send failed', { sessionId: this.id, error: errorInfo(err) })
    }
  }

  private pushState(): void {
    this.state.phase = this.computePhase()
    this.send({ type: 'state', state: { ...this.state, evidence: this.state.evidence.map((e) => ({ ...e })), steps: this.state.steps.map((s) => ({ ...s })) } })
  }

  private computePhase(): LiveSessionState['phase'] {
    if (this.ended) return 'ended'
    if (!this.started || !this.helloSeen || (this.deps.openConversation && !this.conversationReady && !this.listenOnly)) return 'connecting'
    if (this.speaking || this.hasNativePlayback()) return 'speaking'
    if (this.brainBusy) return 'thinking'
    if (this.state.cameraOn) return 'inspecting'
    return 'listening'
  }

  // -------------------------------------------------------------------------------------------
  // Incoming messages
  // -------------------------------------------------------------------------------------------

  private allow(kind: 'message' | 'frame' | 'audio', bytes = 0): boolean {
    const t = this.now()
    if (t - this.rate.windowStart >= 1000) {
      this.rate.windowStart = t
      this.rate.messages = 0
      this.rate.frames = 0
      this.rate.audioBytes = 0
    }
    const L = this.deps.config.limits
    let ok = true
    if (kind === 'message') ok = ++this.rate.messages <= L.messagesPerSecond
    if (kind === 'frame') ok = ++this.rate.frames <= L.framesPerSecond
    if (kind === 'audio') ok = (this.rate.audioBytes += bytes) <= L.audioBytesPerSecond
    if (!ok && ++this.rate.violations >= L.maxViolations && this.socket) {
      this.log.warn('too many rate-limit violations, closing', { sessionId: this.id })
      this.send({ type: 'error', code: 'rate_limited', message: 'Too many messages' })
      this.dropSocket(this.socket, 4429)
    }
    return ok
  }

  private onMessage(socket: LiveSocket, raw: LiveClientMessage | Uint8Array): void {
    if (this.socket !== socket || this.ended || !this.checkAccess()) return
    if (raw instanceof Uint8Array) {
      if (!this.helloSeen || !this.clientAudioOk || this.roomAudio) return
      if (raw.byteLength > 16_000 || raw.byteLength % 2 !== 0) return
      if (!this.allow('audio', raw.byteLength)) return
      this.voiceIn?.push(raw)
      return
    }
    if (!this.allow('message')) return
    const parsed = parseClientMessage(raw, this.schema)
    if (!parsed.ok) {
      this.log.warn('invalid client message dropped', { sessionId: this.id })
      this.send({ type: 'error', code: 'bad_message', message: 'Message rejected' })
      return
    }
    const m = parsed.message
    if (!this.helloSeen && m.type !== 'hello') return
    if (this.deps.audioOnly && !['hello', 'audio_format', 'turn_end', 'end'].includes(m.type)) return
    switch (m.type) {
      case 'hello':
        if (this.deps.openConversation && !m.consent.geminiLive) {
          this.send({ type: 'error', code: 'consent_required', message: 'Start the call from its consent page.' })
          this.dropSocket(socket, 4401)
          return
        }
        this.onHello(!this.deps.audioOnly && m.consent.recording)
        break
      case 'audio_format':
        this.clientAudioOk = m.encoding === 'pcm16' && m.sampleRate === 16000 && m.channels === 1
        if (!this.clientAudioOk) this.send({ type: 'error', code: 'audio_format', message: 'Send 16 kHz mono PCM16' })
        break
      case 'frame': {
        if (!this.state.cameraOn) return
        if (!this.allow('frame')) return
        if (Math.ceil(((m.jpegBase64.length + (m.detail?.jpegBase64.length ?? 0)) * 3) / 4) > this.deps.config.limits.maxFrameBytes) return
        if (m.sceneChanged !== false && this.frame && this.frame.jpegBase64 !== m.jpegBase64) this.cleaningSceneChangedAt = performance.now()
        this.changedViewPending ||= m.sceneChanged ?? this.frame?.jpegBase64 !== m.jpegBase64
        const detail = m.detail ?? (m.sceneChanged === false && this.changedViewPending ? this.frame?.detail : undefined)
        this.frame = { jpegBase64: m.jpegBase64, ts: m.ts, width: m.width, height: m.height, at: this.now(), changeKnown: m.sceneChanged !== undefined, ...(detail ? { detail } : {}) }
        if (this.deps.openConversation) this.conversation?.frame(m.jpegBase64, m.ts, m.sceneChanged ?? true)
        else this.observeCamera()
        break
      }
      case 'point':
        this.onPoint(m)
        break
      case 'camera':
        this.setCamera(m.on, true)
        break
      case 'choice':
        this.onChoice(m.id)
        break
      case 'text':
        this.onGuestText(m.text)
        break
      case 'end':
        void this.end('guest_ended')
        break
      case 'turn_end':
        this.voiceIn?.endTurn()
        break
      case 'still':
        void this.onStill(m)
        break
      case 'clip':
        void this.onClip(m)
        break
    }
  }

  private onHello(recordingConsent: boolean): void {
    this.helloSeen = true
    if (this.helloTimer) clearTimeout(this.helloTimer)
    if (this.consent && !recordingConsent) this.withdrawConsent()
    this.consent = recordingConsent
    this.send({ type: 'audio_format', encoding: 'pcm16', sampleRate: this.deps.openConversation ? NATIVE_AUDIO_RATE : this.deps.voiceOut.sampleRate, channels: 1 })
    if (!this.started) {
      this.started = true
      this.startedAt = this.now()
      this.deps.sink.progress({ type: 'started', sessionId: this.id, caseRef: this.brief.caseRef, at: iso(this.startedAt) })
      this.openVoiceIn()
      this.tickTimer = setInterval(() => this.tick(), this.deps.config.tickMs)
      this.pushState()
      if (this.deps.room) {
        this.openingPending = true
        void this.setupRoom()
      } else this.enqueue({ kind: 'start' })
      return
    }
    // Resume: replay what is on screen.
    this.log.info('session resumed', { sessionId: this.id })
    if (this.deps.openConversation) {
      if (!this.openingPending) this.openConversation()
    }
    if (!this.voiceIn) this.openVoiceIn()
    if (this.roomId && !this.roomFailed) void this.sendRoomToken()
    if (this.listenOnly) this.send({ type: 'colleague', present: true })
    this.pushState()
    if (this.lastInstruction) this.send({ type: 'instruction', ...this.lastInstruction })
    if (this.choices) this.send({ type: 'choices', prompt: this.choices.prompt, choices: this.choices.choices })
    if (this.highlight && this.highlight.until > this.now())
      this.send({ type: 'highlight', box: this.highlight.box, label: this.highlight.label, frameTs: this.highlight.frameTs, ttlMs: this.highlight.until - this.now() })
    if (this.lastGuide) this.send({ type: 'guide', ...this.lastGuide })
    const lastAssistant = [...this.transcript].reverse().find((t) => t.speaker === 'assistant')
    if (lastAssistant) this.send({ type: 'caption', speaker: 'assistant', text: lastAssistant.text, final: true })
  }

  // -------------------------------------------------------------------------------------------
  // Media room
  // -------------------------------------------------------------------------------------------

  private async setupRoom(): Promise<void> {
    const room = this.deps.room!
    try {
      const { roomId } = await room.create({ caseRef: this.brief.caseRef })
      if (this.ended) return void room.close(roomId).catch(() => {})
      this.roomId = roomId
      this.deps.sink.progress({ type: 'room_ready', sessionId: this.id, caseRef: this.brief.caseRef, at: iso(this.now()), roomId })
      this.roomUnsub = room.onParticipants(roomId, (p) => this.setColleague(p.staff > 0))
      await this.sendRoomToken()
      await this.connectRoomAudio()
    } catch (err) {
      this.log.warn('media room unavailable, using the device socket', { sessionId: this.id, error: errorInfo(err) })
      this.fallBackFromRoom()
    }
    // The conversation starts once the guest can hear the assistant (room bridge up, or fallback).
    this.maybeOpen()
  }

  private maybeOpen(): void {
    if (!this.openingPending || this.ended || this.listenOnly) return
    if (this.deps.room && !this.roomAudio && !this.roomFailed) return
    this.openingPending = false
    this.enqueue({ kind: 'start' })
  }

  private async sendRoomToken(): Promise<void> {
    if (!this.deps.room || !this.roomId) return
    try {
      // As long as this session can still run, plus a minute: not hours (the token is not revocable).
      const ttlSeconds = Math.min(ROOM_TOKEN_TTL, Math.max(60, Math.ceil(this.state.secondsLeft) + 60))
      const t = await this.deps.room.token({ roomId: this.roomId, role: 'guest', ttlSeconds })
      this.send({ type: 'room', applicationId: t.applicationId, sessionId: t.sessionId, token: t.token, expiresAt: t.expiresAt })
    } catch (err) {
      this.log.warn('room token failed', { sessionId: this.id, error: errorInfo(err) })
    }
  }

  /** The room cannot carry the call: back to the device socket, and close the room so nothing keeps running. */
  private fallBackFromRoom(): void {
    if (this.roomFailed) return
    this.roomFailed = true
    this.roomAudio = null
    this.listenOnly = false
    this.roomUnsub?.()
    this.roomUnsub = null
    const roomId = this.roomId
    if (roomId && this.deps.room && !this.roomRecording?.active) {
      this.roomId = null
      this.deps.room.close(roomId).catch(() => {})
    }
    this.send({ type: 'error', code: 'room_unavailable', message: 'Using the direct connection' })
    this.maybeOpen()
  }

  private async connectRoomAudio(): Promise<void> {
    const room = this.deps.room!
    const pending = room.connectAudio({ roomId: this.roomId!, sampleRate: ROOM_RATE, include: 'guest' })
    let audio: LiveRoomAudio
    try {
      audio = await withTimeout(pending, this.deps.config.roomConnectTimeoutMs, 'room audio did not connect')
    } catch (err) {
      // If it still comes up later, nobody uses it: close it right away.
      pending.then((late) => late.close(), () => {})
      throw err
    }
    if (this.ended || this.roomFailed) return audio.close()
    this.roomAudio = audio
    audio.onAudio(pcm => {
      if (this.roomAudio !== audio || !this.socket || !this.helloSeen || !this.checkAccess()) return
      this.voiceIn?.push(pcm)
    })
    audio.onClose(() => {
      if (this.roomAudio !== audio) return
      this.roomAudio = null
      this.resetNativePlayback()
      if (this.ended) return
      // The bridge may be reconnected for the same room.
      this.log.info('room audio closed, reconnecting', { sessionId: this.id })
      void this.connectRoomAudio().catch((err) => {
        this.log.warn('room audio reconnect failed', { sessionId: this.id, error: errorInfo(err) })
        this.fallBackFromRoom()
      })
    })
  }

  /** Staff present: stop talking and only listen. Staff gone: one sentence, then carry on. */
  private setColleague(present: boolean): void {
    if (this.ended || this.listenOnly === present) return
    this.listenOnly = present
    this.closeVoiceIn()
    if (this.socket && this.helloSeen) this.openVoiceIn()
    this.cancelVisualTurn()
    this.send({ type: 'colleague', present })
    this.deps.sink.progress({ type: 'colleague_changed', sessionId: this.id, caseRef: this.brief.caseRef, at: iso(this.now()), present })
    if (present) {
      this.closeConversation()
      this.send({ type: 'audio_flush' })
      this.stopSpeaking()
      this.brainAbort?.abort()
      this.events = []
      this.history.push({ role: 'event', text: 'A colleague from the team joined the call. The assistant only listens.' })
    } else if (this.openingPending) {
      this.maybeOpen()
    } else if (this.deps.openConversation) {
      this.openConversation()
    } else {
      this.history.push({ role: 'event', text: 'The colleague left the call. The assistant continues.' })
      this.queueSay(this.brief.language.startsWith('en') ? 'I am back. Let us continue where we left off.' : 'Ich bin wieder da. Machen wir weiter, wo wir waren.')
    }
    this.pushState()
  }

  /** One archive per session: only with the recordRoom switch, the guest's consent and the camera on. */
  private async startRoomRecording(): Promise<void> {
    if (!this.deps.config.recordRoom || !this.deps.room || !this.roomId || this.roomRecording || !this.consent || !this.state.cameraOn) return
    this.roomRecording = { recordingId: '', active: true } // reserve, avoid a double start
    // The archive may be running before the provider answers: the indicator goes on first.
    const en = this.brief.language.startsWith('en')
    this.setRecording(true, en ? 'Recording is starting' : 'Aufnahme startet')
    try {
      const { recordingId, stopPending } = await this.deps.room.startRecording(this.roomId)
      this.roomRecording = { recordingId, active: true, ...(stopPending ? { unconfirmed: true } : {}) }
      // Camera off or consent withdrawn while the archive was starting: stop it right away.
      if (stopPending || !this.state.cameraOn || !this.consent || this.ended) return void this.stopRoomRecording()
      this.setRecording(true, en ? 'Call recording' : 'Aufzeichnung des Gesprächs')
      this.log.info('room recording started', { sessionId: this.id })
    } catch (err) {
      this.roomRecording = null
      this.log.error('room recording did not start', { sessionId: this.id, error: errorInfo(err) })
      if (!this.ended) this.setRecording(this.recordingActive())
    }
  }

  /**
   * Stops the archive. The indicator stays on ("stopping") until the provider confirms; a failed stop is retried
   * with backoff. If it never confirms, the recording counts as running (indicator on) and an error is logged.
   */
  private stopRoomRecording(): Promise<void> {
    const r = this.roomRecording
    const room = this.deps.room
    if (this.roomStopping) return this.roomStopping
    if (!room || !r?.active || !r.recordingId) return Promise.resolve()
    r.stopping = true
    this.setRecording(true, this.brief.language.startsWith('en') ? 'Stopping the recording' : 'Aufnahme wird beendet')
    const base = this.deps.config.stopRetryBaseMs
    const retries = 5
    this.roomStopping = (async () => {
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          const res = await withTimeout(room.stopRecording(r.recordingId), 10_000, 'stopRecording')
          if (res.durationSeconds !== undefined) r.durationSeconds = res.durationSeconds
          if (res.recordingId) { r.recordingId = res.recordingId; r.unconfirmed = false }
          if (this.archiveRetry) clearTimeout(this.archiveRetry)
          r.active = false
          r.stopping = false
          this.log.info('room recording stopped', { sessionId: this.id, attempts: attempt + 1 })
          if (!this.ended) this.setRecording(this.recordingActive())
          return
        } catch (err) {
          this.log.warn('stopping the room recording failed', { sessionId: this.id, attempt: attempt + 1, error: errorInfo(err) })
          if (attempt < retries) await sleep(base * 2 ** attempt)
        }
      }
      r.stopping = false
      this.log.error('room recording stop not confirmed: it may still be running', { sessionId: this.id })
      if (!this.ended) {
        this.setRecording(true, this.brief.language.startsWith('en') ? 'Recording stop unconfirmed' : 'Aufnahmestopp noch nicht bestätigt')
        if (this.archiveRetry) clearTimeout(this.archiveRetry)
        this.archiveRetry = setTimeout(() => { void this.stopRoomRecording() }, 60_000)
        this.archiveRetry.unref()
      }
    })().finally(() => (this.roomStopping = null))
    return this.roomStopping
  }

  /**
   * Text passes the reservation redactor before display or storage, then the local pattern filter.
   * The local microphone recognizer supplies guest text. A redactor that fails
   * drops the text rather than letting it through unredacted.
   */
  private redactGuest(text: string): string {
    let t = text
    if (this.deps.redact) {
      try {
        t = this.deps.redact(t)
      } catch (err) {
        this.log.warn('host redactor failed, text dropped', { sessionId: this.id, error: errorInfo(err) })
        return ''
      }
    }
    return redactPersonalData(t, this.brief.language)
  }

  private stopAllCapture(reason: string, opts: { discard?: boolean } = {}): void {
    // Stills (and anything else not yet taken) are cancelled at once.
    for (const p of [...this.pending.values()]) if (p.captureId !== this.clip?.captureId) this.failCapture(p, reason)
    // A running clip gets a stop that the device has to confirm; the indicator stays on until then.
    if (this.clip) {
      const pendingStop = this.pending.get(this.clip.captureId)
      if (opts.discard && pendingStop) pendingStop.discard = true
      if (opts.discard) this.clip.discard = true
      void this.stopClip(reason)
    }
    void this.stopRoomRecording()
  }

  /** The guest withdraws consent: nothing new is captured, running captures stop, clip bytes are not kept. */
  withdrawConsent(): void {
    if (!this.consent) return
    this.consent = false
    this.log.info('recording consent withdrawn', { sessionId: this.id })
    this.stopAllCapture('consent withdrawn', { discard: true })
  }

  /** For a team screen: is anything being captured right now, is the camera on, is a colleague in the room. */
  status(): { recording: boolean; cameraOn: boolean; colleague: boolean; consent: boolean } {
    return { recording: this.recordingActive(), cameraOn: this.state.cameraOn, colleague: this.listenOnly, consent: this.consent }
  }

  private recordingActive(): boolean {
    return this.pending.size > 0 || !!this.clip || !!this.roomRecording?.active
  }

  private closeConversation(): void {
    const conversation = this.conversation
    this.conversation = null
    this.conversationReady = false
    if (conversation) this.finishing = false
    conversation?.close()
  }

  private openConversation(): void {
    const open = this.deps.openConversation
    if (!open || this.conversation || !this.socket || !this.helloSeen || this.ended || this.listenOnly || !this.checkAccess()) return
    let roomOutput = new Resampler(NATIVE_AUDIO_RATE, ROOM_RATE)
    let conversation: Conversation
    const current = () => this.conversation === conversation && !!this.socket && !this.listenOnly && !this.ended && this.checkAccess()
    const reviewWork = this.deps.sink.canReviewCompletedWork?.(this.brief.caseRef, this.id) === true
    const callbacks: Parameters<OpenConversation>[1] = {
      reviewWork,
      replacementRemedy: () => this.deps.sink.replacementRemedy?.(this.brief.caseRef, this.id),
      context: () => this.brainContext(),
      redact: text => this.redactGuest(text),
      cameraOn: () => this.state.cameraOn,
      guestSpeaking: () => this.voiceIn?.isSpeaking?.() === true,
      active: current,
      ready: () => { if (current()) { this.conversationReady = true; this.pushState() } },
      audio: pcm => {
        if (current()) this.playNativeAudio(pcm, roomOutput)
      },
      ...(this.deps.voiceOut.name !== 'mock' && { readCheckedReply: async (text, signal) => {
        if (!current() || signal.aborted) return false
        const voice = this.deps.voiceOut
        const remedy = this.deps.sink.replacementRemedy?.(this.brief.caseRef, this.id)
        const rate = voice.supportedRates?.includes(NATIVE_AUDIO_RATE) ? NATIVE_AUDIO_RATE : voice.sampleRate
        const resample = rate === NATIVE_AUDIO_RATE ? undefined : new Resampler(rate, NATIVE_AUDIO_RATE)
        let played = false
        let stream: VoiceOutStream | undefined
        const cancel = () => stream?.cancel()
        signal.addEventListener('abort', cancel, { once: true })
        try {
          stream = voice.speak(text, { language: this.brief.language, sampleRate: rate }, pcm => {
            if (!current() || signal.aborted || !pcm.byteLength || remedy !== this.deps.sink.replacementRemedy?.(this.brief.caseRef, this.id)) return
            played = true
            this.playNativeAudio(resample ? resample.process(pcm) : pcm, roomOutput)
          })
          this.speaking = stream
          await stream.done
          return played
        } catch (err) {
          this.log.warn('checked reply synthesis failed', { sessionId: this.id, error: errorInfo(err) })
          return played
        } finally {
          signal.removeEventListener('abort', cancel)
          if (this.speaking === stream) this.speaking = null
        }
      } }),
      turnComplete: played => {
        if (!current()) return
        if (this.deps.audioOnly && played === false) void this.end('error')
        else this.finishNativeAudioTurn()
      },
      transcript: (speaker, raw) => {
        if (speaker !== 'assistant' || !current()) return
        const text = this.redactGuest(raw)
        if (!text) return
        // The telephone controller uses final guest captions for an immediate transfer.
        // A later human call has its own consent and notes.
        if (!this.deps.audioOnly) {
          this.transcript.push({ speaker, text, at: iso(this.now()) })
          this.history.push({ role: speaker, text })
        }
        this.send({ type: 'caption', speaker, text, final: true })
      },
      interrupt: () => {
        if (!current()) return
        roomOutput = new Resampler(NATIVE_AUDIO_RATE, ROOM_RATE)
        this.stopSpeaking()
        this.send({ type: 'audio_flush' })
        this.pushState()
      },
      compareCleanliness: (slot, frame) => {
        const epoch = this.visualEpoch
        const active = () => current() && this.state.cameraOn && this.visualEpoch === epoch && !this.finishing &&
          (!frame || frame.at >= this.cleaningSceneChangedAt)
        return this.cleaning.compare({ brief: this.brief, reviewWork, sessionId: this.id, slot, frame,
          now: performance.now(), active, sink: this.deps.sink, redact: text => this.redactGuest(text) })
      },
      tool: async (raw, frameTs) => {
        if (!current() || this.finishing) return false
        const scope = { brief: this.brief, instructedSteps: this.instructed }
        const decision = checkToolCall(raw, scope)
        if (this.deps.audioOnly && decision.ok && !audioPhoneTool(decision.call.tool)) return false
        if (!decision.ok || decision.call.tool === 'say') return false
        if (decision.call.tool === 'finish' && decision.call.reason === 'complete' &&
          (this.cleaning.busy || (!this.deps.audioOnly && reviewWork && this.brief.category === 'cleanliness' &&
            !this.cleaning.verifiedVisitSince(this.cleaningSceneChangedAt)))) return false
        if (this.brief.category === 'cleanliness' && decision.call.tool === 'report_fact' && decision.call.key === 'cleanliness.media_verdict') return false
        const cleaned = this.redactToolCall(decision.call)
        const safe = checkToolCall(cleaned, scope)
        if (!safe.ok) return false
        await this.apply(safe.call, { frameTs })
        return true
      },
      failed: () => { if (current()) void this.end('error') },
    }
    try {
      conversation = open(this.brief, callbacks, this.deps.audioOnly)
      this.conversation = conversation
    } catch {
      void this.end('error')
    }
  }

  private voiceEpoch = 0

  private closeVoiceIn(): void {
    this.voiceEpoch++
    this.voiceIn?.close()
    this.voiceIn = null
  }

  private openVoiceIn(): void {
    const speaker = this.socket
    const epoch = this.voiceEpoch
    const current = () => epoch === this.voiceEpoch && !!speaker && this.socket === speaker && !this.ended && this.helloSeen && this.checkAccess()
    const active = () => current() && !this.listenOnly
    this.voiceIn = this.deps.voiceIn.open(
      { language: this.brief.language, category: this.brief.category },
      {
        onSpeechStart: () => {
          if (!current()) return
          this.conversation?.interrupt?.()
          this.guestSpeakingUntil = this.now() + 1800
          this.cancelVisualTurn()
          if (this.speaking || this.hasNativePlayback()) {
            this.log.debug('barge-in', { sessionId: this.id })
            this.stopSpeaking()
            this.send({ type: 'audio_flush' })
            this.pushState()
          }
        },
        onPartial: (text) => {
          if (!current()) return
          this.guestSpeakingUntil = this.now() + 1800
          const clean = this.redactGuest(text)
          if (clean) this.send({ type: 'caption', speaker: 'guest', text: clean, final: false })
        },
        onFinal: (text, emotion) => {
          if (!current()) return
          const sink = this.deps.sink
          if (!emotion || !active() || !sink.guestVoiceTurn || this.deps.audioOnly) {
            this.onGuestText(text)
            return
          }
          const messageId = randomUUID()
          const clean = this.onGuestText(text, messageId, false)
          if (!clean && text.trim()) return
          void sink.guestVoiceTurn({ caseRef: this.brief.caseRef, sessionId: this.id, messageId, text: clean ?? '', emotion }, active)
            .then(status => {
              if (!active()) return
              if (status === 'handover') return this.guestHandoff(clean ?? '')
              if (status === 'accepted' && clean) this.enqueue({ kind: 'utterance', text: clean })
            }).catch(err => {
              this.log.warn('guest voice turn could not be saved', { sessionId: this.id, error: errorInfo(err) })
              if (active()) void this.end('error')
            })
        },
        onError: err => {
          this.log.warn('voice in error', { sessionId: this.id, error: errorInfo(err) })
          if (err instanceof LocalVoiceBusy || err instanceof LocalVoiceUnclear) {
            const prompt = this.brief.language.startsWith('de')
              ? 'Kannst du bitte den letzten Satz wiederholen?'
              : 'Could you repeat your last sentence, please?'
            if (active() && !this.speechQueue.some(item => item.text === prompt)) this.queueSay(prompt)
          } else if (this.deps.audioOnly && active()) void this.end('error')
        },
      },
    )
  }

  private setCamera(on: boolean, fromClient: boolean): void {
    if (this.state.cameraOn === on) return
    this.state.cameraOn = on
    if (on) {
      this.watchUntil = this.now() + this.deps.config.watchWindowMs
      void this.startRoomRecording()
    } else {
      this.cancelVisualTurn()
      this.frame = null
      this.changedViewPending = false
      this.lastObservedImage = null
      this.stopAllCapture('camera off')
    }
    this.deps.sink.progress({ type: 'camera_changed', sessionId: this.id, caseRef: this.brief.caseRef, at: iso(this.now()), on })
    this.pushState()
    if (fromClient) {
      this.history.push({ role: 'event', text: on ? 'Guest turned the camera on.' : 'Guest turned the camera off.' })
      this.enqueue({ kind: 'camera', on })
    }
  }

  private onChoice(id: string): void {
    const current = this.choices
    if (!current) return
    const choice = current.choices.find((c) => c.id === id)
    if (!choice) return
    this.choices = null
    this.send({ type: 'caption', speaker: 'guest', text: choice.label, final: true })
    this.transcript.push({ speaker: 'guest', text: choice.label, at: iso(this.now()) })
    this.history.push({ role: 'guest', text: `(chose "${choice.label}")` })
    this.enqueue({ kind: 'choice', id: choice.id, label: choice.label })
  }

  private guestHandoff(text: string): Promise<void> {
    return this.conversation?.warnBeforeHandoff?.(text) ? this.finish([], 'needs_human') : this.end('needs_human')
  }

  private onGuestText(rawText: string, messageId?: string, dispatch = true): string | undefined {
    this.guestSpeakingUntil = 0
    const text = this.redactGuest(rawText.trim()).slice(0, this.deps.config.limits.maxTextChars)
    if (!text) return
    this.send({ type: 'caption', speaker: 'guest', text, final: true })
    if (!this.deps.audioOnly) {
      this.transcript.push({ speaker: 'guest', text, at: iso(this.now()), ...(messageId && { messageId }) })
      this.history.push({ role: 'guest', text })
    }
    if (this.listenOnly) return // A colleague is already in this call.
    if (this.deps.requestsTeamAudio?.(text)) {
      void this.guestHandoff(text)
      return
    }
    // A spoken answer to an open question closes the choice card; the brain matches it.
    if (this.choices) this.choices = null
    if (dispatch) this.enqueue({ kind: 'utterance', text })
    return text
  }

  private onPoint(m: Extract<LiveClientMessage, { type: 'point' }>): void {
    if (!this.state.cameraOn) return
    if (!this.allow('frame')) return
    if (Math.ceil((m.jpegBase64.length * 3) / 4) > this.deps.config.limits.maxFrameBytes) return
    this.watchUntil = this.now() + this.deps.config.watchWindowMs
    if (this.listenOnly) return
    this.cleaningSceneChangedAt = performance.now()
    const pct = (n: number) => `${Math.round(n * 100)}%`
    const via = m.source === 'hand' ? 'with their hand' : 'on screen'
    const desc = m.mode === 'circle' ? `Guest circled an area around (${pct(m.x)}, ${pct(m.y)}) ${via}.` : `Guest pointed at (${pct(m.x)}, ${pct(m.y)}) ${via}.`
    this.history.push({ role: 'event', text: desc })
    this.enqueue({
      kind: 'point',
      mode: m.mode,
      source: m.source,
      x: m.x,
      y: m.y,
      ...(m.box ? { box: m.box } : {}),
      frame: { jpegBase64: m.jpegBase64, ts: m.ts, width: m.width, height: m.height, ageMs: 0 },
    })
  }

  // -------------------------------------------------------------------------------------------
  // Brain loop
  // -------------------------------------------------------------------------------------------

  private enqueue(event: BrainEvent): void {
    if (this.ended || this.finishing) return
    if (this.deps.openConversation) {
      if (event.kind === 'start') this.openConversation()
      else this.conversation?.event(event)
      return
    }
    if (this.listenOnly && event.kind !== 'captured') return
    if (event.kind === 'utterance' || event.kind === 'choice' || event.kind === 'point') this.cancelVisualTurn()
    if (event.kind === 'observe' && this.events.some((e) => e.kind === 'observe')) return
    if (event.kind === 'point') {
      const existing = this.events.findIndex((e) => e.kind === 'point')
      if (existing >= 0) {
        this.events[existing] = event
        void this.runBrain()
        return
      }
    }
    this.events.push(event)
    void this.runBrain()
  }

  private async runBrain(): Promise<void> {
    if (this.brainBusy) return
    this.brainBusy = true
    this.pushState()
    try {
      while (this.events.length && !this.ended && !this.finishing) {
        // Real events first; a pending observe is dropped when something else is waiting.
        const idx = this.events.findIndex((e) => e.kind !== 'observe')
        const event = idx >= 0 ? this.events.splice(idx, 1)[0]! : this.events.shift()!
        if (idx >= 0) this.events = this.events.filter((e) => e.kind !== 'observe')
        const changedScene = event.kind === 'observe' && event.sceneChanged === true
        const visual = event.kind === 'observe' || event.kind === 'point' || (event.kind === 'camera' && event.on && this.frame !== null)
        const epoch = this.visualEpoch
        this.activeVisualTurn = visual
        const previousImage = this.lastObservedImage
        if (event.kind === 'observe' || (event.kind === 'camera' && event.on && this.frame)) {
          this.lastObservedFrameAt = this.frame?.at ?? 0
          this.lastObservedImage = this.frame?.jpegBase64 ?? null
          this.changedViewPending = false
        }
        const baseCtx = this.brainContext()
        const ctx = event.kind === 'point' ? { ...baseCtx, frame: event.frame } :
          changedScene && previousImage ? { ...baseCtx, previousImage } : baseCtx
        const frameTs = ctx.frame?.ts
        if (changedScene || (event.kind === 'camera' && event.on && ctx.frame) || event.kind === 'start' || event.kind === 'utterance') {
          const preferRoomRate = this.roomAudio && this.deps.voiceOut.supportedRates?.includes(ROOM_RATE)
          this.deps.voiceOut.prepare?.({ language: this.brief.language, ...(preferRoomRate ? { sampleRate: ROOM_RATE } : {}) })
        }
        this.brainAbort = new AbortController()
        const timer = setTimeout(() => this.brainAbort?.abort(), this.deps.config.brainTimeoutMs)
        let raw: unknown[] = []
        const t0 = this.now()
        // The guest is waiting for an answer: if the brain is slow, say a short "one moment" first.
        const saysBefore = this.saysQueued
        const filler =
          this.deps.config.fillerAfterMs > 0 && (event.kind === 'utterance' || event.kind === 'choice')
            ? setTimeout(() => {
                if (this.saysQueued === saysBefore && !this.speaking && !this.listenOnly && !this.ended) this.sayFiller()
              }, this.deps.config.fillerAfterMs)
            : null
        try {
          raw = await this.deps.brain.decide(event, ctx, this.brainAbort.signal, (late) => {
            if (epoch === this.visualEpoch && this.state.cameraOn && !this.listenOnly) void this.applyLate(late, frameTs)
          })
          if (visual && epoch !== this.visualEpoch) continue
          this.brainFailures = 0
        } catch (err) {
          if (visual && epoch !== this.visualEpoch) continue
          this.brainFailures++
          this.log.warn('brain failed', { sessionId: this.id, event: event.kind, error: errorInfo(err), failures: this.brainFailures })
          // The guest must never sit in silence at the start: try the opening once more, then greet without the brain.
          if (event.kind === 'start' && this.brainFailures < 3) {
            if (this.brainFailures === 1) this.events.unshift(event)
            else
              this.queueSay(this.brief.language.startsWith('en')
                ? 'Hello, I am the digital assistant of your apartment. What happened? You can also turn on the camera right away.'
                : 'Hallo, ich bin der digitale Assistent deiner Unterkunft. Was ist passiert? Du kannst auch gleich die Kamera einschalten.')
          }
          if (this.brainFailures >= 3) {
            this.queueSay(this.brief.language.startsWith('en')
              ? 'Sorry, I am having technical trouble. Our team will take over from here.'
              : 'Entschuldige, ich habe gerade technische Probleme. Unser Team übernimmt ab hier.')
            void this.finish(['Live session stopped after repeated technical errors.'], 'error')
            break
          }
        } finally {
          clearTimeout(timer)
          if (filler) clearTimeout(filler)
          this.brainAbort = null
          this.activeVisualTurn = false
        }
        this.log.debug('brain decided', { sessionId: this.id, event: event.kind, ms: this.now() - t0, calls: raw.length })
        let supersedesSpeech = changedScene || (event.kind === 'camera' && event.on && !!ctx.frame)
        for (const r of raw) {
          if (this.ended || this.finishing || !this.checkAccess()) break
          const check = checkToolCall(r, { brief: this.brief, instructedSteps: this.instructed })
          if (!check.ok) {
            this.log.warn('tool call dropped', { sessionId: this.id })
            continue
          }
          if (supersedesSpeech && check.call.tool === 'say') {
            // The browser may still have seconds of older PCM buffered after the server finished sending it.
            this.stopSpeaking()
            this.send({ type: 'audio_flush' })
            supersedesSpeech = false
          }
          await this.apply(this.redactToolCall(check.call), { frameTs, visual })
        }
      }
    } finally {
      this.brainBusy = false
      if (!this.ended) {
        this.pushState()
        if (this.changedViewPending) this.observeCamera()
      }
    }
  }

  /** Walk a validated, bounded tool call and mask guest PII before updating the screen or the case. */
  private redactToolCall<T>(call: T): T {
    return JSON.parse(JSON.stringify(call, (key, value: unknown) => {
      if (typeof value === 'string') return this.redactGuest(value)
      if (key === 'value' && typeof value === 'number' && this.redactGuest(String(value)) !== String(value)) return null
      return value
    }))
  }

  /** Tool calls a brain delivers after decide() returned (e.g. a highlight box from a second model call). */
  private async applyLate(raw: unknown[], frameTs?: number): Promise<void> {
    for (const r of raw) {
      if (this.ended || this.finishing || !this.checkAccess()) return
      const check = checkToolCall(r, { brief: this.brief, instructedSteps: this.instructed })
      if (!check.ok) {
        this.log.warn('late tool call dropped', { sessionId: this.id })
        continue
      }
      if (check.call.tool === 'finish') continue // only the main loop may end a session
      await this.apply(this.redactToolCall(check.call), { frameTs })
    }
  }

  private brainContext(): BrainContext {
    const t = this.now()
    const frame =
      this.state.cameraOn && this.frame
        ? { jpegBase64: this.frame.jpegBase64, ts: this.frame.ts, width: this.frame.width, height: this.frame.height, ageMs: t - this.frame.at, ...(this.frame.detail ? {detail: this.frame.detail} : {}) }
        : null
    return {
      brief: this.brief,
      state: { ...this.state },
      facts: [...this.facts].map(([key, v]) => ({ key, ...v })),
      activeStepId: this.lastInstruction?.stepId,
      instructedSteps: [...this.instructed],
      stepResults: [...this.stepResults].map(([stepId, v]) => ({ stepId, ...v })),
      capturedEvidence: [...this.evidenceDone],
      stillsTaken: this.stills.length,
      clipActive: !!this.clip,
      choices: this.choices,
      history: this.history.slice(-24),
      frame,
      elapsedSeconds: this.started ? Math.round((t - this.startedAt) / 1000) : 0,
      secondsLeft: this.state.secondsLeft,
      recordingConsent: this.consent,
    }
  }

  // -------------------------------------------------------------------------------------------
  // Tool execution
  // -------------------------------------------------------------------------------------------

  /** origin.frameTs: the frame the brain looked at when it produced this call. */
  private async apply(call: LiveToolCall, origin?: { frameTs?: number; visual?: boolean }): Promise<void> {
    const t = this.now()
    const conversation = this.conversation
    switch (call.tool) {
      case 'say':
        this.queueSay(call.text, origin?.visual)
        break
      case 'request_camera':
        this.state.cameraRequested = true
        this.watchUntil = t + this.deps.config.watchWindowMs
        this.history.push({ role: 'event', text: 'Assistant asked for the camera.' })
        this.pushState()
        break
      case 'guide':
        this.lastGuide = { instruction: call.instruction, ...(call.target ? { target: call.target } : {}) }
        this.watchUntil = t + this.deps.config.watchWindowMs
        this.send({ type: 'guide', ...this.lastGuide })
        this.history.push({ role: 'event', text: `Assistant guided: ${call.instruction}${call.target ? ` (${call.target})` : ''}` })
        break
      case 'highlight': {
        if (!this.state.cameraOn) break
        const ttlMs = call.ttlMs ?? 5000
        // The device freezes the frame with this timestamp and draws the box on it (freeze-frame highlight).
        const frameTs = origin?.frameTs ?? this.frame?.ts ?? 0
        this.highlight = { box: call.box, label: call.label, frameTs, until: t + ttlMs }
        this.send({ type: 'highlight', box: call.box, label: call.label, frameTs: this.highlight.frameTs, ttlMs })
        break
      }
      case 'clear_highlight':
        this.highlight = null
        this.send({ type: 'clear_highlight' })
        break
      case 'capture_still':
        await this.waitForSpeech(30_000) // Let “hold still” finish before taking the photograph.
        if (this.ended || this.listenOnly || conversation !== this.conversation) break
        this.requestStill(call)
        break
      case 'start_clip':
        await this.waitForSpeech(30_000)
        if (this.ended || this.listenOnly || conversation !== this.conversation) break
        this.startClip(call)
        break
      case 'stop_clip':
        await this.stopClip('assistant')
        break
      case 'report_fact':
        this.facts.set(call.key, { value: call.value, confidence: call.confidence })
        this.history.push({ role: 'event', text: `Fact recorded: ${call.key} = ${JSON.stringify(call.value)}` })
        this.deps.sink.progress({ type: 'fact_reported', sessionId: this.id, caseRef: this.brief.caseRef, at: iso(t), key: call.key })
        break
      case 'instruct_step': {
        const step = this.brief.selfHelp.find((s) => s.id === call.stepId)!
        this.instructed.add(step.id)
        this.lastInstruction = { stepId: step.id, text: step.instruction }
        this.watchUntil = t + this.deps.config.watchWindowMs
        this.send({ type: 'instruction', stepId: step.id, text: step.instruction })
        this.history.push({ role: 'event', text: `Assistant asked the guest to try step ${step.id}.` })
        break
      }
      case 'report_step_result':
        this.stepResults.set(call.stepId, { worked: call.worked, observation: call.observation })
        if (this.lastInstruction?.stepId === call.stepId) this.lastInstruction = null
        this.history.push({ role: 'event', text: `Step ${call.stepId} result: ${call.worked === null ? 'unclear' : call.worked ? 'worked' : 'did not work'}` })
        this.deps.sink.progress({ type: 'step_result', sessionId: this.id, caseRef: this.brief.caseRef, at: iso(t), stepId: call.stepId, worked: call.worked })
        break
      case 'show_steps':
        this.state.steps = call.steps.map((s) => ({ ...s }))
        this.pushState()
        break
      case 'offer_choices':
        this.choices = { prompt: call.prompt, choices: call.choices.map((c) => ({ ...c })) }
        this.send({ type: 'choices', prompt: call.prompt, choices: this.choices.choices })
        this.history.push({ role: 'event', text: `Assistant offered choices: ${call.choices.map((c) => `${c.id}="${c.label}"`).join(', ')}` })
        break
      case 'finish':
        await this.finish(call.summary, call.reason)
        break
    }
  }

  /** A short acknowledgement while the brain thinks; spoken and shown, but not part of history or transcript. */
  private sayFiller(): void {
    const de = !this.brief.language.startsWith('en')
    const phrases = de ? ['Okay, einen Moment.', 'Verstehe, Moment.', 'Gut, einen Augenblick.'] : ['Okay, one moment.', 'Got it, one moment.', 'Alright, just a second.']
    this.fillerIndex = (this.fillerIndex + 1) % phrases.length
    this.speechQueue.push({ text: phrases[this.fillerIndex]!, filler: true })
    if (!this.speechLoop) this.speechLoop = this.runSpeech().finally(() => (this.speechLoop = null))
  }

  private queueSay(copy: string, visual = false): void {
    const text = this.redactGuest(guardIssueReply(copy, this.brief.language).text)
    if (!text) return
    this.saysQueued++
    this.speechQueue.push({ text, filler: false, visual })
    this.history.push({ role: 'assistant', text })
    if (!this.speechLoop) this.speechLoop = this.runSpeech().finally(() => (this.speechLoop = null))
  }

  private async runSpeech(): Promise<void> {
    while (this.speechQueue.length && !this.ended) {
      const { text, filler, visual } = this.speechQueue.shift()!
      this.speakingVisual = visual === true
      this.send({ type: 'caption', speaker: 'assistant', text, final: true })
      if (!filler) this.transcript.push({ speaker: 'assistant', text, at: iso(this.now()) })
      const room = this.roomAudio
      if (!this.socket && !room) continue
      let stream: VoiceOutStream
      if (room) {
        const vo = this.deps.voiceOut
        const direct = vo.supportedRates?.includes(ROOM_RATE) ?? vo.sampleRate === ROOM_RATE
        const rs = direct ? null : new Resampler(vo.sampleRate, ROOM_RATE)
        stream = vo.speak(text, { language: this.brief.language, ...(direct ? { sampleRate: ROOM_RATE } : {}) }, (pcm) => room.write(rs ? rs.process(pcm) : pcm))
      } else {
        stream = this.deps.voiceOut.speak(text, { language: this.brief.language }, (pcm) => this.send(pcm))
      }
      this.speaking = stream
      this.pushState()
      try {
        await stream.done
        // In a room the bridge plays in real time: wait until the sentence was actually heard.
        if (room && this.speaking === stream) await withTimeout(room.whenPlayed(), 60_000, 'whenPlayed').catch(() => {})
      } catch (err) {
        this.log.warn('voice out failed', { sessionId: this.id, error: errorInfo(err) })
      } finally {
        if (this.speaking === stream) this.speaking = null
      }
    }
    if (!this.ended) this.pushState()
  }

  private interruptVisualSpeech(): void {
    this.speechQueue = this.speechQueue.filter(item => !item.visual)
    if (this.speakingVisual) {
      this.speaking?.cancel()
      this.speaking = null
      this.speakingVisual = false
      this.roomAudio?.clear()
      this.send({ type: 'audio_flush' })
    }
  }

  private hasNativePlayback(): boolean {
    return this.nativeTurnTimer !== null || this.nativeRoomDrain !== null || performance.now() < this.nativePlaysUntil
  }

  private playNativeAudio(pcm: Uint8Array, roomOutput: Resampler): void {
    if (!pcm.byteLength || pcm.byteLength % 2) return
    const wasSpeaking = this.hasNativePlayback()
    const now = performance.now()
    // The device's PCM player starts 40 ms ahead. A fast provider must not schedule unbounded audio there.
    const end = Math.max(this.nativePlaysUntil, now + (this.roomAudio ? 0 : 40)) + pcm.byteLength * 1000 / (2 * NATIVE_AUDIO_RATE)
    if (end - now > MAX_NATIVE_PLAYOUT_MS) {
      void this.end('error')
      return
    }
    this.nativePlaysUntil = end
    if (this.roomAudio) this.roomAudio.write(roomOutput.process(pcm))
    else this.send(pcm)
    // A blocking tool call can precede the provider's turnComplete. A quiet stream must still drain.
    if (this.nativeTurnTimer) clearTimeout(this.nativeTurnTimer)
    this.nativeTurnTimer = setTimeout(() => this.finishNativeAudioTurn(), 750)
    if (!wasSpeaking) this.pushState()
  }

  private finishNativeAudioTurn(): void {
    if (!this.nativeTurnTimer) return
    clearTimeout(this.nativeTurnTimer)
    this.nativeTurnTimer = null
    const room = this.roomAudio
    if (!room || this.nativeRoomDrain) return
    const drain = withTimeout(room.whenPlayed(), MAX_NATIVE_PLAYOUT_MS + 1000, 'room playback')
    this.nativeRoomDrain = drain
    void drain.then(() => {
      if (this.nativeRoomDrain !== drain) return
      this.nativeRoomDrain = null
      // The audio connector confirms the last frame was sent. Give it time to reach the guest before CLEAR.
      this.nativePlaysUntil = Math.max(this.nativePlaysUntil, performance.now() + ROOM_PLAYOUT_TAIL_MS)
    }, () => {
      if (this.nativeRoomDrain === drain) void this.end('error')
    })
  }

  private resetNativePlayback(): void {
    if (this.nativeTurnTimer) clearTimeout(this.nativeTurnTimer)
    this.nativeTurnTimer = null
    this.nativeRoomDrain = null
    this.nativePlaysUntil = 0
  }

  private stopSpeaking(): void {
    this.resetNativePlayback()
    this.speechQueue = []
    if (this.speaking) {
      this.speaking.cancel()
      this.speaking = null
    }
    this.roomAudio?.clear()
  }

  private async waitForSpeech(maxMs: number): Promise<void> {
    const conversation = this.conversation
    const until = performance.now() + maxMs
    while (!this.ended && conversation === this.conversation &&
           (this.speechLoop || this.speaking || this.hasNativePlayback()) && performance.now() < until) await sleep(50)
  }

  // -------------------------------------------------------------------------------------------
  // Captures
  // -------------------------------------------------------------------------------------------

  private captureBlocked(): string | null {
    if (!this.consent) return 'no recording consent'
    if (!this.state.cameraOn) return 'camera is off'
    if (!this.socket) return 'not connected'
    return null
  }

  private requestStill(call: Extract<LiveToolCall, { tool: 'capture_still' }>): void {
    const blocked = this.captureBlocked() ?? (this.stills.length >= this.brief.limits.maxStills ? 'still limit reached' : null)
    if (blocked) {
      this.log.info('still not taken', { sessionId: this.id, reason: blocked })
      this.enqueue({ kind: 'captured', what: 'still', label: call.label, evidenceId: call.evidenceId, ok: false, reason: blocked })
      return
    }
    const captureId = randomUUID()
    const p: PendingCapture = {
      captureId,
      kind: 'still',
      label: call.label,
      evidenceId: call.evidenceId,
      room: call.room,
      box: call.box,
      requestedAt: this.now(),
      timer: setTimeout(() => this.failCapture(p, 'device did not answer'), this.deps.config.captureTimeoutMs),
    }
    this.pending.set(captureId, p)
    this.setRecording(true, call.label)
    this.send({ type: 'capture', captureId, kind: 'still', label: call.label })
  }

  private startClip(call: Extract<LiveToolCall, { tool: 'start_clip' }>): void {
    const blocked = this.captureBlocked() ?? (this.clip ? 'a clip is already running' : null)
    if (blocked) {
      this.log.info('clip not started', { sessionId: this.id, reason: blocked })
      this.enqueue({ kind: 'captured', what: 'clip', label: call.label, evidenceId: call.evidenceId, ok: false, reason: blocked })
      return
    }
    const captureId = randomUUID()
    const max = this.brief.limits.maxClipSeconds
    this.clip = {
      captureId,
      label: call.label,
      evidenceId: call.evidenceId,
      startedAtSeconds: this.elapsed(),
      stopRequested: false,
      stopTimer: setTimeout(() => void this.stopClip('max length'), max * 1000),
    }
    this.watchUntil = this.now() + this.deps.config.watchWindowMs
    this.setRecording(true, call.label)
    this.send({ type: 'capture', captureId, kind: 'clip_start', label: call.label, maxSeconds: max })
  }

  private async stopClip(why: string): Promise<void> {
    const c = this.clip
    if (!c || c.stopRequested) return
    c.stopRequested = true
    clearTimeout(c.stopTimer)
    this.log.debug('clip stop', { sessionId: this.id, why })
    const p: PendingCapture = {
      captureId: c.captureId,
      kind: 'clip',
      label: c.label,
      evidenceId: c.evidenceId,
      requestedAt: this.now(),
      timer: setTimeout(() => this.retryClipStop(p, 1), this.deps.config.captureTimeoutMs),
      ...(c.discard ? { discard: true } : {}),
    }
    this.pending.set(c.captureId, p)
    // Camera off on the device ends its recorder, so nothing is left to confirm.
    if (this.socket && this.state.cameraOn) this.send({ type: 'capture', captureId: c.captureId, kind: 'clip_stop', label: c.label })
    else this.failCapture(p, why)
  }

  /** The device has not confirmed the clip stop (no upload): ask again with backoff, the indicator stays on. */
  private retryClipStop(p: PendingCapture, attempt: number): void {
    if (!this.pending.has(p.captureId) || this.ended) return
    if (!this.socket || !this.state.cameraOn) return this.failCapture(p, 'camera off')
    if (attempt > 3) {
      this.log.error('clip stop not confirmed by the device', { sessionId: this.id })
      return this.failCapture(p, 'device did not upload the clip')
    }
    this.log.warn('clip stop not confirmed, asking again', { sessionId: this.id, attempt })
    this.send({ type: 'capture', captureId: p.captureId, kind: 'clip_stop', label: p.label })
    p.timer = setTimeout(() => this.retryClipStop(p, attempt + 1), this.deps.config.stopRetryBaseMs * 2 ** (attempt - 1) + this.deps.config.captureTimeoutMs)
  }

  private failCapture(p: PendingCapture, reason: string): void {
    if (!this.pending.delete(p.captureId)) return
    clearTimeout(p.timer)
    if (p.kind === 'clip') this.clip = null
    this.setRecording(this.recordingActive())
    this.log.info('capture failed', { sessionId: this.id, kind: p.kind, reason })
    this.enqueue({ kind: 'captured', what: p.kind, label: p.label, evidenceId: p.evidenceId, ok: false, reason })
  }

  private setRecording(active: boolean, label?: string): void {
    // A new label while recording (for example "stopping") is shown too.
    if (this.state.recording === active && (!active || !label || label === this.recordingLabel)) return
    const changed = this.state.recording !== active
    this.state.recording = active
    this.recordingLabel = active ? (label ?? this.recordingLabel) : ''
    this.send({ type: 'recording', active, ...(label ? { label } : {}) })
    if (changed) this.pushState()
  }

  private async onStill(m: Extract<LiveClientMessage, { type: 'still' }>): Promise<void> {
    const p = this.pending.get(m.captureId)
    if (!p || p.kind !== 'still') return
    this.pending.delete(m.captureId)
    clearTimeout(p.timer)
    const bytes = Buffer.from(m.jpegBase64, 'base64')
    if (!isJpeg(bytes) || bytes.byteLength > this.deps.config.limits.maxStillBytes) {
      this.setRecording(this.recordingActive())
      this.enqueue({ kind: 'captured', what: 'still', label: p.label, evidenceId: p.evidenceId, ok: false, reason: 'invalid image' })
      return
    }
    // Keep an evidence still only if it shows what it claims to show (any brain can mislabel a picture).
    const wanted = p.evidenceId ? this.brief.wantedEvidence.find((e) => e.id === p.evidenceId) : undefined
    if (wanted && this.deps.config.verifyEvidence && this.deps.brain.verifyEvidence) {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 8_000)
      const visible = await this.deps.brain.verifyEvidence(m.jpegBase64, wanted.description, ctrl.signal).catch(() => null)
      clearTimeout(timer)
      if (this.ended || !this.checkAccess() || !this.state.cameraOn || !this.consent) return
      if (visible === false) {
        this.log.info('evidence still rejected: not visible', { sessionId: this.id, evidenceId: p.evidenceId })
        this.history.push({ role: 'event', text: `Still for ${p.evidenceId} not kept: "${wanted.description}" is not visible in the picture.` })
        this.setRecording(this.recordingActive())
        this.enqueue({ kind: 'captured', what: 'still', label: p.label, evidenceId: p.evidenceId, ok: false, reason: `not visible in the picture: ${wanted.description}` })
        return
      }
    }
    try {
      const { mediaRef } = await this.deps.sink.storeMedia({ caseRef: this.brief.caseRef, bytes: new Uint8Array(bytes), mime: 'image/jpeg', kind: 'photo' })
      const still: LiveStill = { mediaRef, label: p.label, atSeconds: this.elapsed() }
      if (p.room) still.room = p.room
      if (p.evidenceId) still.evidenceId = p.evidenceId
      if (p.box) still.box = p.box
      this.stills.push(still)
      this.markEvidence(p.evidenceId)
      this.send({ type: 'still_captured', label: p.label, ...(p.evidenceId ? { evidenceId: p.evidenceId } : {}) })
      this.deps.sink.progress({ type: 'evidence_captured', sessionId: this.id, caseRef: this.brief.caseRef, at: iso(this.now()), evidenceId: p.evidenceId, mediaRef })
      this.history.push({ role: 'event', text: `Still captured: ${p.label}` })
      this.enqueue({ kind: 'captured', what: 'still', label: p.label, evidenceId: p.evidenceId, ok: true })
    } catch (err) {
      this.log.error('storing still failed', { sessionId: this.id, error: errorInfo(err) })
      this.enqueue({ kind: 'captured', what: 'still', label: p.label, evidenceId: p.evidenceId, ok: false, reason: 'storage failed' })
    } finally {
      this.setRecording(this.recordingActive())
    }
  }

  private async onClip(m: Extract<LiveClientMessage, { type: 'clip' }>): Promise<void> {
    const p = this.pending.get(m.captureId)
    const c = this.clip
    if (!p || p.kind !== 'clip' || !c || c.captureId !== m.captureId) return
    this.pending.delete(m.captureId)
    clearTimeout(p.timer)
    this.clip = null
    if (p.discard || c.discard) {
      // The device confirmed the stop; consent was withdrawn, so the bytes are dropped unseen.
      this.log.info('clip discarded: consent withdrawn', { sessionId: this.id })
      this.setRecording(this.recordingActive())
      this.enqueue({ kind: 'captured', what: 'clip', label: p.label, evidenceId: p.evidenceId, ok: false, reason: 'consent withdrawn' })
      return
    }
    const bytes = Buffer.from(m.dataBase64, 'base64')
    const mime = m.mime.toLowerCase()
    if (!CLIP_MIME.test(mime) || bytes.byteLength === 0 || bytes.byteLength > this.deps.config.limits.maxClipBytes) {
      this.setRecording(this.recordingActive())
      this.enqueue({ kind: 'captured', what: 'clip', label: p.label, evidenceId: p.evidenceId, ok: false, reason: 'invalid clip' })
      return
    }
    try {
      const { mediaRef } = await this.deps.sink.storeMedia({ caseRef: this.brief.caseRef, bytes: new Uint8Array(bytes), mime: mime.split(';')[0]!, kind: 'video' })
      const clip: LiveClip = {
        mediaRef,
        label: p.label,
        fromSeconds: c.startedAtSeconds,
        toSeconds: Math.max(c.startedAtSeconds, Math.min(this.elapsed(), c.startedAtSeconds + Math.ceil(m.durationMs / 1000))),
      }
      if (p.evidenceId) clip.evidenceId = p.evidenceId
      this.clips.push(clip)
      this.markEvidence(p.evidenceId)
      this.deps.sink.progress({ type: 'evidence_captured', sessionId: this.id, caseRef: this.brief.caseRef, at: iso(this.now()), evidenceId: p.evidenceId, mediaRef })
      this.history.push({ role: 'event', text: `Clip recorded: ${p.label}` })
      this.enqueue({ kind: 'captured', what: 'clip', label: p.label, evidenceId: p.evidenceId, ok: true })
    } catch (err) {
      this.log.error('storing clip failed', { sessionId: this.id, error: errorInfo(err) })
      this.enqueue({ kind: 'captured', what: 'clip', label: p.label, evidenceId: p.evidenceId, ok: false, reason: 'storage failed' })
    } finally {
      this.setRecording(this.recordingActive())
    }
  }

  private markEvidence(evidenceId?: string): void {
    if (!evidenceId) return
    this.evidenceDone.add(evidenceId)
    const e = this.state.evidence.find((x) => x.id === evidenceId)
    if (e) e.done = true
    this.pushState()
  }

  // -------------------------------------------------------------------------------------------
  // Time
  // -------------------------------------------------------------------------------------------

  private elapsed(): number {
    return this.started ? Math.round((this.now() - this.startedAt) / 100) / 10 : 0
  }

  private tick(): void {
    if (this.ended || !this.started || !this.checkAccess()) return
    const t = this.now()
    this.state.secondsLeft = Math.max(0, Math.round(this.brief.limits.maxSeconds - (t - this.startedAt) / 1000))
    if (this.highlight && this.highlight.until <= t) this.highlight = null
    if (this.state.secondsLeft <= 0 && !this.listenOnly) {
      void this.end('timeout')
      return
    }
    if (!this.timeLowSent && this.state.secondsLeft <= 30) {
      this.timeLowSent = true
      this.enqueue({ kind: 'time_low', secondsLeft: this.state.secondsLeft })
    }
    if (this.socket) this.pushState()
    this.observeCamera()
  }

  private cancelVisualTurn(): void {
    this.visualEpoch++
    this.cleaningSceneChangedAt = performance.now()
    this.changedViewPending = false
    if (this.visualTimer) clearTimeout(this.visualTimer)
    this.visualTimer = null
    this.interruptVisualSpeech()
    this.events = this.events.filter(event => event.kind !== 'observe' && event.kind !== 'point')
    if (this.activeVisualTurn) this.brainAbort?.abort()
  }

  private observeCamera(): void {
    if (this.deps.openConversation) return
    // A heartbeat refreshes the live picture for spoken questions. Seeing the same indicator again
    // does not start a new turn or repeat a previous question. Older devices have no change signal.
    if (this.frame?.changeKnown && !this.changedViewPending) return
    const t = this.now()
    const duringPrompt = t < this.watchUntil
    const repeatCheck = duringPrompt && t - this.lastObserveTick >= this.deps.config.observeEveryMs * 3
    const freshFrame = this.frame && this.frame.at > this.lastObservedFrameAt &&
      (this.frame.jpegBase64 !== this.lastObservedImage || repeatCheck)
    if (!this.state.cameraOn || !freshFrame || this.listenOnly || this.finishing || this.ended ||
      this.brainBusy || this.guestSpeakingUntil > t) return
    if (!this.changedViewPending && (!duringPrompt && t - this.lastObserveTick < 8_000 || this.speaking)) return

    const delay = this.deps.config.observeEveryMs - (t - this.lastObserveTick)
    if (delay > 0) {
      if (this.changedViewPending && !this.visualTimer) this.visualTimer = setTimeout(() => {
        this.visualTimer = null
        this.observeCamera()
      }, delay)
      return
    }
    this.lastObserveTick = t
    this.enqueue({ kind: 'observe', sceneChanged: this.changedViewPending })
  }

  // -------------------------------------------------------------------------------------------
  // End
  // -------------------------------------------------------------------------------------------

  private async finish(summary: string[], reason: LiveEndReason): Promise<void> {
    if (this.finishing || this.ended) return
    this.finishing = true
    const conversation = this.conversation
    if (this.clip) await this.stopClip('finish')
    // Let pending uploads arrive and the last sentence be spoken.
    const until = this.now() + this.deps.config.captureTimeoutMs
    while (this.pending.size && this.now() < until && this.socket && conversation === this.conversation) await sleep(50)
    if (conversation !== this.conversation) return
    // A native tool call and its first sound chunk can arrive in adjacent provider messages.
    if (conversation && !this.hasNativePlayback()) await sleep(150)
    if (conversation !== this.conversation) return
    await this.waitForSpeech(20_000)
    if (this.ended || conversation !== this.conversation) return
    this.summary = summary.map((s) => s.trim()).filter(Boolean)
    await this.end(reason)
  }

  /** Ends the session and hands the result to the case engine. Safe to call more than once. */
  async end(reason: LiveEndReason): Promise<void> {
    if (this.archiveRetry) clearTimeout(this.archiveRetry)
    if (this.ended) return
    this.ended = true
    if (this.conversation && (!this.finishing || this.hasNativePlayback())) this.send({ type: 'audio_flush' })
    this.closeConversation()
    this.endReason = reason
    this.endedAt = this.now()
    this.cancelVisualTurn()
    this.brainAbort?.abort()
    this.stopSpeaking()
    this.voiceIn?.close()
    this.voiceIn = null
    if (this.tickTimer) clearInterval(this.tickTimer)
    if (this.graceTimer) clearTimeout(this.graceTimer)
    if (this.helloTimer) clearTimeout(this.helloTimer)
    if (this.clip) clearTimeout(this.clip.stopTimer)
    for (const p of this.pending.values()) clearTimeout(p.timer)
    this.pending.clear()
    this.clip = null
    this.frame = null
    this.lastObservedImage = null
    this.state.recording = false
    this.state.cameraOn = false
    this.pushState()
    this.send({ type: 'ended', reason })
    this.deps.sink.progress({ type: 'ended', sessionId: this.id, caseRef: this.brief.caseRef, at: iso(this.endedAt), reason })
    this.deps.brain.close?.()
    await this.closeRoom()
    const result = this.result()
    try {
      await this.deps.sink.completed(result)
    } catch (err) {
      this.log.error('sink.completed failed', { sessionId: this.id, error: errorInfo(err) })
    }
    const s = this.socket
    this.socket = null
    if (s) setTimeout(() => s.close(1000), 250)
    this.log.info('session ended', { sessionId: this.id, reason, stills: this.stills.length, clips: this.clips.length, facts: this.facts.size })
    this.deps.onEnded?.(this.id)
  }

  private async closeRoom(): Promise<void> {
    const room = this.deps.room
    if (!room) return
    this.roomUnsub?.()
    this.roomUnsub = null
    const audio = this.roomAudio
    this.roomAudio = null
    audio?.close()
    if (this.roomStopping) await this.roomStopping
    // Still running (or a stop was never confirmed): stop it now, with the same retries. Never mark it stopped
    // without the provider's confirmation; stopRoomRecording logs an error if it does not come.
    if (this.roomRecording?.active && this.roomRecording.recordingId) await this.stopRoomRecording()
    if (this.roomId) await room.close(this.roomId).catch((err) => this.log.warn('closing the room failed', { error: errorInfo(err) }))
  }

  result(): LiveInspectionResult {
    const wanted = this.brief.wantedEvidence.map((e) => e.id)
    return {
      sessionId: this.id,
      caseRef: this.brief.caseRef,
      startedAt: iso(this.startedAt || this.createdAt),
      endedAt: iso(this.endedAt || this.now()),
      endReason: this.endReason ?? 'error',
      facts: [...this.facts].map(([key, v]) => ({ key, value: v.value, confidence: v.confidence })),
      selfHelp: [...this.stepResults].map(([stepId, v]) => ({ stepId, worked: v.worked, observation: v.observation })),
      stills: this.stills.map((s) => ({ ...s })),
      clips: this.clips.map((c) => ({ ...c })),
      transcript: this.transcript.map((t) => ({ ...t })),
      summary: [...this.summary],
      ...(this.cleaning.result ? { cleanlinessComparison: { ...this.cleaning.result } } : {}),
      missingEvidence: wanted.filter((id) => !this.evidenceDone.has(id)),
      ...(this.roomRecording?.recordingId && !this.roomRecording.unconfirmed
        ? { roomRecording: { recordingId: this.roomRecording.recordingId, ...(this.roomRecording.durationSeconds !== undefined ? { durationSeconds: this.roomRecording.durationSeconds } : {}) } }
        : {}),
    }
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what}: timeout after ${ms} ms`)), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      },
    )
  })
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function isJpeg(b: Buffer): boolean {
  return b.byteLength > 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
}
