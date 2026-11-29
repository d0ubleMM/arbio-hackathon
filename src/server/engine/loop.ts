import { endedArrivalEvents } from '@core/arrival-ended'
import { workCheckReference } from '@core/guest-turns'
import { guardIssueOffers } from '../../core/service-recovery/guest-offers'
import { dueServiceWork } from '../../core/service-recovery/service'
import { isDeepStrictEqual } from 'node:util'
import { EventStoreRecoveryError, isoTime } from '@core/contracts'
import type { CaseId, CoreDeps, EngineDeps, EngineIo, EventEnvelope, EventId, GuestId, NewEvent, ReservationId, WorldState } from '@core/contracts'
import { pendingEffects } from './pending-effects'
import { caseIdList, causedBy, describeError, guarded, isEffectRequest } from './util'

/** A run that has not gone quiet after this many appended batches is stopped (and logged). */
export const MAX_ROUNDS = 40
/** How often the agent may take a turn on one case within one run. */
export const MAX_STEPS_PER_CASE = 4
const READ_PAGE = 1000

class AtomicBatchRejected extends Error {}

/**
 * Events that do not give the agent anything new to react to: its own output and plain delivery reports.
 * Without this, an agent turn that leaves the case open (a status message) would trigger the next turn.
 */
const NOT_A_REASON_TO_STEP: ReadonlySet<string> = new Set(['decision.recorded', 'outbound.delivered', 'ticket.external_synced'])

/**
 * A case opened by a guest or by the import is followed by what the guest wrote (guest.message_received,
 * case.history_imported); a turn on the bare case would ask "what is the problem?" before that arrives and
 * leave the case waiting for an answer the guest already gave. Only a proactive case starts with the agent.
 */
function givesReasonToStep(event: EventEnvelope, before: WorldState): boolean {
  const { actor, payload } = event
  if (actor.kind === 'agent' && actor.component === 'decision') return false
  if ((actor.kind === 'system' && actor.component === 'visit-coordination') ||
      (payload.type === 'guest.message_received' && (payload.arrivalReply || workCheckReference(before.cases[payload.caseId], payload))) ||
      (payload.type === 'ticket.updated' && payload.changes.arrival) ||
      (payload.type === 'ticket.accepted' && payload.includesArrival)) return false
  if (NOT_A_REASON_TO_STEP.has(payload.type)) return false
  if (payload.type === 'case.opened') return payload.source === 'proactive'
  return true
}

/**
 * Side effects are requested by the system's own components, after the policy. A message, sms or system action
 * that arrives with a guest, contractor, outside party, device or staff member as its actor (for example
 * through submit) is never carried out; the one exception is the code request the engine itself files for
 * the guest in startVerification.
 */
function mayRequestEffect(event: EventEnvelope): boolean {
  const { actor, payload } = event
  if (actor.kind === 'agent' || actor.kind === 'system') return true
  return actor.kind === 'guest' && payload.type === 'verification.requested'
}

type Listener =(batch: EventEnvelope[], world: WorldState) => void

interface WriteBatch {
  events: NewEvent[]
  confirmed: EventEnvelope[]
  single?: number
}

interface Run {
  stored: EventEnvelope[]
  /** Every case touched in this run, in the order first touched. */
  touched: Set<CaseId>
  /** Cases with something new for the agent since its last turn in this run. */
  dueForStep: Set<CaseId>
  steps: Map<CaseId, number>
  rounds: number
}

export interface Loop {
  /** One run: append, react, decide, perform, mirror until quiet. A storage recovery error stops the run. */
  run(incoming: NewEvent[], options?: { atomic?: boolean }): Promise<EventEnvelope[]>
  /** Forgets everything in memory and folds the store's log again; pending effects are queued for the next run. */
  load(): Promise<void>
  needsReplay(): boolean
  recover(): Promise<void>
  world(): WorldState
  eventsOfCase(caseId: CaseId): EventEnvelope[]
  subscribe(listener: Listener): () => void
}

