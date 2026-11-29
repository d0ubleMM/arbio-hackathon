import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, EventPayload, EventRefs, EventType, QuestionId, ReservationId, TicketId } from '@core/contracts'
import {
  ALLOW,
  BUILDING_SCOPE,
  C1,
  C2,
  C3,
  COMP,
  CON1,
  E1,
  EVENT_TYPES,
  M1,
  Q1,
  Q2,
  RES1,
  RES2,
  S1,
  SAMPLES,
  T1,
  T2,
  T3,
  U2,
  after,
  baseWorld,
  eur,
  opened,
  outboundRequested,
  questionAsked,
  ticketCreated,
  worldOf,
} from './fixtures'
import { stateApi } from './index'

function refs(caseIds: CaseId[] = [], ticketIds: TicketId[] = [], questionIds: QuestionId[] = []): EventRefs {
  return { caseIds, ticketIds, questionIds }
}

/** The order of the ids is not part of the contract. */
function sorted(value: EventRefs): EventRefs {
  return { caseIds: [...value.caseIds].sort(), ticketIds: [...value.ticketIds].sort(), questionIds: [...value.questionIds].sort() }
}

/** What each sample touches in baseWorld(): C1 has ticket T1 and question Q1, C2 has ticket T2, E1 relates to T1. */
const EXPECTED_REFS: Record<EventType, EventRefs> = {
  'case.opened': refs([C3]),
  'guest.message_received': refs([C1]),
  'guest.media_received': refs([C1]),
  'case.classified': refs([C1]),
  'facts.asserted': refs([C1]),
  'media.analyzed': refs([C1]),
  'finding.confirmed': refs([C1]),
  'decision.recorded': refs([C1]),
  // Names the ticket it is about, without reaching for the other cases of that ticket.
  'agent.message_sent': refs([C1], [T1]),
  'self_help.attempted': refs([C1]),
  'self_help.result': refs([C1]),
  'plan.proposed': refs([C1]),
  'plan.confirmed': refs([C1]),
  'plan.correction_requested': refs([C1]),
  'resolution.check_sent': refs([C1], [T1]),
  'resolution.reported': refs([C1]),
  'case.resolved': refs([C1]),
  'case.reopened': refs([C1]),
  'signal.raised': refs([C1]),
  'human.offered': refs([C1]),
  'human.offer_answered': refs([C1]),
  'human.requested': refs([C1]),
  'case.handed_over': refs([C1]),
  'case.taken_over': refs([C1]),
  'case.returned_to_agent': refs([C1]),
  'staff.message_sent': refs([C1]),
  'live.session_offered': refs([C1]),
  'live.session_started': refs([C1]),
  'live.session_completed': refs([C1]),
  'ticket.created': refs([C1, C2], [T3]),
  'ticket.updated': refs([C1], [T1]),
  'ticket.case_linked': refs([C1, C2], [T1]),
  'ticket.dispatch_requested': refs([C1], [T1]),
  'ticket.dispatched': refs([C1], [T1]),
  'ticket.dispatch_failed': refs([C1], [T1]),
  'ticket.accepted': refs([C1], [T1]),
  'ticket.declined': refs([C1], [T1]),
  'ticket.scheduled': refs([C1], [T1]),
  'contractor.message_received': refs([C1], [T1]),
  'ticket.work_reported': refs([C1], [T1]),
  'ticket.merged': refs([C1, C2], [T1, T2]),
  'ticket.closed': refs([C1], [T1]),
  'ticket.reopened': refs([C1], [T1]),
  'ticket.reminder_sent': refs([C1], [T1]),
  'ticket.external_synced': refs([C1], [T1]),
  // The ticket the question belongs to and the ticket its subject names.
  'question.asked': refs([C1, C2], [T1, T2], [Q2]),
  'question.case_added': refs([C1, C2], [], [Q1]),
  'question.quote_requested': refs([C1], [], [Q1]),
  'question.answered': refs([C1], [], [Q1]),
  'question.withdrawn': refs([C1], [], [Q1]),
  'knowledge.stored': refs([], [T1], [Q1]),
  'knowledge.retired': refs(),
  'knowledge.conflict_detected': refs([], [], [Q1]),
  'rule.proposed': refs(),
  'rule.decided': refs(),
  'verification.requested': refs([C1]),
  'verification.completed': refs([C1]),
  'compensation.proposed': refs([C1]),
  'compensation.decided': refs([C1]),
  'compensation.offered': refs([C1]),
  'compensation.answered': refs([C1]),
  'system_action.requested': refs([C1]),
  'system_action.completed': refs([C1]),
  'outbound.requested': refs([C1], [T1], [Q1]),
  // E1 is the job card for T1; it relates to no case directly.
  'outbound.delivered': refs([], [T1]),
  'outbound.failed': refs([], [T1]),
  'security.flagged': refs([C1]),
  'case.history_imported': refs([C1]),
  // ISSUE2 is named by no case yet.
  'issue.detected': refs(),
  // ISSUE1 lists C2.
  'issue.resolved': refs([C2]),
  // Related to building B1 only: every open case in it.
  'external.message_received': refs([C1, C2]),
  // No case carries the note of X1 in the base world.
  'external.message_interpreted': refs(),
  // The lock of unit U2.
  'device.event_received': refs([C2]),
  // A booking of unit U1 that overlaps C1.
  'reservation.upserted': refs([C1]),
  // Both cases belong to RES1.
  'stay.changed': refs([C1, C2]),
  'job.updated': refs([C1, C2]),
}

