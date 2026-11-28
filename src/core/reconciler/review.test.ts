import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { ContractorId, EventEnvelope, NewEvent, PayloadOf, QuestionAnswered, QuestionState, ReservationId, StaffId, TicketState } from '@core/contracts'
import { reconcilerApi } from './index'
import { ARBIO, Log, legacyRosterEvents, assertFacts, confirmPlan, openCase, s01, testDeps, type TestDeps } from './test-support'

function ofType<T extends NewEvent['payload']['type']>(events: readonly NewEvent[], type: T): PayloadOf<T>[] {
  return events.map((e) => e.payload).filter((p): p is PayloadOf<T> => p.type === type)
}

const STAFF = asId<StaffId>('staff_sophie')
const KOWALCZYK = asId<ContractorId>(ARBIO.kowalczyk)
const ELEKTRO_BLITZ = asId<ContractorId>(ARBIO.elektroBlitz)

function store(log: Log, deps: TestDeps, envelope: EventEnvelope): NewEvent[] {
  const events = reconcilerApi.react(log.world, envelope, deps)
  log.addAll(events)
  return events
}

function answer(question: QuestionState, fields: Partial<QuestionAnswered>): QuestionAnswered {
  return { type: 'question.answered', questionId: question.id, staffId: STAFF, via: 'voice', answerText: '', understoodAs: '', store: { as: 'none', scope: { level: 'case' } }, ...fields }
}

function questionOf(log: Log, kind: QuestionState['subject']['kind']): QuestionState {
  const question = Object.values(log.world.questions).find((q) => q.subject.kind === kind && q.status === 'open')
  if (question === undefined) throw new Error(`no open ${kind} question`)
  return question
}

function ticketByRule(log: Log, ruleId: string): TicketState {
  const ticket = Object.values(log.world.tickets).find((t) => t.derivedFrom.workRuleId === ruleId && t.status !== 'closed')
  if (ticket === undefined) throw new Error(`no open ticket for ${ruleId}`)
  return ticket
}

describe('review: the stored legacy after-hours answer is read by the option it names (S01)', () => {
  it('S01: "now, do not wait until Monday" sends Kowalczyk now, not on Monday', () => {
    const { deps, log } = s01()
    log.addAll(legacyRosterEvents(reconcilerApi.reconcile(log.world, deps)))
    const question = questionOf(log, 'contractor_cost')
    const events = store(log, deps, log.add(answer(question, { decision: 'approve', answerText: 'Ja, sofort schicken, nicht bis Montag warten', understoodAs: 'Approve the call-out now; do not wait until Monday' })))
    expect(ofType(events, 'ticket.dispatch_requested').map((d) => d.contractorId)).toEqual([KOWALCZYK])
    expect(ofType(events, 'ticket.updated').filter((u) => u.changes.window !== undefined)).toEqual([])
  })

  it('S01: the tapped option (value) picks the next working slot', () => {
    const { deps, log } = s01()
    log.addAll(legacyRosterEvents(reconcilerApi.reconcile(log.world, deps)))
    const question = questionOf(log, 'contractor_cost')
    const events = store(log, deps, log.add(answer(question, { via: 'tap', value: question.options?.[1] ?? null, answerText: 'ok', understoodAs: 'ok' })))
    expect(ofType(events, 'ticket.updated')[0]?.changes.window).toEqual({ from: '2026-11-30T06:00:00.000Z', to: '2026-11-30T15:00:00.000Z' })
    expect(ofType(events, 'ticket.dispatch_requested')).toHaveLength(1)
  })

  it('S01: a rejection that mentions Monday does not book anyone', () => {
    const { deps, log } = s01()
    log.addAll(legacyRosterEvents(reconcilerApi.reconcile(log.world, deps)))
    const question = questionOf(log, 'contractor_cost')
    const events = store(log, deps, log.add(answer(question, { decision: 'reject', answerText: 'Nein, ich kläre das am Montag mit der Eigentümerin', understoodAs: 'Not approved; will talk to the owner on Monday' })))
    expect(ofType(events, 'ticket.dispatch_requested')).toEqual([])
    expect(ofType(events, 'ticket.updated')).toHaveLength(1)
    expect(ofType(events, 'ticket.updated')[0]?.changes).toEqual({})
  })
})

describe('review: an approval never turns into an unapproved call-out fee', () => {
  it('S01 on Friday 15:30: the external firm is approved only after 16:00, so the call-out fee is asked about instead of sending him', () => {
    const { deps, log } = s01({ at: '2026-11-27T14:30:00.000Z' })
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const question = questionOf(log, 'external_contractor')
    log.advance(45)
    const events = store(log, deps, log.add(answer(question, { decision: 'approve', answerText: 'Ja', understoodAs: 'Approve Kowalczyk' })))
    expect(ofType(events, 'ticket.dispatch_requested')).toEqual([])
    const next = reconcilerApi.reconcile(log.world, deps)
    expect(ofType(next, 'ticket.dispatch_requested')).toEqual([])
    const cost = ofType(next, 'question.asked').find((q) => q.subject.kind === 'contractor_cost')
    expect(cost?.amount).toEqual({ amountMinor: 18_000, currency: 'EUR' })
  })
})

