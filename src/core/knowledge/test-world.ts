/**
 * Test support for the knowledge module: Arbio's real reference data, the real seed playbooks and policy,
 * a fixed clock at the snapshot and a counting id generator. Worlds are built by replaying events through
 * stateApi. Imported by tests only.
 */
import type {
  Actor,
  BuildingId,
  CaseId,
  Clock,
  ContractorId,
  CoreDeps,
  EventEnvelope,
  EventId,
  EventPayload,
  IdGenerator,
  IdKinds,
  IsoTime,
  KnowledgeId,
  KnowledgeScope,
  KnowledgeStored,
  Money,
  NewEvent,
  QuestionAnswered,
  QuestionAsked,
  QuestionId,
  QuestionSubject,
  ReservationId,
  Scope,
  StaffId,
  TicketId,
  UnitId,
  WorldState,
} from '@core/contracts'
import { asId } from '@core/contracts'
import { playbookApi } from '@core/playbook'
import { policyApi } from '@core/policy'
import { stateApi } from '@core/state'
import { seedPlaybooks, seedPolicyRules, seedReference } from '@data/seed'
import { createDirectory } from '@server/directory'
import { knowledgeApi } from './index'

export const SNAPSHOT = '2026-11-28T09:00:00.000Z' as IsoTime

/** Arbio's flats used in the tests (data/arbio-pack, mapped by seedReference). */
export const LINDENHOF_BACK = asId<BuildingId>('bld-650cdd7b0c00')
export const LINDENHOF_FRONT = asId<BuildingId>('bld-c4dd6b9eba2c')
export const KANALBLICK = asId<BuildingId>('bld-51c890fc63a9')
export const HOFGARTEN = asId<BuildingId>('bld-9582c4544209')

export const LOFT_31 = { unitId: asId<UnitId>('unt-a80ad179fd0b'), buildingId: LINDENHOF_BACK, reservationId: asId<ReservationId>('rsv-3eeb36b503f1') }
export const GARDEN_02 = { unitId: asId<UnitId>('unt-f781c5368a2e'), buildingId: LINDENHOF_BACK, reservationId: asId<ReservationId>('rsv-02979f46a940') }
export const STUDIO_11 = { unitId: asId<UnitId>('unt-04d1cfc2733a'), buildingId: LINDENHOF_FRONT, reservationId: asId<ReservationId>('rsv-198d6c3f0eda') }
export const KANALBLICK_LOFT = { unitId: asId<UnitId>('unt-01c572fed84c'), buildingId: KANALBLICK, reservationId: asId<ReservationId>('rsv-7d4f21c4d58c') }
export const KANALBLICK_12 = { unitId: asId<UnitId>('unt-467bd4d4d64f'), buildingId: KANALBLICK, reservationId: asId<ReservationId>('rsv-c3c3c18f9dec') }
/** Hofgarten Top 7: Tom's late check-out and Familie Weber's early check-in on the same day (S06). */
export const TOP_7_LATE = { unitId: asId<UnitId>('unt-7c8c5824772c'), buildingId: HOFGARTEN, reservationId: asId<ReservationId>('rsv-20f03ee86992') }
export const TOP_7_EARLY = { unitId: asId<UnitId>('unt-7c8c5824772c'), buildingId: HOFGARTEN, reservationId: asId<ReservationId>('rsv-a461f8854adb') }
export const TOP_3 = { unitId: asId<UnitId>('unt-a3bd2dc97b50'), buildingId: HOFGARTEN, reservationId: asId<ReservationId>('rsv-0a334b7e3d49') }
export const PENTHOUSE = { unitId: asId<UnitId>('unt-f7264edf7620'), buildingId: HOFGARTEN, reservationId: asId<ReservationId>('rsv-7cb7747f20b4') }

export type Flat = typeof LOFT_31

export const STAFF = asId<StaffId>('80204b2637f39f058f9823c3')
export const KOWALCZYK = asId<ContractorId>('b70fe5232d0d2703da973a5d')
export const WAGNER = asId<ContractorId>('7e44e81f4cea178f780ffa7e')

export function unitScope(flat: Flat): KnowledgeScope {
  return { level: 'unit', unitId: flat.unitId, buildingId: flat.buildingId }
}
export function buildingScope(buildingId: BuildingId): KnowledgeScope {
  return { level: 'building', buildingId }
}
export const GLOBAL: KnowledgeScope = { level: 'global' }

export function euro(amountMinor: number): Money {
  return { amountMinor, currency: 'EUR' }
}

export function countingIds(): IdGenerator {
  const counts: Partial<Record<keyof IdKinds, number>> = {}
  return {
    next<K extends keyof IdKinds>(kind: K): IdKinds[K] {
      const n = (counts[kind] ?? 0) + 1
      counts[kind] = n
      return asId<IdKinds[K]>(`${kind}-${n}`)
    },
  }
}

export const fixedClock: Clock = { now: () => new Date(SNAPSHOT) }

export const directory = createDirectory(seedReference)
export const playbooks = playbookApi.parse(seedPlaybooks)

export function coreDeps(ids: IdGenerator = countingIds()): CoreDeps {
  return {
    directory,
    playbooks,
    policyRules: seedPolicyRules,
    clock: fixedClock,
    ids,
    state: stateApi,
    playbook: playbookApi,
    policy: policyApi,
    knowledge: knowledgeApi,
  }
}

const SYSTEM: Actor = { kind: 'system', component: 'test' }
const STAFF_ACTOR: Actor = { kind: 'staff', staffId: STAFF }
/** Log times start an hour before the snapshot and move one minute per event, so "newest" is the log order. */
const LOG_START = Date.parse('2026-11-28T08:00:00.000Z')

