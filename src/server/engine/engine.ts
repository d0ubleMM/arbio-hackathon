import { canVerifyCompensation, currentServiceVoucher, serviceVoucherAcceptance } from '@core/compensation-request'
import { serviceBookingAllows } from '@core/service-recovery/state'
import { guestOwnsCase } from '@core/guest-access'
import { liveCaseAccessible } from '@core/live-access'
import { currentCleaningComparison } from '@core/live-cleanliness'
import { confirmedEntry } from '@core/decision/reactions/plan'
import { isoTime } from '@core/contracts'
import { PhotoPreparationBusy } from './io/photo-capacity'
import { stillBroken } from '../../core/wifi'
import { checkWifiTicket, wifiCheckDue } from '../wifi/ticket'
import type {
  Actor,
  CaseId,
  CaseState,
  CoreDeps,
  Engine,
  EngineDeps,
  EngineIo,
  EventEnvelope,
  LanguageTag,
  LiveEndReason,
  LiveInspectionResult,
  MediaId,
  NewEvent,
  ReservationId,
  VerificationPurpose,
  WorldState,
} from '@core/contracts'
import { briefForProvider } from './live-brief'
import { recentGuestChat } from '../voice/recent-guest-chat'
import { createLoop } from './loop'
import { createSerialQueue } from './queue'
import { asEvents, describeError, guarded } from './util'

/** The engine as the composition root holds it: the contract plus the demo reset and the live hand-back. */
export interface EngineHandle extends Engine {
  /** Waits for the queue, forgets everything in memory and replays the store (after the demo cleared it). */
  reset(clearDemoState?: () => Promise<void>, finishReset?: () => void): Promise<void>
  withMediaWriter(work: (world: WorldState) => Promise<void>): Promise<void>
  /** Takes over the result of a finished live session (called by the live sink). */
  completeLiveSession(result: LiveInspectionResult): Promise<void>
  /**
   * The provider recordings of the media rooms of a case's live sessions (only with room recording switched
   * on). Kept so that the team can attach or delete a recording; see RoomRecordingNote.
   */
  liveRecordingsOf(caseId: CaseId): RoomRecordingNote[]
}

/**
 * A room recording a live session left at the video provider. The event contract has no field for it yet
 * (live.session_completed carries stills and clips only), so the engine keeps the note in memory for the
 * life of the process and writes one log line with the ids, which survives a restart.
 */
export interface RoomRecordingNote {
  caseId: CaseId
  sessionId: string
  recordingId: string
  durationSeconds?: number
  endedAt: string
}

/** What the engine does with an upload before its queue, if the I/O offers it (createEngineIo does). */
export type EngineIoWithOptionalPreparation = EngineIo & {
  prepareGuestMedia?: (input: Parameters<Engine['ingestGuestMedia']>[0]) => Promise<number | void>
}

/** How long a new live session waits for the previous one of the same case to end. */
const END_PREVIOUS_SESSION_MS = 5_000
const MAX_RECORDING_NOTES = 500
const RECORDING_ID = /^[A-Za-z0-9._:-]{1,128}$/

const DEFAULT_LANGUAGE: LanguageTag = 'en'
const LIVE_ACTOR: Actor = { kind: 'agent', component: 'live' }

import { guestMediaReceipt, withinGuestMediaBudget } from './media-budget'

