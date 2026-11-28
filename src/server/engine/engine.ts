import type {
  Actor,
  CaseId,
  CoreDeps,
  Engine,
  EngineDeps,
  EngineIo,
  EventEnvelope,
  LanguageTag,
  LiveInspectionResult,
  MediaId,
  NewEvent,
  ReservationId,
  WorldState,
} from '@core/contracts'
import { briefForProvider } from './live-brief'
import { createLoop } from './loop'
import { createSerialQueue } from './queue'
import { asEvents, describeError, guarded } from './util'

/** The engine as the composition root holds it: the contract plus the demo reset and the live hand-back. */
export interface EngineHandle extends Engine {
  /** Waits for the queue, forgets everything in memory and replays the store (after the demo cleared it). */
  reset(): Promise<void>
  /** Takes over the result of a finished live session (called by the live sink). */
  completeLiveSession(result: LiveInspectionResult): Promise<void>
}

const DEFAULT_LANGUAGE: LanguageTag = 'en'
const LIVE_ACTOR: Actor = { kind: 'agent', component: 'live' }

export function coreDepsOf(deps: EngineDeps): CoreDeps {
  return {
    directory: deps.directory,
    playbooks: deps.playbooks,
    policyRules: deps.policyRules,
    clock: deps.clock,
    ids: deps.ids,
    state: deps.core.state,
    playbook: deps.core.playbook,
    policy: deps.core.policy,
    knowledge: deps.core.knowledge,
  }
}

function openerOf(source: 'guest' | 'import' | 'proactive', reservationId: ReservationId): Actor {
  if (source === 'import') return { kind: 'agent', component: 'import' }
  if (source === 'proactive') return { kind: 'agent', component: 'proactive' }
  return { kind: 'guest', reservationId }
}

function stillOpen(world: WorldState): CaseId[] {
  return Object.values(world.cases)
    .filter((caseState) => caseState.status !== 'resolved')
    .map((caseState) => caseState.id)
}