export function createLoop(deps: EngineDeps, io: EngineIo, coreDeps: CoreDeps): Loop {
  const { core, logger } = deps
  const recordedGuests = new Map<ReservationId, GuestId>()
  let needsReplay = false
  let interrupted: { run: Run; write: WriteBatch; fromMirror: boolean } | undefined
  let world = core.state.empty()
  let byCase = new Map<CaseId, EventEnvelope[]>()
  let performed = new Set<EventId>()
  let unperformed: EventEnvelope[] = []
  let unmirrored: EventEnvelope[] = []
  const listeners = new Set<Listener>()

  function startRun(): Run {
    return { stored: [], touched: new Set(), dueForStep: new Set(), steps: new Map(), rounds: 0 }
  }

  function index(event: EventEnvelope, after: WorldState): CaseId[] {
    let caseIds: CaseId[] = []
    try {
      caseIds = core.state.refsOf(event.payload, after).caseIds
    } catch (error) {
      logger.error('engine: refsOf failed', { type: event.payload.type, error: describeError(error) })
    }
    for (const caseId of caseIds) {
      const list = byCase.get(caseId)
      if (list === undefined) byCase.set(caseId, [event])
      else list.push(event)
    }
    return caseIds
  }

  /** Directory first, then the fold: core code always sees the directory as of the event it handles. */
  function fold(event: EventEnvelope): { after: WorldState; caseIds: CaseId[] } {
    try {
      deps.directory.applyEvent(event)
    } catch (error) {
      logger.error('engine: directory rejected an event', { type: event.payload.type, seq: event.seq, error: describeError(error) })
    }
    const p = event.payload
    if (p.type === 'reservation.upserted') recordedGuests.set(p.reservation.id,p.reservation.guestId)
    // Legacy opens are resolved at their original position, before a later occupant update is applied.
    if (p.type === 'case.opened' && p.guestId === undefined) {
      const ledgerGuest = recordedGuests.get(p.reservationId)
      const evidence = ledgerGuest ?? deps.directory.snapshotGuestAt?.(p.reservationId,event.at)
      const guestId = (deps.store.legacyCaseGuest ? deps.store.legacyCaseGuest(event.id,evidence) : ledgerGuest) ?? null
      world = core.state.apply(world,{...event,payload:{...p,guestId}})
    } else world = core.state.apply(world, event)
    return { after: world, caseIds: index(event, world) }
  }

  async function appendSingles(write: WriteBatch) {
    for (let index = write.single ?? 0; index < write.events.length; index++) {
      write.single = index
      const event = write.events[index]
      try { write.confirmed.push(...await deps.store.append([event], isoTime(deps.clock.now()))) }
      catch (error) {
        if (error instanceof EventStoreRecoveryError) throw error
        logger.error('engine: event rejected by the store', { type: event.payload.type, error: describeError(error) })
      }
    }
    return write.confirmed
  }

  async function append(write: WriteBatch, atomic: boolean): Promise<EventEnvelope[]> {
    try {
      return await deps.store.append(write.events, isoTime(deps.clock.now()))
    } catch (error) {
      if (error instanceof EventStoreRecoveryError) throw error
      if (atomic) throw new AtomicBatchRejected('The atomic event batch was rejected', { cause: error })
      if (write.events.length <= 1) {
        logger.error('engine: event rejected by the store', { type: write.events[0]?.payload.type ?? 'none', error: describeError(error) })
        return []
      }
      return appendSingles(write)
    }
  }

  async function reactTo(batch: { event: EventEnvelope; after: WorldState }[], batchCases: Set<CaseId>): Promise<NewEvent[]> {
    const next: NewEvent[] = []
    for (const { event, after } of batch) {
      const fields = { type: event.payload.type, seq: event.seq }
      const reactions = [
        await guarded(logger, 'perceive', () => io.perceive(event, after), fields),
        await guarded(logger, 'knowledge.react', () => core.knowledge.react(after, event, coreDeps), fields),
        await guarded(logger, 'decision.react', () => core.decision.react(after, event, coreDeps), fields),
        await guarded(logger, 'reconciler.react', () => core.reconciler.react(after, event, coreDeps), fields),
        await guarded(logger, 'proactive.react', () => core.proactive.react(after, event, coreDeps), fields),
      ]
      for (const events of reactions) next.push(...causedBy(events, event.id))
    }
    for (const caseId of batchCases) {
      next.push(...(await guarded(logger, 'signals.evaluate', () => core.signals.evaluate(world, caseId, coreDeps), { caseId })))
    }
    next.push(...(await guarded(logger, 'reconciler.reconcile', () => core.reconciler.reconcile(world, coreDeps))))
    next.push(...(await guarded(logger, 'knowledge.proposeRules', () => core.knowledge.proposeRules(world, coreDeps))))
    next.push(...(await guarded(logger, 'proactive.scan', () => core.proactive.scan(world, coreDeps))))
    return next
  }

  /** Steps 1 to 4: append one batch, fold it, collect what it causes. undefined once the round bound is hit. */
  async function round(run: Run, events: NewEvent[], fromMirror: boolean, atomic: boolean): Promise<NewEvent[] | undefined> {
    run.rounds += 1
    if (run.rounds > MAX_ROUNDS) {
      logger.error('engine: run stopped at the round bound', { rounds: MAX_ROUNDS, caseIds: caseIdList(run.touched), pending: events.length })
      return undefined
    }
    let stored: EventEnvelope[]
    const write: WriteBatch = { events: guardIssueOffers(world, events), confirmed: [] }
    try { stored = await append(write, atomic) }
    catch (error) {
      if (error instanceof EventStoreRecoveryError) {
        interrupted = { run, write, fromMirror }
        needsReplay = true
      }
      throw error
    }
    return reactToStored(run, stored, fromMirror)
  }

  async function reactToStored(run: Run, stored: EventEnvelope[], fromMirror: boolean) {
    const batch: { event: EventEnvelope; after: WorldState }[] = []
    const batchCases = new Set<CaseId>()
    const visitEvents:NewEvent[]=[]
    for (const event of stored) {
      const before=world
      const { after, caseIds } = fold(event)
      visitEvents.push(...causedBy(endedArrivalEvents(before,after,event,deps.ids),event.id))
      batch.push({ event, after })
      run.stored.push(event)
      if (isEffectRequest(event)) unperformed.push(event)
      if (!fromMirror) unmirrored.push(event)
      const reason = givesReasonToStep(event, before)
      for (const caseId of caseIds) {
        batchCases.add(caseId)
        run.touched.add(caseId)
        if (reason) run.dueForStep.add(caseId)
      }
    }
    return [...visitEvents,...await reactTo(batch, batchCases)]
  }

  /** Step 5: the agent's turn on every case that has something new. */
  async function decide(run: Run): Promise<NewEvent[]> {
    const due = [...run.dueForStep]
    run.dueForStep.clear()
    const next: NewEvent[] = []
    for (const caseId of due) {
      const steps = run.steps.get(caseId) ?? 0
      if (steps >= MAX_STEPS_PER_CASE) {
        logger.warn('engine: agent turn limit reached for a case in this run', { caseId, steps })
        continue
      }
      run.steps.set(caseId, steps + 1)
      next.push(
        ...(await guarded(logger, 'decision.step', () => core.decision.step(world, caseId, coreDeps, deps.models.decision, deps.security.redactor), { caseId })),
      )
    }
    return next
  }

  /** Step 6: every requested side effect exactly once. */
  async function perform(): Promise<NewEvent[]> {
    const due = unperformed
    unperformed = []
    const next: NewEvent[] = []
    for (const event of due) {
      if (performed.has(event.id)) continue
      performed.add(event.id)
      if (!mayRequestEffect(event)) {
        logger.error('engine: effect requested by an actor that may not request it, not performed', { type: event.payload.type, seq: event.seq, actor: event.actor.kind })
        continue
      }
      const results = await guarded(logger, 'perform', () => io.perform(event, world), { type: event.payload.type, seq: event.seq })
      next.push(...causedBy(results, event.id))
    }
    return next
  }

  /** Step 7: ticket system and analytics. What mirroring itself causes is stored but not mirrored again. */
  async function mirror(): Promise<NewEvent[]> {
    const batch = unmirrored
    unmirrored = []
    if (batch.length === 0) return []
    return guarded(logger, 'mirror', () => io.mirror(batch, world), { events: batch.length })
  }

  function notify(stored: EventEnvelope[]): void {
    if (stored.length === 0) return
    for (const listener of [...listeners]) {
      try {
        listener(stored, world)
      } catch (error) {
        logger.error('engine: subscriber failed', { error: describeError(error) })
      }
    }
  }

  async function run(incoming: NewEvent[], current = startRun(), fromMirror = false, atomic = false): Promise<EventEnvelope[]> {
    try {
      let next = incoming
      for (;;) {
        if (next.length > 0) {
          const caused = await round(current, next, fromMirror, atomic)
          atomic = false
          if (caused === undefined) break
          next = caused
          fromMirror = false
          continue
        }
        next = dueServiceWork(world, coreDeps)
        if (next.length > 0) {
          // A guest acknowledgement, its grant and its staff task must land as one durable batch.
          atomic = true
          continue
        }
        next = await decide(current)
        if (next.length > 0) continue
        next = await perform()
        if (next.length > 0) continue
        next = await mirror()
        if (next.length === 0) break
        fromMirror = true
      }
    } catch (error) {
      if (error instanceof EventStoreRecoveryError || error instanceof AtomicBatchRejected) throw error
      logger.error('engine: run ended early', { error: describeError(error), caseIds: caseIdList(current.touched) })
    }
    notify(current.stored)
    return current.stored
  }

  /** Resume at the interrupted append so that an acknowledged message still gets its normal
   * reactions, effects, notifications and analytics with its original event ID. */
  async function recover(): Promise<void> {
    const pending = interrupted
    if (!pending) {
      await load()
      await run([])
      return
    }
    const write = pending.write
    const outstanding = write.single === undefined ? write.events : [write.events[write.single]]
    const rows = await deps.store.readFrom(world.seq + write.confirmed.length, outstanding.length + 1)
    if (rows.length) {
      const originals = outstanding.map(e => [e.actor, e.payload, e.causedBy ?? null])
      const actual = rows.map(e => [e.actor, e.payload, e.causedBy ?? null])
      if (!isDeepStrictEqual(actual, JSON.parse(JSON.stringify(originals))))
        throw new EventStoreRecoveryError('The recovered batch differs from the outstanding write')
    }
    if (write.single !== undefined) {
      write.confirmed.push(...rows)
      if (rows.length) write.single++
      await appendSingles(write)
    } else {
      write.confirmed.push(...rows)
    }
    interrupted = undefined
    needsReplay = false
    if (write.confirmed.length) {
      const next = await reactToStored(pending.run, write.confirmed, pending.fromMirror)
      await run(next, pending.run)
    } else if (pending.run.stored.length) {
      // The caller's original input was committed, but this derived batch did not land.
      pending.run.rounds--
      await run(write.events, pending.run, pending.fromMirror)
    }
  }

  async function readAll(): Promise<EventEnvelope[]> {
    const events: EventEnvelope[] = []
    for (;;) {
      const page = await deps.store.readFrom(events.length === 0 ? 0 : (events[events.length - 1]?.seq ?? 0), READ_PAGE)
      events.push(...page)
      if (page.length < READ_PAGE) return events
    }
  }

  async function load(): Promise<void> {
    needsReplay = true
    interrupted = undefined
    recordedGuests.clear()
    world = core.state.empty()
    byCase = new Map()
    performed = new Set()
    unperformed = []
    unmirrored = []
    // The directory's overlay is a fold of the same log: start it from the snapshot, or a replay applies twice.
    try {
      deps.directory.reset()
    } catch (error) {
      logger.error('engine: directory reset failed', { error: describeError(error) })
    }
    const log = await readAll()
    for (const event of log) fold(event)
    unperformed = pendingEffects(log, world, deps.verificationRequests)
    needsReplay = false
    logger.info('engine: log replayed', { events: log.length, seq: world.seq, pendingEffects: unperformed.length })
  }

  return {
    run: (events, options) => run(events, startRun(), false, options?.atomic),
    load,
    recover,
    needsReplay: () => needsReplay,
    world: () => world,
    eventsOfCase: (caseId) => [...(byCase.get(caseId) ?? [])],
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }
}