describe('refsOf', () => {
  it.each(EVENT_TYPES)('%s', (type) => {
    const before = baseWorld()
    const afterEvent = after(before, SAMPLES[type])

    // The same answer for the world before and after the event, so callers may index with either.
    expect(sorted(stateApi.refsOf(SAMPLES[type], afterEvent))).toStrictEqual(sorted(EXPECTED_REFS[type]))
    expect(sorted(stateApi.refsOf(SAMPLES[type], before))).toStrictEqual(sorted(EXPECTED_REFS[type]))
  })

  it('names each id once', () => {
    const world = worldOf(opened(C1), ticketCreated(T1, [C1]), ticketCreated(T2, [C1]))
    const merged: EventPayload = { type: 'ticket.merged', survivorTicketId: T1, mergedTicketIds: [T2, T2, T1], scope: BUILDING_SCOPE, reason: 'x' }
    expect(stateApi.refsOf(merged, world)).toStrictEqual(refs([C1], [T1, T2]))
    expect(stateApi.refsOf(ticketCreated(T3, [C1, C1]), world)).toStrictEqual(refs([C1], [T3]))
    expect(stateApi.refsOf({ type: 'resolution.check_sent', caseId: C1, ticketIds: [T1, T1] }, world)).toStrictEqual(refs([C1], [T1]))
  })

  it('names ids from the payload whether or not they exist, and follows only links that exist', () => {
    const empty = stateApi.empty()
    expect(stateApi.refsOf(opened(C1), empty)).toStrictEqual(refs([C1]))
    expect(stateApi.refsOf(ticketCreated(T1, [C1]), empty)).toStrictEqual(refs([C1], [T1]))
    expect(stateApi.refsOf(SAMPLES['ticket.accepted'], empty)).toStrictEqual(refs([], [T1]))
    expect(stateApi.refsOf(SAMPLES['question.answered'], empty)).toStrictEqual(refs([], [], [Q1]))
    expect(stateApi.refsOf(SAMPLES['outbound.delivered'], empty)).toStrictEqual(refs())
  })

  it('follows a ticket to all its cases, including those gained by a later link or merge', () => {
    const world = worldOf(opened(C1), opened(C2), opened(C3), ticketCreated(T1, [C1]), ticketCreated(T2, [C2]))
    const accepted: EventPayload = { type: 'ticket.accepted', ticketId: T1, contractorId: CON1 }
    expect(stateApi.refsOf(accepted, world)).toStrictEqual(refs([C1], [T1]))

    const linked = after(world, { type: 'ticket.case_linked', ticketId: T1, caseId: C3 })
    expect(sorted(stateApi.refsOf(accepted, linked))).toStrictEqual(refs([C1, C3], [T1]))

    const merged = after(linked, { type: 'ticket.merged', survivorTicketId: T1, mergedTicketIds: [T2], scope: BUILDING_SCOPE, reason: 'x' })
    expect(sorted(stateApi.refsOf(accepted, merged))).toStrictEqual(refs([C1, C2, C3], [T1]))
  })

  it('reads what an outbound message relates to, also from its content', () => {
    const reminder = outboundRequested(E1, { content: { kind: 'reminder', ticketId: T2, text: 'Bitte melden' }, relatesTo: { caseId: C1 } })
    expect(stateApi.refsOf(reminder, stateApi.empty())).toStrictEqual(refs([C1], [T2]))

    const secret = outboundRequested(E1, {
      to: { kind: 'guest', reservationId: RES1 },
      content: { kind: 'secret', secret: { unitId: U2, name: 'door_code' }, template: 'access_code' },
      relatesTo: {},
    })
    expect(stateApi.refsOf(secret, stateApi.empty())).toStrictEqual(refs())
    expect(stateApi.refsOf({ type: 'outbound.failed', effectId: E1, reason: 'x', retryable: false }, worldOf(reminder))).toStrictEqual(refs([C1], [T2]))
  })

  it('touches no case for a contractor message that could not be mapped to a ticket', () => {
    const { ticketId: _unmapped, ...unmapped } = SAMPLES['contractor.message_received']
    expect(stateApi.refsOf(unmapped, baseWorld())).toStrictEqual(refs())
  })

  it('touches no case for a security flag without one', () => {
    expect(stateApi.refsOf({ type: 'security.flagged', kind: 'webhook_signature_invalid', detail: 'vonage_inbound' }, baseWorld())).toStrictEqual(refs())
  })
})

