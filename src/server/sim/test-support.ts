/**
 * For tests only: a small Engine on the real fold (stateApi) and the real live directory, so that the
 * replayer endpoints can be tested before the real engine is finished. It stores events in memory, applies
 * them to the directory and the world, and records contractor messages and ticks instead of running the loop.
 */
import { readFileSync } from 'node:fs'
import { asId, isoTime } from '@core/contracts'
import type {
  CaseId,
  CoreModules,
  Engine,
  EventEnvelope,
  EventId,
  InboundChannelMessage,
  LiveDirectory,
  Logger,
  NewEvent,
  ReferenceSnapshot,
  SettableClock,
  SimDeps,
  SimWorldEvent,
  WorldState,
} from '@core/contracts'
import { stateApi } from '@core/state'
import { playbookApi } from '@core/playbook'
import { policyApi } from '@core/policy'
import { createDirectory } from '@server/directory'
import { seedReference } from '@data/seed'
import { createSituationIndex, DEFAULT_SITUATIONS_PATH, loadSituationIndex, type SituationIndex } from './situations'

export interface FakeEngine extends Engine {
  readonly contractorMessages: InboundChannelMessage[]
  readonly events: EventEnvelope[]
  ticks: number
  /** Appends events as if a reactor had produced them (tickets, questions, offers). */
  append(events: NewEvent[]): EventEnvelope[]
  clear(): void
}

const unused = (): never => {
  throw new Error('not used by the sim module')
}

export function createFakeEngine(options: {
  directory: LiveDirectory
  clock: SettableClock
  /** Runs on every tick, like the proactive scan. */
  onTick?: (world: WorldState) => NewEvent[]
}): FakeEngine {
  const { directory, clock } = options
  let events: EventEnvelope[] = []
  let world = stateApi.empty()
  let caseCounter = 0
  const contractorMessages: InboundChannelMessage[] = []
  const listeners = new Set<(batch: EventEnvelope[], world: WorldState) => void>()

  const append = (batch: NewEvent[]): EventEnvelope[] => {
    const stored = batch.map((event) => {
      const seq = events.length + 1
      const envelope: EventEnvelope = { id: asId<EventId>(`evt-${seq}`), seq, at: isoTime(clock.now()), actor: event.actor, payload: event.payload }
      if (event.causedBy !== undefined) envelope.causedBy = event.causedBy
      directory.applyEvent(envelope)
      world = stateApi.apply(world, envelope)
      events = [...events, envelope]
      return envelope
    })
    for (const listener of listeners) listener(stored, world)
    return stored
  }

  const engine: FakeEngine = {
    contractorMessages,
    get events() {
      return events
    },
    ticks: 0,
    append,
    clear() {
      events = []
      world = stateApi.empty()
      caseCounter = 0
      contractorMessages.length = 0
      engine.ticks = 0
    },
    start: async () => undefined,
    stop: async () => undefined,
    submit: async (batch) => append(batch),
    world: () => world,
    eventsOfCase: (caseId) => events.filter((event) => stateApi.refsOf(event.payload, world).caseIds.includes(caseId)),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async tick() {
      engine.ticks += 1
      const produced = options.onTick?.(world) ?? []
      if (produced.length > 0) append(produced)
    },
    async openCase(input) {
      const reservation = directory.getReservation(input.reservationId)
      if (reservation === undefined) throw new Error('unknown reservation')
      const unit = directory.getUnit(reservation.unitId)
      if (unit === undefined) throw new Error('unknown unit')
      caseCounter += 1
      const caseId = asId<CaseId>(`case-${caseCounter}`)
      append([
        {
          actor: { kind: 'system', component: 'test' },
          payload: {
            type: 'case.opened',
            caseId,
            reservationId: reservation.id,
            unitId: unit.id,
            buildingId: unit.buildingId,
            channel: input.channel,
            language: input.language ?? 'en',
            source: input.source ?? 'guest',
          },
        },
      ])
      return caseId
    },
    ingestGuestMedia: async () => ({ ok: false, reason: 'not in tests' }),
    startVerification: async () => ({ ok: false }),
    checkVerification: async () => ({ ok: false }),
    interpretStaffAnswer: unused,
    async handleContractorMessages(messages) {
      contractorMessages.push(...messages)
    },
    startLiveSession: async () => ({ ok: false, reason: 'not in tests' }),
  }
  return engine
}

