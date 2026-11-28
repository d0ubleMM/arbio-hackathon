import { asId, isoTime } from '@core/contracts'
import type {
  Actor,
  CaseId,
  Contractor,
  ContractorId,
  CoreDeps,
  EventEnvelope,
  EventId,
  EventPayload,
  FactProvenance,
  FactValue,
  IdGenerator,
  IdKinds,
  IsoTime,
  KnowledgeApi,
  KnowledgeEntry,
  LiveDirectory,
  MediaId,
  NewEvent,
  PlanId,
  ReservationId,
  SettableClock,
  WorldState,
} from '@core/contracts'
import { playbookApi } from '@core/playbook'
import { policyApi } from '@core/policy'
import { stateApi } from '@core/state'
import { seedPlaybooks, seedPolicyRules, seedReference } from '@data/seed'
import { createDirectory } from '@server/directory'

/**
 * Helpers for the tests of this module: Arbio's real data (seed reference, playbooks, policy) at the
 * snapshot, a fixed clock, a counting id generator, and a log that folds events through the real state.
 * Not exported from index.ts.
 */

export const SNAPSHOT = '2026-11-28T09:00:00.000Z'

/** Reference ids from Arbio's pack (data/arbio-pack), as used in the situations. */
export const ARBIO = {
  frontBuilding: 'bld-c4dd6b9eba2c',
  backBuilding: 'bld-650cdd7b0c00',
  kanalblick: 'bld-51c890fc63a9',
  hofgarten: 'bld-9582c4544209',
  loft31: 'unt-a80ad179fd0b',
  studio11: 'unt-04d1cfc2733a',
  balcony21: 'unt-6afae923ccc8',
  kanalblickLoft: 'unt-01c572fed84c',
  hofgartenClassic3: 'unt-a3bd2dc97b50',
  /** S01: Anna Zielińska, Lindenhof Loft 31, 26 Nov to 1 Dec. */
  annaLoft31: asId<ReservationId>('rsv-3eeb36b503f1'),
  /** S04: Sarah Whitfield, Lindenhof Balcony 21 (front building), until 29 Nov. */
  sarahBalcony21: asId<ReservationId>('rsv-03585cf0370c'),
  /** S02: Daniel Okafor arrives in Studio 11 (front building) tonight. */
  danielStudio11: asId<ReservationId>('rsv-198d6c3f0eda'),
  /** S05: Tobias Keller, Kanalblick Loft, checks out today. */
  tobiasKanalblick: asId<ReservationId>('rsv-844fbcc19919'),
  /** Arjun Mehta, Hofgarten Classic 3 (Vienna), until 30 Nov. */
  arjunClassic3: asId<ReservationId>('rsv-42e3c5922f83'),
  kowalczyk: 'b70fe5232d0d2703da973a5d',
  wagner: '7e44e81f4cea178f780ffa7e',
  elektroBlitz: 'dd54e7d341657b56b714fe19',
  cleanCrewBerlin: '2aec7d45f8cb75e49400c780',
  olena: '85ff793cc76fd28735c18e50',
  anaPopescu: '3a288164bbcbdc8fa39232ae',
  /** Sophie Wendt, Field Ops Berlin: Property Management's on-call person on Sat 28 and Sun 29 Nov. */
  sophie: 'ee1603d1d91df0af67ac0065',
  /** Marek Nowak, Guest Communication: the night phone, 23:00 to 07:00. */
  marek: '17f8847be6bf83c9f64c669a',
} as const

export function fixedClock(iso: string = SNAPSHOT): SettableClock {
  let now = new Date(iso)
  return {
    now: () => new Date(now.getTime()),
    set: (date: Date) => {
      now = new Date(date.getTime())
    },
  }
}

export function countingIds(): IdGenerator {
  const counters = new Map<string, number>()
  return {
    next<K extends keyof IdKinds>(kind: K): IdKinds[K] {
      const n = (counters.get(kind) ?? 0) + 1
      counters.set(kind, n)
      return asId<IdKinds[K]>(`${kind}_${n}`)
    },
  }
}

function mostSpecific(entries: KnowledgeEntry[], unitId: string, buildingId: string | undefined): KnowledgeEntry | undefined {
  const rank = (e: KnowledgeEntry): number =>
    e.scope.level === 'unit' && e.scope.unitId === unitId ? 0 : e.scope.level === 'building' && e.scope.buildingId === buildingId ? 1 : e.scope.level === 'global' ? 2 : 9
  return entries
    .filter((e) => rank(e) < 9)
    .sort((a, b) => rank(a) - rank(b) || (a.at < b.at ? 1 : -1))[0]
}