export function createEngineWithIo(deps: EngineDeps, io: EngineIo): EngineHandle {
  const { core, logger } = deps
  const coreDeps = coreDepsOf(deps)
  const loop = createLoop(deps, io, coreDeps)
  const queue = createSerialQueue()
  let stopped = false

  function serial<T>(job: () => Promise<T>): Promise<T> {
    if (stopped) return Promise.reject(new Error('the engine has been stopped'))
    return queue.run(job)
  }

  function caseOf(caseId: CaseId) {
    return loop.world().cases[caseId]
  }

  async function openCase(input: Parameters<Engine['openCase']>[0]): Promise<CaseId> {
    return serial(async () => {
      const reservation = deps.directory.getReservation(input.reservationId)
      if (reservation === undefined) throw new Error('unknown reservation')
      if (reservation.status === 'cancelled') throw new Error('the reservation is cancelled')
      const unit = deps.directory.getUnit(reservation.unitId)
      if (unit === undefined) throw new Error('the reservation names an unknown unit')
      const source = input.source ?? 'guest'
      const caseId = deps.ids.next('case')
      const language = input.language ?? deps.directory.getGuest(reservation.guestId)?.language ?? DEFAULT_LANGUAGE
      await loop.run([
        {
          actor: openerOf(source, reservation.id),
          payload: {
            type: 'case.opened',
            caseId,
            reservationId: reservation.id,
            unitId: unit.id,
            buildingId: unit.buildingId,
            channel: input.channel,
            language,
            source,
          },
        },
      ])
      return caseId
    })
  }

  async function ingestGuestMedia(input: Parameters<Engine['ingestGuestMedia']>[0]): ReturnType<Engine['ingestGuestMedia']> {
    return serial(async () => {
      if (caseOf(input.caseId) === undefined) return { ok: false, reason: 'unknown_case' }
      try {
        const stored = await io.storeGuestMedia(input, loop.world())
        if (!stored.ok) return { ok: false, reason: stored.reason }
        await loop.run(asEvents(stored.events))
        return { ok: true, mediaId: stored.mediaId }
      } catch (error) {
        logger.error('engine: storing guest media failed', { caseId: input.caseId, error: describeError(error) })
        return { ok: false, reason: 'store_failed' }
      }
    })
  }

  async function startVerification(input: Parameters<Engine['startVerification']>[0]): Promise<{ ok: boolean }> {
    return serial(async () => {
      const caseState = caseOf(input.caseId)
      if (caseState === undefined) return { ok: false }
      const effectId = deps.ids.next('effect')
      const stored = await loop.run([
        {
          actor: { kind: 'guest', reservationId: caseState.reservationId },
          payload: { type: 'verification.requested', caseId: input.caseId, purpose: input.purpose, channel: 'sms', effectId },
        },
      ])
      if (stored.length === 0) return { ok: false }
      const failed = stored.some(
        ({ payload }) =>
          (payload.type === 'outbound.failed' && payload.effectId === effectId) ||
          (payload.type === 'verification.completed' && payload.caseId === input.caseId && payload.purpose === input.purpose && !payload.ok),
      )
      return { ok: !failed }
    })
  }

  async function checkVerification(input: Parameters<Engine['checkVerification']>[0]): Promise<{ ok: boolean; reason?: string }> {
    return serial(async () => {
      if (caseOf(input.caseId) === undefined) return { ok: false, reason: 'unknown_case' }
      try {
        const result = await io.checkVerification(input, loop.world())
        await loop.run(asEvents(result.events))
        return result.reason === undefined ? { ok: result.ok } : { ok: result.ok, reason: result.reason }
      } catch (error) {
        logger.error('engine: verification check failed', { caseId: input.caseId, error: describeError(error) })
        return { ok: false, reason: 'check_failed' }
      }
    })
  }

  async function handleContractorMessages(messages: Parameters<Engine['handleContractorMessages']>[0]): Promise<void> {
    await serial(async () => {
      const events = await guarded(logger, 'contractor intake', () => io.intakeContractorMessages(messages, loop.world()), { messages: messages.length })
      await loop.run(events)
    })
  }

  async function tick(): Promise<void> {
    await serial(async () => {
      const world = loop.world()
      const events = [
        ...(await guarded(logger, 'reconciler.tick', () => core.reconciler.tick(world, coreDeps))),
        ...(
          await Promise.all(
            stillOpen(world).map((caseId) => guarded(logger, 'signals.evaluate', () => core.signals.evaluate(world, caseId, coreDeps), { caseId })),
          )
        ).flat(),
        ...(await guarded(logger, 'proactive.scan', () => core.proactive.scan(world, coreDeps))),
      ]
      await loop.run(events)
    })
  }

  async function startLiveSession(input: { caseId: CaseId }): ReturnType<Engine['startLiveSession']> {
    return serial(async () => {
      const live = deps.extensions.live
      if (!deps.config.features.liveInspection) return { ok: false, reason: 'feature_off' }
      if (live === undefined) return { ok: false, reason: 'not_available' }
      const caseState = caseOf(input.caseId)
      if (caseState === undefined) return { ok: false, reason: 'unknown_case' }
      try {
        const redact = deps.security.redactor.forReservation(caseState.reservationId)
        const brief = briefForProvider(core.decision.liveBrief(loop.world(), input.caseId, coreDeps), input.caseId, redact)
        const session = await live.create(brief)
        await loop.run([{ actor: LIVE_ACTOR, payload: { type: 'live.session_started', caseId: input.caseId, sessionId: session.sessionId } }])
        return { ok: true, sessionId: session.sessionId, sessionToken: session.sessionToken }
      } catch (error) {
        logger.error('engine: live session could not start', { caseId: input.caseId, error: describeError(error) })
        return { ok: false, reason: 'live_failed' }
      }
    })
  }

  async function completeLiveSession(result: LiveInspectionResult): Promise<void> {
    await serial(async () => {
      const caseId = result.caseRef as CaseId
      const caseState = caseOf(caseId)
      // A result is taken over once: a repeated delivery of the same session finds it completed already.
      const session = caseState?.liveSession
      if (caseState === undefined || session?.sessionId !== result.sessionId || session.status !== 'started') {
        logger.warn('engine: live result for no matching session ignored', { sessionId: result.sessionId })
        return
      }
      // Only media that the sink stored for this very case may be attached.
      const own = new Set<string>(caseState.media.filter((media) => media.origin === 'live_session').map((media) => media.mediaId))
      const keep = (ref: string): ref is MediaId => own.has(ref)
      const mediaIds = {
        stills: result.stills.map((still) => still.mediaRef).filter(keep),
        clips: result.clips.map((clip) => clip.mediaRef).filter(keep),
      }
      const events = await guarded(logger, 'decision.absorbLiveResult', () => core.decision.absorbLiveResult(loop.world(), caseId, result, mediaIds, coreDeps), {
        caseId,
      })
      await loop.run(events)
    })
  }

  async function replay(): Promise<void> {
    await loop.load()
    await loop.run([])
  }

  async function stop(): Promise<void> {
    if (stopped) return
    // Refuse new work first; whatever is already queued still finishes.
    stopped = true
    await queue.idle()
    try {
      await deps.sinks.analytics.flush()
      await deps.sinks.analytics.close()
    } catch (error) {
      logger.error('engine: analytics sink did not close cleanly', { error: describeError(error) })
    }
    try {
      await deps.store.close?.()
    } catch (error) {
      logger.error('engine: event store did not close cleanly', { error: describeError(error) })
    }
  }

  return {
    start: () => serial(replay),
    stop,
    reset: () => serial(replay),
    submit: (events: NewEvent[]): Promise<EventEnvelope[]> => serial(() => loop.run(events)),
    world: () => loop.world(),
    eventsOfCase: (caseId) => loop.eventsOfCase(caseId),
    subscribe: (listener) => loop.subscribe(listener),
    tick,
    openCase,
    ingestGuestMedia,
    startVerification,
    checkVerification,
    interpretStaffAnswer: (input) => serial(() => io.interpretStaffAnswer(input, loop.world())),
    handleContractorMessages,
    startLiveSession,
    completeLiveSession,
  }
}