export function coreDepsOf(deps: EngineDeps): CoreDeps {
  return {
    directory: deps.directory,
    playbooks: deps.playbooks,
    policyRules: deps.policyRules,
    guestLiveVideoAvailable: deps.config.features.liveInspection && !!deps.extensions.live,
    clock: deps.clock,
    ids: deps.ids,
    ...(deps.config.guestHelpPhone ? {guestHelpPhone:deps.config.guestHelpPhone} : {}),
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

export function createEngineWithIo(deps: EngineDeps, io: EngineIoWithOptionalPreparation): EngineHandle {
  const { core, logger } = deps
  const coreDeps = coreDepsOf(deps)
  const loop = createLoop(deps, io, coreDeps)
  const queue = createSerialQueue()
  let stopped = false
  let resetIncomplete = false
  let recordings: RoomRecordingNote[] = []

  function serial<T>(job: () => Promise<T>, retryReset = false): Promise<T> {
    if (stopped) return Promise.reject(new Error('the engine has been stopped'))
    return queue.run(async () => {
      if (resetIncomplete && !retryReset) throw Error('Demo reset is incomplete')
      if (loop.needsReplay() && !retryReset) await loop.recover()
      return job()
    })
  }

  function assertReadable() {
    if (resetIncomplete || loop.needsReplay()) throw Error('Event state is being recovered')
  }

  function caseOf(caseId: CaseId) {
    return loop.world().cases[caseId]
  }

  async function openCase(input: Parameters<Engine['openCase']>[0]): Promise<CaseId> {
    return serial(async () => {
      const reservation = deps.directory.getReservation(input.reservationId)
      if (reservation === undefined) throw new Error('unknown reservation')
      if (input.expectedGuestId !== undefined && input.expectedGuestId !== reservation.guestId) throw new Error('reservation guest changed')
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
            guestId: reservation.guestId,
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

  async function ingestGuestMedia(...[input, when]: Parameters<Engine['ingestGuestMedia']>): ReturnType<Engine['ingestGuestMedia']> {
    // The re-encode of a video and the extraction of its sound take seconds. They run here, before the
    // queue, so that every other case is served meanwhile; the perception step inside the queue finds the
    // results ready. A stopped engine and an unknown case prepare nothing.
    const fits = (bytes: number) => withinGuestMediaBudget(loop.eventsOfCase(input.caseId), bytes, deps.policyRules.media.maxUploadBytes)
    const authorized = () => caseOf(input.caseId) !== undefined && (!when || when(loop.world()))
    const existing = () => input.sourceMessageId && guestMediaReceipt(loop.eventsOfCase(input.caseId), input.sourceMessageId)
    if (!authorized()) return { ok: false, reason: 'unknown_case' }
    const previous = existing()
    if (previous) return { ok: true, mediaId: previous }
    let bytesToStore = input.bytes.byteLength
    if (!fits(input.kind === 'photo' ? 0 : bytesToStore)) return { ok: false, reason: 'too_many' }
    if (!stopped && io.prepareGuestMedia) {
      try {
        const preparedSize = await io.prepareGuestMedia(input)
        if (typeof preparedSize === 'number') {
          if (preparedSize < 0) return { ok: false, reason: 'type_not_allowed' }
          bytesToStore = preparedSize
        }
      } catch (error) {
        if (error instanceof PhotoPreparationBusy) return { ok: false, reason: 'processing_busy' }
        if (input.kind === 'photo') return { ok: false, reason: 'type_not_allowed' }
        logger.warn('engine: media preparation failed', { caseId: input.caseId })
      }
    }
    return serial(async () => {
      if (!authorized()) return { ok: false, reason: 'unknown_case' }
      const committed = existing()
      if (committed) return { ok: true, mediaId: committed }
      if (!fits(bytesToStore)) return { ok: false, reason: 'too_many' }
      try {
        const stored = await io.storeGuestMedia(input, loop.world())
        if (!stored.ok) return { ok: false, reason: stored.reason }
        const before = loop.world().seq
        const receipt = (event: EventEnvelope) => event.payload.type === 'guest.media_received' &&
          event.payload.caseId === input.caseId && event.payload.mediaId === stored.mediaId
        const events = asEvents(stored.events).map(e => {
          const p = e.payload
          if (p.type !== 'guest.media_received' || p.mediaId !== stored.mediaId || p.caseId !== input.caseId) return e
          return { ...e, payload: { ...p, ...(input.sourceMessageId && { sourceMessageId: input.sourceMessageId }),
            ...(input.kind !== 'photo' && input.serviceReply !== undefined && { serviceReply: input.serviceReply }) } }
        })
        const records = authorized() ? await loop.run(events) : []
        if (!records.some(receipt)) {
          // If the writer lost the reply after committing, its durable receipt takes precedence.
          let after = before
          for (;;) {
            const batch = await deps.store.readFrom(after, 128)
            if (batch.some(receipt)) return { ok: true, mediaId: stored.mediaId }
            if (batch.length < 128) break
            after = batch[batch.length - 1]!.seq
          }
          const meta = await deps.media.getMeta(stored.mediaId)
          if (meta?.origin === 'guest' && meta.caseId === input.caseId) await deps.media.delete(stored.mediaId)
          return { ok: false, reason: 'store_failed' }
        }
        return { ok: true, mediaId: stored.mediaId }
      } catch (error) {
        logger.error('engine: storing guest media failed', { caseId: input.caseId, error: describeError(error) })
        return { ok: false, reason: 'store_failed' }
      }
    })
  }

  function voucherVerification(c: CaseState, purpose: VerificationPurpose) {
    if (purpose !== 'accept_compensation' || !currentServiceVoucher(c, 'accepted')) return
    const history = loop.eventsOfCase(c.id)
    const accepted = serviceVoucherAcceptance(c, history)
    const request = history.findLast(e => e.payload.type === 'verification.requested' && e.payload.purpose === purpose)
    if (accepted && request?.causedBy === accepted) return { accepted, requestId: request.id }
  }

  async function startVerification(...[input, stillAuthorized]: Parameters<Engine['startVerification']>): Promise<{ ok: boolean }> {
    return serial(async () => {
      const caseState = caseOf(input.caseId)
      if ((stillAuthorized && !stillAuthorized()) || !caseState || !guestOwnsCase(caseState,deps.directory.getReservation(caseState.reservationId)) || (input.purpose === 'accept_compensation' && !canVerifyCompensation(caseState))) return { ok: false }
      const entry = input.purpose === 'entry_consent' ? confirmedEntry(caseState, isoTime(deps.clock.now())) : undefined
      if (input.purpose === 'entry_consent' && !entry) return { ok: false }
      const voucher = voucherVerification(caseState, input.purpose)
      if (input.purpose === 'accept_compensation' && (caseState.status === 'resolved' || currentServiceVoucher(caseState, 'accepted')) &&
          (!voucher || !serviceBookingAllows(caseState, deps.directory.getReservation(caseState.reservationId)))) return { ok: false }
      const cause = entry?.confirmationId ?? voucher?.accepted
      const effectId = deps.ids.next('effect')
      const stored = await loop.run([
        {
          actor: { kind: 'guest', reservationId: caseState.reservationId },
          ...(cause && { causedBy: cause }),
          payload: { type: 'verification.requested', caseId: input.caseId, purpose: input.purpose, channel: 'sms', effectId },
        },
      ])
      if (stored.length === 0 ||
          (voucher && !serviceBookingAllows(caseState, deps.directory.getReservation(caseState.reservationId)))) return { ok: false }
      const failed = stored.some(
        ({ payload }) =>
          (payload.type === 'outbound.failed' && payload.effectId === effectId) ||
          (payload.type === 'verification.completed' && payload.caseId === input.caseId && payload.purpose === input.purpose && !payload.ok),
      )
      return { ok: !failed }
    })
  }

  async function checkVerification(...[input, stillAuthorized]: Parameters<Engine['checkVerification']>): Promise<{ ok: boolean; reason?: string }> {
    return serial(async () => {
      const caseState = caseOf(input.caseId)
      if (!caseState || !guestOwnsCase(caseState,deps.directory.getReservation(caseState.reservationId))) return { ok: false, reason: 'unknown_case' }
      if (input.purpose === 'accept_compensation' && !canVerifyCompensation(caseState)) return { ok: false, reason: 'not_requested' }
      const voucher = voucherVerification(caseState, input.purpose)
      if (input.purpose === 'accept_compensation' &&
          (caseState.status === 'resolved' || currentServiceVoucher(caseState, 'accepted')) && !voucher) return { ok: false, reason: 'not_requested' }
      if (voucher && input.requestEventId && input.requestEventId !== voucher.requestId) return { ok: false, reason: 'stale' }
      const authorized = () => {
        const stay = deps.directory.getReservation(caseState.reservationId)
        return guestOwnsCase(caseState, stay) && (!voucher || serviceBookingAllows(caseState, stay)) && (!stillAuthorized || stillAuthorized())
      }
      if (!authorized()) return { ok: false, reason: 'stale' }
      try {
        const check = voucher ? { ...input, requestEventId: voucher.requestId } : input
        const result = await io.checkVerification(check, loop.world())
        if (!authorized()) return { ok: false, reason: 'stale' }
        await loop.run(asEvents(result.events), {atomic:true})
        return result.reason === undefined ? { ok: result.ok } : { ok: result.ok, reason: result.reason }
      } catch (error) {
        logger.error('engine: verification check failed', { caseId: input.caseId, error: describeError(error) })
        return { ok: false, reason: 'check_failed' }
      }
    })
  }

  async function handleContractorMessages(...[messages, when]: Parameters<Engine['handleContractorMessages']>): Promise<void> {
    await serial(async () => {
      if (when && !when(loop.world())) return
      const events = await guarded(logger, 'contractor intake', () => io.intakeContractorMessages(messages, loop.world()), { messages: messages.length })
      if (when && !when(loop.world())) return
      await loop.run(events)
    })
  }

  async function tick(): Promise<void> {
    await serial(async () => {
      const world = loop.world()
      const due = Object.values(world.tickets).filter(t => wifiCheckDue(t, world, deps.clock.now().getTime())).slice(0, 3)
      const events = [
        ...(await Promise.all(due.map(t => guarded(logger, 'wifi.diagnosis', () => checkWifiTicket(t, world, deps))))).flat(),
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

  function runningLiveSession(caseId: CaseId, includeFinishing = false): string | undefined {
    const session = caseOf(caseId)?.liveSession
    if (session?.status !== 'started' || !session.sessionId) return undefined
    return deps.extensions.live?.hasSession?.(session.sessionId, includeFinishing) === false ? undefined : session.sessionId
  }

  async function endLiveSession(live: NonNullable<EngineDeps['extensions']['live']>, caseId: CaseId, sessionId: string, reason: LiveEndReason = 'guest_ended'): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const waited = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, END_PREVIOUS_SESSION_MS)
        timer.unref?.()
      })
      await Promise.race([live.end(sessionId, reason), waited])
    } catch (error) {
      // A session the service no longer knows has ended already.
      logger.warn('engine: live session could not be ended', { caseId, error: describeError(error) })
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /**
   * One live session per case: starting a new one ends the one that is still running. Otherwise every start
   * leaves a session with its own model loop and speech connection behind for minutes, and one guest link can
   * open them by the dozen. The previous session is ended before the queue is entered: its result is handed
   * back through the queue (completeLiveSession), so waiting for it inside the queue would never return.
   */
  async function startLiveSession(input: Parameters<Engine['startLiveSession']>[0]): ReturnType<Engine['startLiveSession']> {
    const service = deps.extensions.live
    const active = () => liveCaseAccessible(caseOf(input.caseId), deps.directory, deps.clock.now()) && (input.authorized?.() ?? true)
    const mayStart = () => active() && (input.shouldStart?.() ?? true)
    const previous = runningLiveSession(input.caseId, input.onlyIfIdle)
    if (input.onlyIfIdle && previous !== undefined) return { ok: false, reason: 'already_active' }
    if (!stopped && deps.config.features.liveInspection && service !== undefined && previous !== undefined) {
      if (!mayStart()) return { ok: false, reason: 'not_available' }
      await endLiveSession(service, input.caseId, previous)
    }
    return serial(async () => {
      const live = deps.extensions.live
      if (!deps.config.features.liveInspection) return { ok: false, reason: 'feature_off' }
      if (live === undefined) return { ok: false, reason: 'not_available' }
      const caseState = caseOf(input.caseId)
      if (caseState === undefined) return { ok: false, reason: 'unknown_case' }
      if (!mayStart()) return { ok: false, reason: 'not_available' }
      let unclaimedRoom: string | undefined
      let cleanupReason: LiveEndReason = 'error'
      try {
        const redact = deps.security.redactor.forReservation(caseState.reservationId)
        const brief = briefForProvider(core.decision.liveBrief(loop.world(), input.caseId, coreDeps), input.caseId, redact)
        const chat = recentGuestChat(caseState.transcript, redact)
        if (chat.length) brief.recentChat = chat
        // Still one running (two starts at the same moment): it is ended without waiting, because its result
        // comes back through this queue. That result finds the new session in its place and is ignored.
        const raced = runningLiveSession(input.caseId, input.onlyIfIdle)
        if (raced !== undefined && input.onlyIfIdle) return { ok: false, reason: 'already_active' }
        if (raced !== undefined) void endLiveSession(live, input.caseId, raced)
        const session = await live.create(brief, {
          redact, active,
          ...(input.audioOnly && { audioOnly: true }),
          ...(input.requestsTeamAudio && { requestsTeamAudio: input.requestsTeamAudio }),
        })
        unclaimedRoom = session.sessionId
        if (!mayStart()) {
          cleanupReason = 'timeout'
          return { ok: false, reason: 'not_available' }
        }
        const saved = await loop.run([{
          actor: LIVE_ACTOR,
          payload: { type: 'live.session_started', caseId: input.caseId, sessionId: session.sessionId },
        }], { atomic: true })
        if (!saved.some(e => e.payload.type === 'live.session_started' &&
            e.payload.caseId === input.caseId && e.payload.sessionId === session.sessionId)) {
          return { ok: false, reason: 'live_failed' }
        }
        if (!mayStart()) {
          cleanupReason = 'timeout'
          return { ok: false, reason: 'not_available' }
        }
        if (input.finalizeStart && !input.finalizeStart({ sessionId: session.sessionId, sessionToken: session.sessionToken })) {
          return { ok: false, reason: 'not_available' }
        }
        unclaimedRoom = undefined
        return { ok: true, sessionId: session.sessionId, sessionToken: session.sessionToken }
      } catch (error) {
        logger.error('engine: live session could not start', { caseId: input.caseId, error: describeError(error) })
        return { ok: false, reason: 'live_failed' }
      } finally {
        // Completing a room re-enters this queue through its sink. Only release the room this call created.
        if (unclaimedRoom !== undefined) {
          void endLiveSession(live, input.caseId, unclaimedRoom, cleanupReason)
          const recorded = caseOf(input.caseId)?.liveSession
          if (!loop.needsReplay() && recorded?.status === 'started' && recorded.sessionId === unclaimedRoom) {
            await loop.run([{ actor: LIVE_ACTOR, payload: {
              type: 'live.session_completed', caseId: input.caseId, sessionId: unclaimedRoom, endReason: cleanupReason,
              summary: [], stillIds: [], clipIds: [], missingEvidence: [],
            } }], { atomic: true })
          }
        }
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
        // Its room recording exists at the provider all the same: it stays findable for the team.
        if (caseState !== undefined) noteRecording(caseId, result)
        return
      }
      noteRecording(caseId, result)
      // Only media that the sink stored for this very case may be attached.
      const own = new Set<string>(caseState.media.filter((media) => media.origin === 'live_session').map((media) => media.mediaId))
      const keep = (ref: string): ref is MediaId => own.has(ref)
      const mediaIds = {
        stills: result.stills.map((still) => still.mediaRef).filter(keep),
        clips: result.clips.map((clip) => clip.mediaRef).filter(keep),
      }
      // Camera observations cannot establish that the guest has regained internet access.
      // Restoration is handled by the guest's transcript or their explicit confirmation.
      let feedback = caseState.playbookId === 'wifi' ? {
        ...result,
        selfHelp: (result.selfHelp ?? []).filter(step => step.worked === false &&
          result.transcript?.some(line => line.speaker === 'guest' && stillBroken.test(line.text))),
      } : result
      const comparison = feedback.cleanlinessComparison
      if (comparison) {
        feedback = { ...feedback, cleanlinessComparison: currentCleaningComparison(
          caseState, session.sessionId, comparison, loop.eventsOfCase(caseId),
        ) }
      }
      const events = await guarded(logger, 'decision.absorbLiveResult', () => core.decision.absorbLiveResult(loop.world(), caseId, feedback, mediaIds, coreDeps), {
        caseId,
      })
      // The receipt, ticket and guest response must survive a restart together. A retry observes all of them or none.
      await loop.run(events, { atomic: result.cleanlinessComparison !== undefined })
    })
  }

  /** Keeps the provider's recording id with the case, so that the recording can be attached or deleted. */
  function noteRecording(caseId: CaseId, result: LiveInspectionResult): void {
    const recording = result.roomRecording
    if (recording === undefined || typeof recording.recordingId !== 'string' || !RECORDING_ID.test(recording.recordingId)) return
    if (recordings.some((note) => note.recordingId === recording.recordingId)) return
    const durationSeconds = typeof recording.durationSeconds === 'number' && Number.isFinite(recording.durationSeconds) ? recording.durationSeconds : undefined
    recordings.push({ caseId, sessionId: result.sessionId, recordingId: recording.recordingId, ...(durationSeconds === undefined ? {} : { durationSeconds }), endedAt: result.endedAt })
    if (recordings.length > MAX_RECORDING_NOTES) recordings = recordings.slice(-MAX_RECORDING_NOTES)
    // The provider adapter keeps the durable, case-scoped reference in its private archive journal.
    logger.info('engine: live room recording kept at the provider', { durationSeconds })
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
    reset: (clearDemoState, finishReset) => serial(async () => {
      if (clearDemoState) resetIncomplete = true
      await clearDemoState?.()
      await replay()
      finishReset?.()
      resetIncomplete = false
    }, !!clearDemoState),
    withMediaWriter: work => serial(() => work(loop.world())),
    submit: (events, when, options): Promise<EventEnvelope[]> => serial(async () => when && !when(loop.world()) ? [] : loop.run(events, options)),
    world: () => { assertReadable(); return loop.world() },
    eventsOfCase: (caseId) => { assertReadable(); return loop.eventsOfCase(caseId) },
    subscribe: (listener) => loop.subscribe(listener),
    tick,
    openCase,
    ingestGuestMedia,
    startVerification,
    checkVerification,
    interpretStaffAnswer: (input) => serial(() => io.interpretStaffAnswer(input, loop.world())),
    handleContractorMessages,
    isLiveSessionActive: (caseId, sessionId) => runningLiveSession(caseId) === sessionId,
    startLiveSession,
    completeLiveSession,
    liveRecordingsOf: (caseId) => recordings.filter((note) => note.caseId === caseId),
  }
}