describe('ticketsOfCase', () => {
  it('lists the tickets of a case in the order they were linked, whatever their status', () => {
    const world = after(
      worldOf(opened(C1), opened(C2), ticketCreated(T2, [C2]), ticketCreated(T1, [C1]), ticketCreated(T3, [C1, C2])),
      { type: 'ticket.case_linked', ticketId: T2, caseId: C1 },
      { type: 'ticket.closed', ticketId: T1, reason: 'cancelled' },
    )
    expect(stateApi.ticketsOfCase(world, C1).map((ticket) => [ticket.id, ticket.status])).toStrictEqual([
      [T1, 'closed'],
      [T3, 'open'],
      [T2, 'open'],
    ])
    expect(stateApi.ticketsOfCase(world, C2).map((ticket) => ticket.id)).toStrictEqual([T2, T3])
    expect(stateApi.ticketsOfCase(world, C1)[0]).toBe(world.tickets[T1])
  })

  it('includes the survivor of a merge for every case it took in', () => {
    const world = after(worldOf(opened(C1), opened(C2), ticketCreated(T1, [C1]), ticketCreated(T2, [C2])), {
      type: 'ticket.merged',
      survivorTicketId: T1,
      mergedTicketIds: [T2],
      scope: BUILDING_SCOPE,
      reason: 'incident',
    })
    expect(stateApi.ticketsOfCase(world, C2).map((ticket) => [ticket.id, ticket.status])).toStrictEqual([
      [T2, 'closed'],
      [T1, 'open'],
    ])
  })

  it('is empty for a case without tickets and for an unknown case', () => {
    const world = worldOf(opened(C1))
    expect(stateApi.ticketsOfCase(world, C1)).toStrictEqual([])
    expect(stateApi.ticketsOfCase(world, C2)).toStrictEqual([])
    expect(stateApi.ticketsOfCase(stateApi.empty(), C1)).toStrictEqual([])
  })
})

describe('openQuestionsOfCase', () => {
  it('lists only the questions that are still open', () => {
    const q3 = asId<QuestionId>('question_3')
    const world = after(
      worldOf(opened(C1), opened(C2), questionAsked(Q1, [C1]), questionAsked(Q2, [C1, C2]), questionAsked(q3, [C1])),
      { type: 'question.answered', questionId: Q1, staffId: S1, via: 'tap', answerText: 'ja', understoodAs: 'yes', store: { as: 'none', scope: { level: 'case' } } },
      { type: 'question.withdrawn', questionId: q3, reason: 'no_longer_needed' },
    )
    expect(stateApi.openQuestionsOfCase(world, C1).map((question) => question.id)).toStrictEqual([Q2])
    expect(stateApi.openQuestionsOfCase(world, C2).map((question) => question.id)).toStrictEqual([Q2])
    expect(stateApi.openQuestionsOfCase(world, C1)[0]).toBe(world.questions[Q2])
  })

  it('includes a question the case joined later', () => {
    const world = after(worldOf(opened(C1), opened(C2), questionAsked(Q1, [C1])), { type: 'question.case_added', questionId: Q1, caseId: C2 })
    expect(stateApi.openQuestionsOfCase(world, C2).map((question) => question.id)).toStrictEqual([Q1])
  })

  it('is empty for a case without questions and for an unknown case', () => {
    expect(stateApi.openQuestionsOfCase(worldOf(opened(C1)), C1)).toStrictEqual([])
    expect(stateApi.openQuestionsOfCase(worldOf(opened(C1)), C2)).toStrictEqual([])
  })
})

describe('casesOfReservation', () => {
  it('lists the cases of a reservation in the order they were opened', () => {
    const world = worldOf(opened(C2), opened(C3, { reservationId: RES2 }), opened(C1))
    expect(stateApi.casesOfReservation(world, RES1).map((c) => c.id)).toStrictEqual([C2, C1])
    expect(stateApi.casesOfReservation(world, RES2).map((c) => c.id)).toStrictEqual([C3])
    expect(stateApi.casesOfReservation(world, RES1)[0]).toBe(world.cases[C2])
  })

  it('is empty for a reservation without cases', () => {
    expect(stateApi.casesOfReservation(worldOf(opened(C1)), RES2)).toStrictEqual([])
    expect(stateApi.casesOfReservation(stateApi.empty(), asId<ReservationId>('toString'))).toStrictEqual([])
  })
})