describe('review: "book the earliest slot" is carried out', () => {
  it('S01 Loft 31: a partial power cut on Saturday; ElektroBlitz only works on weekdays; approving the earliest slot books Monday 08:00', () => {
    const deps = testDeps()
    const log = new Log(deps)
    const caseId = openCase(log, deps, { caseId: 'case_power', reservationId: ARBIO.annaLoft31, playbookId: 'electricity' })
    confirmPlan(log, caseId, { 'electricity.extent': 'some_rooms', 'electricity.restored': false, 'building.others_affected': false })
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const ticket = ticketByRule(log, 'electrician_partial')
    const question = questionOf(log, 'no_contractor')
    expect(question.ticketId).toBe(ticket.id)
    expect(question.proposal?.answer).toMatch(/30\.? Nov\.?, 08:00/)
    const events = store(log, deps, log.add(answer(question, { decision: 'approve', answerText: 'Ja, Montag früh', understoodAs: 'Book the earliest slot' })))
    expect(ofType(events, 'ticket.dispatch_requested').map((d) => d.contractorId)).toEqual([ELEKTRO_BLITZ])
    expect(ofType(events, 'ticket.updated')[0]?.changes.window).toEqual({ from: '2026-11-30T07:00:00.000Z', to: '2026-11-30T16:00:00.000Z' })
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  })
})

describe('review: the brief and the guest', () => {
  it('a guest name with letters outside A to Z (Chloé Laurent) is removed from the brief', () => {
    const deps = testDeps()
    const log = new Log(deps)
    const caseId = openCase(log, deps, { caseId: 'case_tap', reservationId: asId<ReservationId>('rsv-3a2725a885d0'), playbookId: 'tap' })
    log.add({ type: 'self_help.attempted', caseId, stepId: 'close_fully', attempt: 1, via: 'chat' })
    log.add({ type: 'self_help.result', caseId, stepId: 'close_fully', worked: false, observation: 'Chloé here, still dripping. Laurent', via: 'guest_report' })
    confirmPlan(log, caseId, { 'tap.location': 'bathroom_sink', 'tap.symptom': 'drips', 'tap.drips_after_closing': true })
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const text = JSON.stringify(Object.values(log.world.tickets).map((t) => t.brief))
    expect(text).toMatch(/still dripping/)
    expect(text).not.toMatch(/Chlo/)
    expect(text).not.toMatch(/Laurent/)
  })

  it('S01: "you may go in" that only a model read from a message does not tell the craftsman he may enter', () => {
    const { deps, log, caseId } = s01()
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    assertFacts(log, caseId, { 'access.mode': 'entry_consented' }, 'inferred')
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const repair = ticketByRule(log, 'repair_boiler_urgent')
    expect(repair.brief.access.mode).not.toBe('entry_consented')
  })

  it('S01: when the guest withdraws the entry consent after the job went out, the craftsman is told not to go in', () => {
    const { deps, log, caseId } = s01()
    assertFacts(log, caseId, { 'access.mode': 'entry_consented' }, 'guest_confirmed')
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const question = questionOf(log, 'contractor_cost')
    store(log, deps, log.add(answer(question, { decision: 'approve', answerText: question.options?.[0] ?? '', understoodAs: 'Now' })))
    const repair = ticketByRule(log, 'repair_boiler_urgent')
    log.add({ type: 'ticket.dispatched', ticketId: repair.id, contractorId: KOWALCZYK, channelMessageId: 'wamid.1' })
    log.add({ type: 'ticket.accepted', ticketId: repair.id, contractorId: KOWALCZYK })
    expect(ticketByRule(log, 'repair_boiler_urgent').brief.access.mode).toBe('entry_consented')
    assertFacts(log, caseId, { 'access.mode': 'guest_present' }, 'guest_confirmed')
    const events = reconcilerApi.reconcile(log.world, deps)
    log.addAll(events)
    const notes = ofType(events, 'outbound.requested').filter((o) => o.to.kind === 'contractor' && o.to.contractorId === KOWALCZYK)
    expect(notes).toHaveLength(1)
    expect(notes[0]?.content.kind === 'text' && notes[0].content.text).toMatch(/nicht ohne den Gast/)
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  })
})

describe('review: every call-out fee is approved on its own', () => {
  it('S01 on Friday: an approved cost estimate does not approve a night call-out after the guest says it still does not work', () => {
    const { deps, log, caseId } = s01({ at: '2026-11-27T14:30:00.000Z' })
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    store(log, deps, log.add(answer(questionOf(log, 'external_contractor'), { decision: 'approve', answerText: 'Ja', understoodAs: 'Approve Kowalczyk' })))
    const repair = ticketByRule(log, 'repair_boiler_urgent')
    expect(repair.status).toBe('dispatching')
    log.add({ type: 'ticket.dispatched', ticketId: repair.id, contractorId: KOWALCZYK, channelMessageId: 'wamid.1' })
    log.add({ type: 'ticket.accepted', ticketId: repair.id, contractorId: KOWALCZYK })
    store(log, deps, log.add({ type: 'ticket.work_reported', ticketId: repair.id, contractorId: KOWALCZYK, outcome: 'needs_part', details: { costEstimate: { amountMinor: 42_000, currency: 'EUR' } }, sourceMessageId: asId('msg_1'), confidence: 0.9 }))
    store(log, deps, log.add(answer(questionOf(log, 'contractor_cost'), { decision: 'approve', answerText: 'ok', understoodAs: 'Approved' })))
    log.add({ type: 'ticket.work_reported', ticketId: repair.id, contractorId: KOWALCZYK, outcome: 'done', details: { workDone: 'Zündelektrode getauscht' }, sourceMessageId: asId('msg_2'), confidence: 0.9 })
    log.advance(120)
    store(log, deps, log.add({ type: 'resolution.reported', caseId, worked: false, note: 'F.28 again' }))
    expect(ticketByRule(log, 'repair_boiler_urgent').status).toBe('open')
    const events = reconcilerApi.reconcile(log.world, deps)
    expect(ofType(events, 'ticket.dispatch_requested')).toEqual([])
    expect(ofType(events, 'question.asked').find((q) => q.subject.kind === 'contractor_cost')?.amount).toEqual({ amountMinor: 18_000, currency: 'EUR' })
  })
})