/** The knowledge module is built in parallel; this is the part of its contract the reconciler uses. */
export function knowledgeStub(): KnowledgeApi {
  return {
    react: () => [],
    resolve: (world, key, at, directory) =>
      mostSpecific(
        Object.values(world.knowledge).filter((e) => !e.retired && e.key === key),
        at.unitId,
        directory.getUnit(at.unitId)?.buildingId,
      ),
    lookupAttribute(world, unitId, attributeKey, directory) {
      const unit = directory.getUnit(unitId)
      const fromUnit = unit?.attributes[attributeKey]
      if (fromUnit !== undefined) return { value: fromUnit, source: 'unit_data' }
      const entry = mostSpecific(
        Object.values(world.knowledge).filter((e) => !e.retired && e.key === attributeKey),
        unitId,
        unit?.buildingId,
      )
      const value = entry?.value
      return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? { value, source: 'knowledge' } : undefined
    },
    bundleKey: ({ kind, knowledgeKey, topic, scope }) =>
      `${kind}|${knowledgeKey ?? topic}|${scope.level === 'unit' ? scope.unitId : scope.level === 'building' ? scope.buildingId : 'global'}`,
    findOpenQuestion: (world, bundleKey) => Object.values(world.questions).find((q) => q.status === 'open' && q.bundleKey === bundleKey),
    precedents: () => [],
    proposeRules: () => [],
    list: () => [],
  }
}

export interface TestDeps extends CoreDeps {
  clock: SettableClock
  directory: LiveDirectory
}

export function testDeps(iso: string = SNAPSHOT): TestDeps {
  return {
    directory: createDirectory(seedReference),
    playbooks: playbookApi.parse(seedPlaybooks),
    policyRules: seedPolicyRules,
    clock: fixedClock(iso),
    ids: countingIds(),
    state: stateApi,
    playbook: playbookApi,
    policy: policyApi,
    knowledge: knowledgeStub(),
  }
}

const GUEST_SYSTEM: Actor = { kind: 'system', component: 'test' }

/** Reconstructs a stored after-hours approval from before the availability-enquiry workflow existed. */
export function legacyRosterEvents(events: NewEvent[]): NewEvent[] {
  return events.filter(({ payload }) => !(payload.type === 'outbound.requested' && payload.purpose === 'availability_enquiry')).map((event) => {
    const p = event.payload
    if (p.type !== 'question.asked' || p.subject.kind !== 'contractor_cost' || !p.subject.awaitingOffer) return event
    const { awaitingOffer: _flag, ...subject } = p.subject
    return { ...event, payload: { ...p, subject } }
  })
}

/** An event log folded through the real state; the directory sees every event, as in the engine. */
export class Log {
  readonly events: EventEnvelope[] = []
  world: WorldState = stateApi.empty()
  private readonly ids = countingIds()

  constructor(private readonly deps: TestDeps) {}

  add(payload: EventPayload, actor: Actor = GUEST_SYSTEM): EventEnvelope {
    const envelope: EventEnvelope = {
      id: this.ids.next('event'),
      seq: this.events.length + 1,
      at: isoTime(this.deps.clock.now()),
      actor,
      payload,
    }
    this.events.push(envelope)
    this.deps.directory.applyEvent(envelope)
    this.world = stateApi.apply(this.world, envelope)
    return envelope
  }

  addAll(events: readonly NewEvent[]): EventEnvelope[] {
    return events.map((e) => this.add(e.payload, e.actor))
  }

  now(): IsoTime {
    return isoTime(this.deps.clock.now())
  }

  /** Moves the clock forward. */
  advance(minutes: number): void {
    this.deps.clock.set(new Date(this.deps.clock.now().getTime() + minutes * 60_000))
  }

  replayed(): WorldState {
    return stateApi.replay(this.events)
  }
}

export function eventId(value: string): EventId {
  return asId<EventId>(value)
}

/** Opens a classified case for a reservation of Arbio's data. */
export function openCase(log: Log, deps: TestDeps, input: { caseId: string; reservationId: ReservationId; playbookId: string; language?: string }): CaseId {
  const reservation = deps.directory.getReservation(input.reservationId)
  const unit = reservation === undefined ? undefined : deps.directory.getUnit(reservation.unitId)
  if (reservation === undefined || unit === undefined) throw new Error(`unknown reservation ${input.reservationId}`)
  const caseId = asId<CaseId>(input.caseId)
  log.add({
    type: 'case.opened',
    caseId,
    reservationId: reservation.id,
    unitId: unit.id,
    buildingId: unit.buildingId,
    channel: 'channel_manager',
    language: input.language ?? 'en',
    source: 'import',
  })
  log.add({ type: 'case.classified', caseId, playbookId: input.playbookId, category: deps.playbooks.byId[input.playbookId]?.category ?? null, confidence: 0.92, model: { provider: 'test', model: 'fixed' } })
  return caseId
}

export function assertFacts(log: Log, caseId: CaseId, facts: Record<string, FactValue>, provenance: FactProvenance = 'inferred'): void {
  const at = log.now()
  log.add({
    type: 'facts.asserted',
    caseId,
    assertions: Object.entries(facts).map(([key, value]) => ({ key, value, provenance, at, ...(provenance === 'inferred' ? { confidence: 0.9 } : {}) })),
    source: provenance === 'guest_confirmed' ? 'plan_confirmation' : provenance === 'system' ? 'lookup' : 'perception',
  })
}