export function createTestClock(start: Date): SettableClock & { reset(now: Date): void } {
  let current = start.getTime()
  return {
    now: () => new Date(current),
    set(now) {
      current = Math.max(current, now.getTime())
    },
    reset(now) {
      current = now.getTime()
    },
  }
}

export function testCore(): CoreModules {
  return {
    state: stateApi,
    playbook: playbookApi,
    policy: policyApi,
    decision: {
      react: unused,
      globalFactSpecs: unused,
      allowedActions: unused,
      buildContext: unused,
      step: unused,
      execute: unused,
      liveBrief: unused,
      absorbLiveResult: unused,
    },
    reconciler: { react: unused, reconcile: unused, tick: unused, pickContractor: unused, dedupeKey: unused },
    visibility: {
      guestCase: unused,
      guestHome: unused,
      staffInbox: unused,
      staffCase: unused,
      contractorJob: unused,
      guestMayReadMedia: unused,
      toAnalyticsEvent: unused,
    },
    signals: { evaluate: unused },
    knowledge: {
      react: unused,
      resolve: unused,
      lookupAttribute: unused,
      bundleKey: unused,
      findOpenQuestion: unused,
      precedents: unused,
      proposeRules: unused,
      list: unused,
    },
    proactive: { react: unused, scan: unused },
  }
}

export const silentLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined }

export type OutboxEntry = ReturnType<SimDeps['outbox']>[number]

export interface SimTestRig {
  deps: SimDeps
  engine: FakeEngine
  directory: LiveDirectory
  clock: SettableClock & { reset(now: Date): void }
  outbox: OutboxEntry[]
  situations: SituationIndex
  resets: number
}

/** Arbio's pack at the snapshot, a fake engine and the situation index from situations.json. */
export function createSimTestRig(options: { reference?: ReferenceSnapshot; onTick?: (world: WorldState) => NewEvent[]; situations?: SituationIndex } = {}): SimTestRig {
  const reference = options.reference ?? seedReference
  const directory = createDirectory(reference)
  const clock = createTestClock(new Date(Date.parse(directory.snapshotAt())))
  const engine = createFakeEngine(options.onTick === undefined ? { directory, clock } : { directory, clock, onTick: options.onTick })
  const outbox: OutboxEntry[] = []
  const rig: SimTestRig = {
    deps: {
      engine,
      directory,
      clock,
      core: testCore(),
      contractorChannel: {
        channel: 'whatsapp',
        send: unused,
        verifyWebhook: () => false,
        parseInbound: () => [],
        parseStatus: () => [],
        downloadMedia: unused,
      },
      outbox: () => outbox.map((entry) => ({ ...entry, quickReplies: [...entry.quickReplies] })),
      async reset(now) {
        rig.resets += 1
        engine.clear()
        directory.reset()
        outbox.length = 0
        clock.reset(now ?? new Date(Date.parse(directory.snapshotAt())))
      },
      logger: silentLogger,
    },
    engine,
    directory,
    clock,
    outbox,
    situations: options.situations ?? loadSituationIndex(silentLogger),
    resets: 0,
  }
  return rig
}

export { createSituationIndex }

interface RawPackEvent {
  at: string
  kind: SimWorldEvent['kind']
  by: string
  text: string
  refs: SimWorldEvent['refs']
}

/** The pack's follow-up events as the replayer sends them: id "<situation>#<index>", without the leading "If ...:". */
export function packEvents(): SimWorldEvent[] {
  const raw = JSON.parse(readFileSync(DEFAULT_SITUATIONS_PATH, 'utf8')) as { id: string; whatCanStillHappen: RawPackEvent[] }[]
  return raw
    .flatMap((situation) =>
      situation.whatCanStillHappen.map((event, index) => ({
        id: `${situation.id}#${index}`,
        situationId: situation.id,
        at: event.at,
        kind: event.kind,
        by: event.by,
        text: event.text.replace(/^If [^:]+:\s*/, ''),
        refs: { ...event.refs },
      })),
    )
    .sort((left, right) => Date.parse(left.at) - Date.parse(right.at) || left.id.localeCompare(right.id))
}

export function packEvent(id: string): SimWorldEvent {
  const event = packEvents().find((candidate) => candidate.id === id)
  if (event === undefined) throw new Error(`no pack event ${id}`)
  return event
}