describe('compensationGranted', () => {
  const proposed = (caseId: CaseId, ruleId: string, amountMinor: number): EventPayload => ({
    type: 'compensation.proposed',
    caseId,
    ruleId,
    kind: 'refund',
    requested: eur(amountMinor),
    policy: ALLOW,
  })
  const decided = (caseId: CaseId, ruleId: string, amountMinor: number, approved = true): EventPayload => ({
    type: 'compensation.decided',
    caseId,
    ruleId,
    approved,
    amount: eur(amountMinor),
    by: 'policy',
  })
  const offered = (caseId: CaseId, ruleId: string, amountMinor: number): EventPayload => ({ type: 'compensation.offered', caseId, ruleId, amount: eur(amountMinor) })
  const answered = (caseId: CaseId, ruleId: string, accepted: boolean): EventPayload => ({ type: 'compensation.answered', caseId, ruleId, accepted })

  it('is zero as long as nothing was decided', () => {
    const world = after(worldOf(opened(C1)), proposed(C1, COMP, 5000))
    expect(stateApi.compensationGranted(world, { caseId: C1 })).toStrictEqual(eur(0))
    expect(stateApi.compensationGranted(world, { reservationId: RES1 })).toStrictEqual(eur(0))
  })

  it('counts the decided amount, not the requested one, once approved, offered or accepted', () => {
    const approved = after(worldOf(opened(C1)), proposed(C1, COMP, 5000), decided(C1, COMP, 3000))
    expect(stateApi.compensationGranted(approved, { caseId: C1 })).toStrictEqual(eur(3000))

    const afterOffer = after(approved, offered(C1, COMP, 3000))
    expect(stateApi.compensationGranted(afterOffer, { caseId: C1 })).toStrictEqual(eur(3000))

    const accepted = after(afterOffer, answered(C1, COMP, true))
    expect(stateApi.compensationGranted(accepted, { caseId: C1 })).toStrictEqual(eur(3000))
  })

  it('does not count what was rejected or declined', () => {
    const rejected = after(worldOf(opened(C1)), proposed(C1, COMP, 5000), decided(C1, COMP, 5000, false))
    expect(stateApi.compensationGranted(rejected, { caseId: C1 })).toStrictEqual(eur(0))

    const declined = after(worldOf(opened(C1)), proposed(C1, COMP, 5000), decided(C1, COMP, 3000), offered(C1, COMP, 3000), answered(C1, COMP, false))
    expect(stateApi.compensationGranted(declined, { caseId: C1 })).toStrictEqual(eur(0))
  })

  it('sums over the rules of a case and over the cases of a reservation', () => {
    const world = after(
      worldOf(opened(C1), opened(C2), opened(C3, { reservationId: RES2 })),
      proposed(C1, 'night_1', 2000),
      decided(C1, 'night_1', 2000),
      proposed(C1, 'night_2', 2500),
      decided(C1, 'night_2', 2500),
      offered(C1, 'night_2', 2500),
      proposed(C1, 'goodwill', 9000),
      proposed(C2, 'night_1', 1000),
      decided(C2, 'night_1', 700),
      answered(C2, 'night_1', true),
      proposed(C3, 'night_1', 4000),
      decided(C3, 'night_1', 4000),
    )
    expect(stateApi.compensationGranted(world, { caseId: C1 })).toStrictEqual(eur(4500))
    expect(stateApi.compensationGranted(world, { caseId: C2 })).toStrictEqual(eur(700))
    expect(stateApi.compensationGranted(world, { reservationId: RES1 })).toStrictEqual(eur(5200))
    expect(stateApi.compensationGranted(world, { reservationId: RES2 })).toStrictEqual(eur(4000))
  })

  it('counts the requested amount for an acceptance that has no decided amount', () => {
    const world = after(worldOf(opened(C1)), proposed(C1, COMP, 5000), answered(C1, COMP, true))
    expect(world.cases[C1].compensation[0].amount).toBeUndefined()
    expect(stateApi.compensationGranted(world, { caseId: C1 })).toStrictEqual(eur(5000))
  })

  it('is zero for an unknown case or reservation', () => {
    const world = worldOf(opened(C1))
    expect(stateApi.compensationGranted(world, { caseId: C2 })).toStrictEqual(eur(0))
    expect(stateApi.compensationGranted(world, { reservationId: RES2 })).toStrictEqual(eur(0))
    expect(M1).toBeDefined()
  })
})
