import { createHash, randomBytes } from 'node:crypto'
import type {
  BrainFactory,
  LiveConfig,
  LiveEndReason,
  LiveInspectionService,
  LiveSessionBrief,
  LiveSessionId,
  LiveSessionSink,
  LiveSocket,
  LiveMediaRoom,
  Logger,
  VoiceIn,
  VoiceOut,
} from './types.ts'
import type { OpenConversation } from './brain/conversation.ts'
import { LiveSession } from './session.ts'
import { briefSchema } from './validate.ts'
import { looksPersonal } from './privacy.ts'

export interface ServiceParts {
  brainFactory: BrainFactory
  openConversation?: OpenConversation
  voiceIn: VoiceIn
  voiceOut: VoiceOut
  /** Optional media room (Vonage Video). */
  room?: LiveMediaRoom
}

interface Entry {
  session: LiveSession
  tokenHash: string
  expiresAt: number
  endHandled?: boolean
}

/** Session manager implementing the contract's LiveInspectionService. */
export class LiveInspectionManager implements LiveInspectionService {
  private sessions = new Map<LiveSessionId, Entry>()
  private byToken = new Map<string, LiveSessionId>()
  private cfg: LiveConfig
  private sink: LiveSessionSink
  private log: Logger
  private parts: ServiceParts
  private sweeper: ReturnType<typeof setInterval>

  constructor(opts: { config: LiveConfig; sink: LiveSessionSink; logger: Logger; parts: ServiceParts }) {
    this.cfg = opts.config
    this.sink = opts.sink
    this.log = opts.logger
    this.parts = opts.parts
    this.sweeper = setInterval(() => this.sweep(), 30_000)
    this.sweeper.unref?.() // never keeps a host process alive on its own
    this.sweeper.unref?.()
  }

  async create(brief: LiveSessionBrief, opts: NonNullable<Parameters<LiveInspectionService['create']>[1]> = {}): Promise<{ sessionId: LiveSessionId; sessionToken: string; expiresAt: string }> {
    const parsed = briefSchema.safeParse(brief)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw new Error(`invalid brief: ${issue?.path.join('.')} ${issue?.message}`)
    }
    // The contract forbids personal data in the brief; refuse rather than pass it to a model.
    // Generated case keys are routing metadata. A run of digits in a random hash is not guest speech.
    // Keep scanning every other field and any case reference outside the two generated formats.
    const generatedCase = /^(?:case-wa-[0-9a-f]{30}|cas_[A-Za-z0-9_-]{21}[AQgw])$/.test(brief.caseRef)
    const screened = generatedCase ? { ...brief, caseRef: '' } : brief
    if (looksPersonal(JSON.stringify(screened))) throw new Error('invalid brief: looks like it contains personal data')

    if (opts.audioOnly) {
      if (!this.parts.openConversation) throw new Error('Native voice conversation unavailable')
      brief = { ...brief, wantedEvidence: [], reference: [], limits: { ...brief.limits, maxStills: 0, maxClipSeconds: 0 } }
    }
    const session = new LiveSession(brief, {
      config: this.cfg,
      sink: this.sink,
      logger: this.log,
      brain: this.parts.brainFactory(brief),
      ...opts,
      openConversation: this.parts.openConversation,
      voiceIn: this.parts.voiceIn,
      voiceOut: this.parts.voiceOut,
      onEnded: (id) => this.scheduleRemoval(id),
      ...(!opts.audioOnly && this.parts.room ? { room: this.parts.room } : {}),
    })
    const token = randomBytes(32).toString('base64url')
    const tokenHash = hashToken(token)
    const expiresAt = Date.now() + this.cfg.tokenTtlSeconds * 1000
    this.sessions.set(session.id, { session, tokenHash, expiresAt })
    this.byToken.set(tokenHash, session.id)
    this.log.info('session created', { sessionId: session.id, caseRef: brief.caseRef, brain: this.cfg.brain, voice: this.cfg.voice })
    return { sessionId: session.id, sessionToken: token, expiresAt: new Date(expiresAt).toISOString() }
  }

  /** Returns false when the token is unknown or expired (the socket is closed); the transport can then drop it. */
  attach(sessionToken: string, socket: LiveSocket): boolean {
    const ext = socket
    const id = this.byToken.get(hashToken(sessionToken))
    const entry = id ? this.sessions.get(id) : undefined
    if (!entry) {
      ext.send({ type: 'error', code: 'invalid_token', message: 'Unknown or expired session' })
      ext.close(4401)
      return false
    }
    if ((!entry.session.hasStarted && Date.now() >= entry.expiresAt) || !entry.session.checkAccess()) {
      ext.send({ type: 'error', code: 'token_expired', message: 'Session link expired' })
      ext.close(4401)
      return false
    }
    entry.session.attach(ext)
    return true
  }

  hasSession(sessionId: LiveSessionId, includeFinishing = false): boolean {
    const entry = this.sessions.get(sessionId)
    if (!entry) return false
    const usable = !entry.session.isEnded && (entry.session.hasStarted || Date.now() < entry.expiresAt) && entry.session.checkAccess()
    return usable || (includeFinishing && entry.session.isEnded && !entry.endHandled)
  }

  async end(sessionId: LiveSessionId, reason: LiveEndReason): Promise<void> {
    await this.sessions.get(sessionId)?.session.end(reason)
  }

  /** For tests and the dev harness. */
  /** For a team screen: is anything captured right now (archive, clip, still), camera, colleague, consent. */
  status(sessionId: LiveSessionId): ReturnType<LiveSession['status']> | undefined {
    return this.sessions.get(sessionId)?.session.status()
  }

  get(sessionId: LiveSessionId): LiveSession | undefined {
    return this.sessions.get(sessionId)?.session
  }

  async close(): Promise<void> {
    clearInterval(this.sweeper)
    await Promise.all([...this.sessions.values()].map((e) => e.session.end('error')))
    this.parts.voiceOut.close?.()
  }

  private scheduleRemoval(id: LiveSessionId): void {
    const entry = this.sessions.get(id)
    if (entry) entry.endHandled = true
    // Keep ended sessions briefly so a late reconnect gets a clean "ended" instead of "unknown token".
    setTimeout(() => this.remove(id), 5 * 60_000).unref?.()
  }

  private remove(id: LiveSessionId): void {
    const e = this.sessions.get(id)
    if (!e) return
    this.sessions.delete(id)
    this.byToken.delete(e.tokenHash)
  }

  private sweep(): void {
    const t = Date.now()
    for (const [id, e] of this.sessions) {
      if (!e.session.hasStarted && t > e.expiresAt + 60_000) this.remove(id)
    }
  }
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}
