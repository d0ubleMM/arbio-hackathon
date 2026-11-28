/** Helpers for the tests of this module. Not exported from index.ts. */
import { asId, isoTime } from '@core/contracts'
import type {
  AgentMessageKind,
  CaseId,
  ContractorId,
  CoreDeps,
  EventEnvelope,
  EventPayload,
  IdGenerator,
  IdKinds,
  IsoTime,
  KnowledgeApi,
  NewEvent,
  ReservationId,
  SettableClock,
  TicketId,
  WorldState,
} from '@core/contracts'
import { stateApi } from '@core/state'
import { playbookApi } from '@core/playbook'
import { policyApi } from '@core/policy'
import { createDirectory } from '@server/directory'
import { seedPlaybooks, seedPolicyRules, seedReference } from '@data/seed'

/** The snapshot of Arbio's data pack: Saturday 28 November 2026, 10:00 Europe/Berlin. */
export const SNAPSHOT = '2026-11-28T09:00:00.000Z'

/** Reservations of the situations the tests use. */
export const RSV = {
  /** S01: Anna Zielińska in Lindenhof Loft 31, the Vaillant boiler shows F.28. */
  loft31: asId<ReservationId>('rsv-3eeb36b503f1'),
  /** S02: the late arrival at Studio 11, whose lock battery is dying. */
  studio11: asId<ReservationId>('rsv-198d6c3f0eda'),
  /** S05: five friends arrive at Kanalblick Loft; its washing machine is out of order. */
  kanalblickLoft: asId<ReservationId>('rsv-7d4f21c4d58c'),
  /** S09 and S08: the guest in Kanalblick 1.2 with the router; S08 double-books the flat. */
  kanalblick12: asId<ReservationId>('rsv-c3c3c18f9dec'),
  /** S06: late check-out in Hofgarten Top 7. */
  hofgartenLate: asId<ReservationId>('rsv-20f03ee86992'),
  /** S06: early check-in in Hofgarten Top 7. */
  hofgartenEarly: asId<ReservationId>('rsv-a461f8854adb'),
} as const

export function fixedClock(at: string = SNAPSHOT): SettableClock {
  let now = new Date(at)
  return {
    now: () => new Date(now.getTime()),
    set: (next: Date) => {
      now = new Date(next.getTime())
    },
  }
}

export function countingIds(): IdGenerator {
  let n = 0
  return {
    next<K extends keyof IdKinds>(kind: K): IdKinds[K] {
      n += 1
      return asId<IdKinds[K]>(`${kind}-${n}`)
    },
  }
}

function unused(name: string): never {
  throw new Error(`signals must not call knowledge.${name}`)
}

/** The knowledge module is built elsewhere; signals never uses it. */
const knowledgeStub: KnowledgeApi = {
  react: () => unused('react'),
  resolve: () => unused('resolve'),
  lookupAttribute: () => unused('lookupAttribute'),
  bundleKey: () => unused('bundleKey'),
  findOpenQuestion: () => unused('findOpenQuestion'),
  precedents: () => unused('precedents'),
  proposeRules: () => unused('proposeRules'),
  list: () => unused('list'),
}

const directory = createDirectory(seedReference)
const playbooks = playbookApi.parse(seedPlaybooks)

export function makeDeps(clock: SettableClock = fixedClock()): CoreDeps & { clock: SettableClock } {
  return {
    directory,
    playbooks,
    policyRules: seedPolicyRules,
    clock,
    ids: countingIds(),
    state: stateApi,
    playbook: playbookApi,
    policy: policyApi,
    knowledge: knowledgeStub,
  }
}

/** Adds minutes to an ISO time. */
export function plus(at: string, minutes: number): IsoTime {
  return isoTime(new Date(Date.parse(at) + minutes * 60_000))
}

/** An event log for one test: every event gets the next seq and the time set with at(). */
export class Log {
  readonly events: EventEnvelope[] = []
  private time: string
  private messages = 0

  constructor(start: string = SNAPSHOT) {
    this.time = start
  }

  at(time: string): this {
    this.time = time
    return this
  }

  later(minutes: number): this {
    this.time = plus(this.time, minutes)
    return this
  }