/** An event log folded through stateApi, with the knowledge reactor run on demand. */
export class TestLog {
  readonly events: EventEnvelope[] = []
  world: WorldState = stateApi.empty()
  readonly deps: CoreDeps

  constructor(deps: CoreDeps = coreDeps()) {
    this.deps = deps
  }

  append(payload: EventPayload, actor: Actor = SYSTEM, causedBy?: EventId): EventEnvelope {
    const seq = this.events.length + 1
    const at = new Date(LOG_START + seq * 60_000).toISOString() as IsoTime
    const envelope: EventEnvelope = {
      id: asId<EventId>(`evt-${seq}`),
      seq,
      at,
      actor,
      ...(causedBy === undefined ? {} : { causedBy }),
      payload,
    }
    this.events.push(envelope)
    this.world = stateApi.apply(this.world, envelope)
    return envelope
  }

  appendAll(events: NewEvent[]): EventEnvelope[] {
    return events.map((event) => this.append(event.payload, event.actor, event.causedBy))
  }

  /** Runs the knowledge reactor on a stored event and returns what it produced, without storing it. */
  react(envelope: EventEnvelope): NewEvent[] {
    return knowledgeApi.react(this.world, envelope, this.deps)
  }

  /** Appends the payload, lets the reactor answer and stores the answer too. */
  appendAndReact(payload: EventPayload, actor: Actor = SYSTEM): NewEvent[] {
    const produced = this.react(this.append(payload, actor))
    this.appendAll(produced)
    return produced
  }

  openCase(caseId: string, flat: Flat, playbookId: string): CaseId {
    const id = asId<CaseId>(caseId)
    this.append({ type: 'case.opened', caseId: id, reservationId: flat.reservationId, unitId: flat.unitId, buildingId: flat.buildingId, channel: 'web', language: 'de', source: 'guest' })
    const playbook = playbooks.byId[playbookId]
    if (playbook === undefined) throw new Error(`unknown playbook ${playbookId}`)
    this.append({ type: 'case.classified', caseId: id, playbookId, category: playbook.category, confidence: 0.95, model: { provider: 'test', model: 'fixed' } })
    return id
  }

  ask(questionId: string, caseIds: CaseId[], subject: QuestionSubject, over: Partial<QuestionAsked> = {}): QuestionId {
    const id = asId<QuestionId>(questionId)
    const scopeHint: KnowledgeScope = subject.kind === 'unit_attribute' ? { level: 'unit', unitId: subject.unitId, buildingId: this.buildingOf(subject.unitId) } : GLOBAL
    this.append({
      type: 'question.asked',
      questionId: id,
      caseIds,
      kind: subject.kind === 'compensation' || subject.kind === 'system_action' ? 'approval' : 'knowledge',
      subject,
      team: 'guest_comms',
      urgency: 'now',
      text: 'Kurze Frage an das Team',
      why: 'Ohne die Antwort kann ich nicht weitermachen.',
      bundleKey: `test|${questionId}`,
      scopeHint,
      ...over,
    })
    return id
  }

  answer(questionId: QuestionId, over: Partial<QuestionAnswered>): NewEvent[] {
    return this.appendAndReact(
      {
        type: 'question.answered',
        questionId,
        staffId: STAFF,
        via: 'tap',
        answerText: 'Antwort',
        understoodAs: 'Antwort',
        store: { as: 'none', scope: { level: 'case' } },
        ...over,
      },
      STAFF_ACTOR,
    )
  }

  /** Stores knowledge directly, as an earlier answer would have. */
  store(fields: Omit<KnowledgeStored, 'type' | 'knowledgeId'> & { knowledgeId: string }): KnowledgeId {
    const knowledgeId = asId<KnowledgeId>(fields.knowledgeId)
    this.append({ ...fields, type: 'knowledge.stored', knowledgeId })
    return knowledgeId
  }

  ticket(ticketId: string, caseIds: CaseId[], scope: Scope, category: string): TicketId {
    const id = asId<TicketId>(ticketId)
    this.append({
      type: 'ticket.created',
      ticketId: id,
      caseIds,
      scope,
      team: 'maintenance',
      skill: 'plumbing',
      category,
      title: 'Reparatur',
      guestLabel: 'Ein Handwerker kommt vorbei',
      priority: 'normal',
      needsAccess: true,
      brief: { problem: ['Wasserhahn tropft'], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'guest_present' }, likelyParts: [] },
      derivedFrom: { playbookId: category, playbookVersion: 1, workRuleId: `repair_${category}` },
      dedupeKey: `${scope.level}|${category}|${ticketId}`,
    })
    return id
  }

  private buildingOf(unitId: UnitId): BuildingId {
    const unit = directory.getUnit(unitId)
    if (unit === undefined) throw new Error(`unknown unit ${unitId}`)
    return unit.buildingId
  }
}

export function payloads(events: NewEvent[]): EventPayload[] {
  return events.map((event) => event.payload)
}

export function staffFact(key: string, value: KnowledgeStored['value'], scope: KnowledgeScope, knowledgeId: string): Omit<KnowledgeStored, 'type' | 'knowledgeId'> & { knowledgeId: string } {
  return { knowledgeId, kind: 'fact', key, value, scope, author: { kind: 'staff', staffId: STAFF }, trust: 'confirmed' }
}

export function reportedFact(key: string, value: KnowledgeStored['value'], scope: KnowledgeScope, knowledgeId: string): Omit<KnowledgeStored, 'type' | 'knowledgeId'> & { knowledgeId: string } {
  return { knowledgeId, kind: 'fact', key, value, scope, author: { kind: 'contractor', contractorId: KOWALCZYK }, trust: 'reported' }
}

/** Freezes a value and everything inside it, so that any write by the code under test throws. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const inner of Object.values(value)) deepFreeze(inner)
  }
  return value
}
