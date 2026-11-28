import { asId, isoTime } from '@core/contracts'
import type {
  Actor,
  AgentMessageSent,
  BuildingId,
  CaseId,
  CoreDeps,
  EventEnvelope,
  EventId,
  EventPayload,
  FactAssertion,
  FactProvenance,
  FactValue,
  IdGenerator,
  IdKinds,
  IsoTime,
  KnowledgeApi,
  LiveDirectory,
  NewEvent,
  ReservationId,
  SettableClock,
  TimeWindow,
  UnitId,
  WorldState,
} from '@core/contracts'
import { playbookApi } from '@core/playbook'
import { policyApi } from '@core/policy'
import { stateApi } from '@core/state'
import { seedPlaybooks, seedPolicyRules, seedReference } from '@data/seed'
import { createDirectory } from '@server/directory'
import { react } from './react'

/** Test helpers only: a small engine loop over the real foundation and Arbio's data. */

export const SNAPSHOT = '2026-11-28T09:00:00.000Z'

export const S01 = {
  reservationId: asId<ReservationId>('rsv-3eeb36b503f1'),
  unitId: asId<UnitId>('unt-a80ad179fd0b'),
  buildingId: asId<BuildingId>('bld-650cdd7b0c00'),
}
export const S02 = {
  reservationId: asId<ReservationId>('rsv-198d6c3f0eda'),
  unitId: asId<UnitId>('unt-04d1cfc2733a'),
  buildingId: asId<BuildingId>('bld-c4dd6b9eba2c'),
  apartmentLock: 'sml-a8eb8ee4c426',
  gate: 'sml-66f47d830895',
}
/** Kanalblick Loft: the broken washing machine (S05). */
export const S05 = {
  reservationId: asId<ReservationId>('rsv-844fbcc19919'),
  unitId: asId<UnitId>('unt-01c572fed84c'),
  buildingId: asId<BuildingId>('bld-51c890fc63a9'),
}
/** Hofgarten Top 7: late check-out (Hoffmann) and early check-in (Berger). */
export const S06 = {
  lateReservationId: asId<ReservationId>('rsv-20f03ee86992'),
  earlyReservationId: asId<ReservationId>('rsv-a461f8854adb'),
  unitId: asId<UnitId>('unt-7c8c5824772c'),
  buildingId: asId<BuildingId>('bld-9582c4544209'),
}
/** Kanalblick 1.2: the router and the outage (S09), and the double booking (S08). */
export const S09 = {
  reservationId: asId<ReservationId>('rsv-c3c3c18f9dec'),
  unitId: asId<UnitId>('unt-467bd4d4d64f'),
  buildingId: asId<BuildingId>('bld-51c890fc63a9'),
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

export function fixedClock(start = SNAPSHOT): SettableClock {
  let now = new Date(start)
  return {
    now: () => new Date(now.getTime()),
    set: (next: Date) => {
      now = new Date(next.getTime())
    },
  }
}

const parsedPlaybooks = playbookApi.parse(seedPlaybooks)
const parsedRules = policyApi.parseRules(seedPolicyRules)

/** Just enough knowledge for reactions: unit attributes first, then stored unit knowledge. */
function testKnowledge(): KnowledgeApi {
  return {
    react: () => [],
    resolve: (world, key, at) =>
      Object.values(world.knowledge).find((k) => !k.retired && k.key === key && k.scope.level === 'unit' && k.scope.unitId === at.unitId),
    lookupAttribute(world, unitId, attributeKey, directory) {
      const unit = directory.getUnit(unitId)
      if (unit !== undefined && Object.hasOwn(unit.attributes, attributeKey)) {
        const value = unit.attributes[attributeKey]
        if (value !== undefined) return { value, source: 'unit_data' }
      }
      const stored = Object.values(world.knowledge).find(
        (k) => !k.retired && k.key === attributeKey && k.scope.level === 'unit' && k.scope.unitId === unitId,
      )
      const value = stored?.value
      return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? { value, source: 'knowledge' } : undefined
    },
    bundleKey: (input) => `${input.kind}|${input.knowledgeKey ?? ''}|${input.topic}|${input.scope.level}`,
    findOpenQuestion: (world, bundleKey) => Object.values(world.questions).find((q) => q.status === 'open' && q.bundleKey === bundleKey),
    precedents: () => [],
    proposeRules: () => [],
    list: () => [],
  }
}

export type TestDeps = CoreDeps & { clock: SettableClock; directory: LiveDirectory }

export function testDeps(clock: SettableClock = fixedClock()): TestDeps {
  return {
    directory: createDirectory(seedReference),
    playbooks: parsedPlaybooks,
    policyRules: parsedRules,
    clock,
    ids: countingIds(),
    state: stateApi,
    playbook: playbookApi,
    policy: policyApi,
    knowledge: testKnowledge(),
  }
}

const TEST_ACTOR: Actor = { kind: 'system', component: 'test' }

/**
 * A miniature engine: appends events, folds them, lets the reactions answer and folds their answers too, until
 * nothing new comes. Like the real engine it calls react exactly once per stored event.
 */
export class Harness {
  readonly deps: TestDeps
  world: WorldState = stateApi.empty()
  readonly log: EventEnvelope[] = []

  constructor(deps = testDeps()) {
    this.deps = deps
  }

  /** Stores an event without reacting to it: history that happened before. */
  given(...payloads: EventPayload[]): this {
    for (const payload of payloads) this.store({ actor: TEST_ACTOR, payload })
    return this
  }

  /** Stores the events, runs the reactions and returns everything the reactions produced. */
  submit(...payloads: EventPayload[]): EventPayload[] {
    const produced: EventPayload[] = []
    const queue: NewEvent[] = payloads.map((payload) => ({ actor: TEST_ACTOR, payload }))
    let guard = 0
    while (queue.length > 0 && guard < 200) {
      guard += 1
      const next = queue.shift()
      if (next === undefined) break
      const stored = this.store(next)
      const answers = react(this.world, stored, this.deps)
      produced.push(...answers.map((a) => a.payload))
      queue.push(...answers)
    }
    return produced
  }

  /** The reactions to one event, without storing what they produce. */
  reactTo(payload: EventPayload): NewEvent[] {
    return react(this.world, this.store({ actor: TEST_ACTOR, payload }), this.deps)
  }

  at(iso: string): this {
    this.deps.clock.set(new Date(iso))
    return this
  }

  private store(event: NewEvent): EventEnvelope {
    const seq = this.world.seq + 1
    const envelope: EventEnvelope = {
      id: asId<EventId>(`event_${seq}`),
      seq,
      at: isoTime(this.deps.clock.now()),
      actor: event.actor,
      ...(event.causedBy === undefined ? {} : { causedBy: event.causedBy }),
      payload: event.payload,
    }
    this.deps.directory.applyEvent(envelope)
    this.world = stateApi.apply(this.world, envelope)
    this.log.push(envelope)
    return envelope
  }
}

export function win(from: string, to: string): TimeWindow {
  return { from: asId<IsoTime>(from), to: asId<IsoTime>(to) }
}

export function fact(key: string, value: FactValue, provenance: FactProvenance = 'inferred'): FactAssertion {
  return { key, value, provenance, at: isoTime(new Date(SNAPSHOT)) }
}

export function messagesOf(payloads: EventPayload[]): AgentMessageSent[] {
  return payloads.filter((p): p is AgentMessageSent => p.type === 'agent.message_sent')
}

export function ofType<T extends EventPayload['type']>(payloads: EventPayload[], type: T): Extract<EventPayload, { type: T }>[] {
  return payloads.filter((p): p is Extract<EventPayload, { type: T }> => p.type === type)
}

/** Opens a case of a reservation and classifies it into a playbook, as perception would. */
export function openCase(
  input: { caseId: string; reservationId: ReservationId; unitId: UnitId; buildingId: BuildingId; language: string; playbookId: string | null },
  facts: FactAssertion[] = [],
): EventPayload[] {
  const caseId = asId<CaseId>(input.caseId)
  const payloads: EventPayload[] = [
    {
      type: 'case.opened',
      caseId,
      reservationId: input.reservationId,
      unitId: input.unitId,
      buildingId: input.buildingId,
      channel: 'web',
      language: input.language,
      source: 'guest',
    },
  ]
  if (input.playbookId !== null) {
    payloads.push({
      type: 'case.classified',
      caseId,
      playbookId: input.playbookId,
      category: parsedPlaybooks.byId[input.playbookId]?.category ?? null,
      confidence: 0.9,
      model: { provider: 'mock', model: 'rules' },
    })
  }
  if (facts.length > 0) payloads.push({ type: 'facts.asserted', caseId, assertions: facts, source: 'perception' })
  return payloads
}