  now(): IsoTime {
    return isoTime(new Date(this.time))
  }

  add(payload: EventPayload, actor: EventEnvelope['actor'] = { kind: 'system', component: 'test' }): this {
    const seq = this.events.length + 1
    this.events.push({ id: asId(`evt-${seq}`), seq, at: this.now(), actor, payload })
    return this
  }

  /** Stores what a core function returned, as the engine would. */
  store(events: NewEvent[]): this {
    for (const e of events) this.add(e.payload, e.actor)
    return this
  }

  world(): WorldState {
    return stateApi.replay(this.events)
  }

  // ----- shortcuts for the events these tests need -----

  open(caseId: CaseId, reservationId: ReservationId): this {
    const reservation = directory.getReservation(reservationId)
    const unit = reservation === undefined ? undefined : directory.getUnit(reservation.unitId)
    if (reservation === undefined || unit === undefined) throw new Error(`unknown reservation ${reservationId}`)
    return this.add({
      type: 'case.opened',
      caseId,
      reservationId,
      unitId: unit.id,
      buildingId: unit.buildingId,
      channel: 'web',
      language: 'en',
    })
  }

  guest(caseId: CaseId, text: string, via: 'chat' | 'plan_correction' | 'live_session' = 'chat'): this {
    this.messages += 1
    return this.add({ type: 'guest.message_received', caseId, messageId: asId(`msg-g${this.messages}`), text, via, mediaIds: [] })
  }

  agent(caseId: CaseId, kind: AgentMessageKind, text: string): this {
    this.messages += 1
    return this.add({ type: 'agent.message_sent', caseId, messageId: asId(`msg-a${this.messages}`), kind, text })
  }

  planProposed(caseId: CaseId, planId = 'plan-1', version = 1): this {
    return this.add({
      type: 'plan.proposed',
      caseId,
      planId: asId(planId),
      version,
      understanding: ['No heating and no hot water'],
      steps: [],
      asks: [],
      basedOnFacts: [],
      findingMediaIds: [],
    })
  }

  planConfirmed(caseId: CaseId, planId = 'plan-1', version = 1): this {
    return this.add({ type: 'plan.confirmed', caseId, planId: asId(planId), version, answers: {} })
  }

  ticket(caseId: CaseId, ticketId: TicketId, team: 'maintenance' | 'local_ops' = 'maintenance'): this {
    const c = this.world().cases[caseId]
    if (c === undefined) throw new Error(`unknown case ${caseId}`)
    return this.add({
      type: 'ticket.created',
      ticketId,
      caseIds: [caseId],
      scope: { level: 'unit', unitId: c.unitId, buildingId: c.buildingId },
      team,
      category: 'heating',
      title: 'Repair',
      guestLabel: 'Repair',
      priority: 'high',
      needsAccess: true,
      brief: { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
      derivedFrom: { playbookId: 'test', playbookVersion: 1, workRuleId: 'repair' },
      dedupeKey: `${ticketId}`,
    })
  }

  scheduled(ticketId: TicketId, contractorId: ContractorId, from: string, to: string): this {
    this.add({ type: 'ticket.dispatched', ticketId, contractorId, channelMessageId: `wa-${ticketId}` })
    this.add({ type: 'ticket.accepted', ticketId, contractorId })
    return this.add({ type: 'ticket.scheduled', ticketId, window: { from: isoTime(new Date(from)), to: isoTime(new Date(to)) }, source: 'contractor' })
  }

  question(caseId: CaseId, questionId: string): this {
    const c = this.world().cases[caseId]
    if (c === undefined) throw new Error(`unknown case ${caseId}`)
    return this.add({
      type: 'question.asked',
      questionId: asId(questionId),
      caseIds: [caseId],
      kind: 'approval',
      subject: { kind: 'free' },
      team: 'guest_comms',
      urgency: 'next_shift',
      text: 'May the guest leave at 14:00?',
      why: 'The next guest arrives the same day.',
      bundleKey: `bundle-${questionId}`,
      scopeHint: { level: 'unit', unitId: c.unitId, buildingId: c.buildingId },
    })
  }
}
