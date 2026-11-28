import { randomUUID } from 'node:crypto'
import type {
  Clock,
  LiveEndReason,
  LiveInspectionResult,
  LiveInspectionService,
  LiveSessionBrief,
  LiveSessionId,
  LiveSessionSink,
  LiveSessionState,
  LiveSocket,
  LiveStill,
} from '@core/contracts'

/**
 * A live inspection without camera or model. Sessions are created and attached like the real ones;
 * complete(sessionId) plays a canned inspection of a gas boiler whose display shows F.28 and reports it
 * through the sink, the only way results leave a live engine.
 */

export interface MockLiveInspection extends LiveInspectionService {
  /** Reports the canned result (boiler display F.28) for the session and ends it. */
  complete(sessionId: LiveSessionId): Promise<LiveInspectionResult>
}

export interface MockLiveOptions {
  clock?: Clock
  ttlSeconds?: number
}

interface Session {
  id: LiveSessionId
  token: string
  brief: LiveSessionBrief
  startedAt: string
  expiresAt: string
  ended: boolean
}

const systemClock: Clock = { now: () => new Date() }
const DEFAULT_TTL_SECONDS = 15 * 60
const ERROR_CODE = 'F.28'

/** A 1x1 baseline JPEG, so that whatever stores the still sees a real image type. */
const STILL_JPEG = Uint8Array.from(
  Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
    'base64',
  ),
)

const SUMMARY: Record<'de' | 'en', string[]> = {
  de: ['Die Therme zeigt den Fehler F.28.', 'Nach dem Zurücksetzen kam F.28 wieder.', 'Die Heizkörper bleiben kalt.'],
  en: ['The boiler display shows error F.28.', 'After the reset F.28 came back.', 'The radiators stay cold.'],
}

function languageOf(tag: string): 'de' | 'en' {
  return tag.toLowerCase().startsWith('de') ? 'de' : 'en'
}

function isCodeFact(spec: LiveSessionBrief['wantedFacts'][number]): boolean {
  return spec.type === 'text' && /\b(display|error|code|fehler)/i.test(`${spec.key.replace(/[._]/g, ' ')} ${spec.description}`)
}

function initialState(brief: LiveSessionBrief): LiveSessionState {
  return {
    phase: 'listening',
    cameraRequested: false,
    cameraOn: false,
    recording: false,
    evidence: brief.wantedEvidence.map(evidence => ({ id: evidence.id, description: evidence.description, done: false })),
    steps: [],
    secondsLeft: brief.limits.maxSeconds,
  }
}

export function createMockLiveInspection(sink: LiveSessionSink, options: MockLiveOptions = {}): MockLiveInspection {
  const clock = options.clock ?? systemClock
  const ttlMs = (options.ttlSeconds ?? DEFAULT_TTL_SECONDS) * 1000
  const sessions = new Map<LiveSessionId, Session>()
  let counter = 0
  const now = () => clock.now().toISOString()

  const byToken = (token: string): Session | undefined => [...sessions.values()].find(session => session.token === token)

  async function cannedStills(session: Session): Promise<LiveStill[]> {
    const evidence = session.brief.wantedEvidence[0]
    if (evidence === undefined || session.brief.limits.maxStills < 1) return []
    const { mediaRef } = await sink.storeMedia({ caseRef: session.brief.caseRef, bytes: STILL_JPEG, mime: 'image/jpeg', kind: 'photo' })
    sink.progress({ type: 'evidence_captured', sessionId: session.id, caseRef: session.brief.caseRef, at: now(), evidenceId: evidence.id, mediaRef })
    return [{ mediaRef, label: `Boiler display showing ${ERROR_CODE}`, room: 'hallway', evidenceId: evidence.id, box: { x: 0.35, y: 0.3, w: 0.3, h: 0.2 }, atSeconds: 42 }]
  }

  async function finish(session: Session, reason: LiveEndReason, canned: boolean): Promise<LiveInspectionResult> {
    session.ended = true
    const { brief } = session
    const stills = canned ? await cannedStills(session) : []
    const facts = canned ? brief.wantedFacts.filter(isCodeFact).map(spec => ({ key: spec.key, value: ERROR_CODE, confidence: 0.9 })) : []
    for (const fact of facts) sink.progress({ type: 'fact_reported', sessionId: session.id, caseRef: brief.caseRef, at: now(), key: fact.key })
    const resetSteps = canned ? brief.selfHelp.filter(step => /reset|zuruecksetz|entstoer/i.test(step.id)) : []
    const selfHelp = resetSteps.map(step => ({ stepId: step.id, worked: false, observation: `${ERROR_CODE} appeared again about a minute after the reset.` }))
    for (const step of selfHelp) sink.progress({ type: 'step_result', sessionId: session.id, caseRef: brief.caseRef, at: now(), stepId: step.stepId, worked: step.worked })
    const captured = new Set(stills.map(still => still.evidenceId))
    const endedAt = now()
    const result: LiveInspectionResult = {
      sessionId: session.id,
      caseRef: brief.caseRef,
      startedAt: session.startedAt,
      endedAt,
      endReason: reason,
      facts,
      selfHelp,
      stills,
      clips: [],
      transcript: canned
        ? [
            { speaker: 'assistant', text: languageOf(brief.language) === 'de' ? 'Bitte zeigen Sie mir das Display der Therme.' : 'Please show me the display of the boiler.', at: session.startedAt },
            { speaker: 'guest', text: languageOf(brief.language) === 'de' ? 'Da steht F.28.' : 'It says F.28.', at: endedAt },
          ]
        : [],
      summary: canned ? SUMMARY[languageOf(brief.language)] : [],
      missingEvidence: brief.wantedEvidence.filter(evidence => !captured.has(evidence.id)).map(evidence => evidence.id),
    }
    sink.progress({ type: 'ended', sessionId: session.id, caseRef: brief.caseRef, at: endedAt, reason })
    await sink.completed(result)
    return result
  }

  const active = (sessionId: LiveSessionId): Session => {
    const session = sessions.get(sessionId)
    if (session === undefined) throw new Error('mock live inspection: unknown session')
    if (session.ended) throw new Error('mock live inspection: session already ended')
    return session
  }

  return {
    async create(brief) {
      counter += 1
      const id = `mock-live-${String(counter).padStart(4, '0')}`
      const startedAt = now()
      const session: Session = { id, token: randomUUID(), brief, startedAt, expiresAt: new Date(clock.now().getTime() + ttlMs).toISOString(), ended: false }
      sessions.set(id, session)
      sink.progress({ type: 'started', sessionId: id, caseRef: brief.caseRef, at: startedAt })
      return { sessionId: id, sessionToken: session.token, expiresAt: session.expiresAt }
    },

    attach(sessionToken: string, socket: LiveSocket) {
      const session = byToken(sessionToken)
      if (session === undefined || session.ended || Date.parse(session.expiresAt) <= clock.now().getTime()) {
        socket.send({ type: 'error', code: 'invalid_session', message: 'This session is not available.' })
        socket.close(4401)
        return false
      }
      socket.send({ type: 'state', state: initialState(session.brief) })
      socket.onMessage(message => {
        if (message instanceof Uint8Array || message.type !== 'end' || session.ended) return
        void finish(session, 'complete', true).then(() => {
          socket.send({ type: 'ended', reason: 'complete' })
          socket.close()
        })
      })
      return true
    },

    async end(sessionId, reason) {
      const session = sessions.get(sessionId)
      if (session === undefined || session.ended) return
      await finish(session, reason, false)
    },

    async complete(sessionId) {
      return finish(active(sessionId), 'complete', true)
    },
  }
}