let planCounter = 0

/** The guest confirms a plan card: the facts it rests on become guest_confirmed. */
export function confirmPlan(log: Log, caseId: CaseId, facts: Record<string, FactValue>, answers: Record<string, string> = {}): void {
  planCounter += 1
  const planId = asId<PlanId>(`plan_${planCounter}`)
  log.add({ type: 'plan.proposed', caseId, planId, version: 1, understanding: [], steps: [], asks: [], basedOnFacts: Object.keys(facts), findingMediaIds: [] })
  log.add({ type: 'plan.confirmed', caseId, planId, version: 1, answers }, { kind: 'guest', reservationId: log.world.cases[caseId]?.reservationId ?? asId<ReservationId>('unknown') })
  assertFacts(log, caseId, facts, 'guest_confirmed')
}

export function mediaId(value: string): MediaId {
  return asId<MediaId>(value)
}

/** S01 at 10:00: F.28 again after one reset, 15 °C, a two-year-old, one heater that is not enough. */
export const S01_FACTS: Record<string, FactValue> = {
  'heating.status': 'all_cold',
  'heating.restored': false,
  'heating.error_code': 'F.28',
  'heating.boiler_display': 'error_code',
  'heating.reset_tried_today': true,
  'household.small_child': true,
  'heating.room_temperature_c': 15,
  'heating.interim_heat_enough': false,
  'access.mode': 'guest_present',
}

export function s01(options: { confirm?: boolean; facts?: Record<string, FactValue>; at?: string } = {}): { deps: TestDeps; log: Log; caseId: CaseId } {
  const deps = testDeps(options.at)
  const log = new Log(deps)
  const caseId = openCase(log, deps, { caseId: 'case_s01', reservationId: ARBIO.annaLoft31, playbookId: 'heating' })
  assertFacts(log, caseId, { 'heating.scope': 'unit' }, 'system')
  log.add({ type: 'guest.media_received', caseId, mediaId: mediaId('media_display'), kind: 'photo', origin: 'guest', mime: 'image/jpeg', bytes: 182_000, sha256: 'a1', capturedLive: true, label: 'boiler_display' })
  log.add({
    type: 'media.analyzed',
    caseId,
    mediaId: mediaId('media_display'),
    purpose: 'device_error',
    verdict: 'significant',
    sameRoom: null,
    findings: [{ label: 'Boiler display shows F.28', severity: 'defect', mediaId: mediaId('media_display'), box: { x: 0.4, y: 0.2, w: 0.2, h: 0.1 }, alsoInReference: null }],
    comparedWith: [],
    openPoints: [],
    model: { provider: 'test', model: 'fixed' },
  })
  log.add({ type: 'self_help.attempted', caseId, stepId: 'reset_boiler_once', attempt: 1, via: 'chat' })
  log.add({
    type: 'self_help.result',
    caseId,
    stepId: 'reset_boiler_once',
    worked: false,
    observation: 'Worked for some time, now F.28 again. Anna Zielińska, anna.z@example.com, +48 601 234 567',
    via: 'guest_report',
  })
  const facts = options.facts ?? S01_FACTS
  assertFacts(log, caseId, facts)
  if (options.confirm !== false) confirmPlan(log, caseId, facts, { presence: 'guest_present' })
  return { deps, log, caseId }
}

/** The live directory with contractors added or changed after a question was asked (the situation changed). */
export function changingContractors(deps: TestDeps): { add: (c: Contractor) => void; change: (id: string, change: Partial<Contractor>) => void } {
  const extra: Contractor[] = []
  const changed = new Map<string, Partial<Contractor>>()
  const original = deps.directory
  const view = (c: Contractor): Contractor => ({ ...c, ...(changed.get(c.id) ?? {}) })
  deps.directory = new Proxy(original, {
    get(target, prop, receiver) {
      if (prop === 'listContractors') {
        return (filter?: Parameters<typeof original.listContractors>[0]) => {
          const listed = original.listContractors(filter)
          return [...listed, ...(listed.some((c) => c.id === ARBIO.kowalczyk) ? extra : [])].map(view)
        }
      }
      if (prop === 'getContractor') {
        return (id: ContractorId) => {
          const found = original.getContractor(id) ?? extra.find((c) => c.id === id)
          return found === undefined ? undefined : view(found)
        }
      }
      const value: unknown = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
  return { add: (c) => extra.push(c), change: (id, change) => changed.set(id, change) }
}

export function kowalczyk(deps: TestDeps): Contractor {
  const found = deps.directory.getContractor(asId<ContractorId>(ARBIO.kowalczyk))
  if (found === undefined) throw new Error('Kowalczyk is not in the directory')
  return found
}
