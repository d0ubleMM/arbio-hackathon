import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { ContractorId, EventEnvelope, MessageId, NewEvent, PayloadOf, QuestionAnswered, QuestionState, StaffId, TicketState } from '@core/contracts'
import { reconcilerApi } from './index'
import { ARBIO, Log, legacyRosterEvents, assertFacts, confirmPlan, openCase, s01, testDeps, type TestDeps } from './test-support'

function ofType<T extends NewEvent['payload']['type']>(events: readonly NewEvent[], type: T): PayloadOf<T>[] {
  return events.map((e) => e.payload).filter((p): p is PayloadOf<T> => p.type === type)
}

const STAFF = asId<StaffId>('staff_sophie')
const KOWALCZYK = asId<ContractorId>(ARBIO.kowalczyk)

/** Stores an event and lets the reconciler react to it, as the engine does. */
function store(log: Log, deps: TestDeps, envelope: EventEnvelope): NewEvent[] {
  const events = reconcilerApi.react(log.world, envelope, deps)
  log.addAll(events)
  return events
}

function answer(question: QuestionState, fields: Partial<QuestionAnswered>): QuestionAnswered {
  return {
    type: 'question.answered',
    questionId: question.id,
    staffId: STAFF,
    via: 'tap',
    answerText: '',
    understoodAs: '',
    store: { as: 'none', scope: { level: 'case' } },
    ...fields,
  }
}

function costQuestion(log: Log): QuestionState {
  const question = Object.values(log.world.questions).find((q) => q.subject.kind === 'contractor_cost')
  if (question === undefined) throw new Error('no cost question')
  return question
}

function repairTicket(log: Log): TicketState {
  const ticket = Object.values(log.world.tickets).find((t) => t.derivedFrom.workRuleId === 'repair_boiler_urgent')
  if (ticket === undefined) throw new Error('no repair ticket')
  return ticket
}

function s01WithQuestion(): { deps: TestDeps; log: Log } {
  const { deps, log } = s01()
  log.addAll(legacyRosterEvents(reconcilerApi.reconcile(log.world, deps)))
  return { deps, log }
}

/** S01 with the call-out approved: the job card went to Kowalczyk and he received it. */
function s01Dispatched(): { deps: TestDeps; log: Log } {
  const { deps, log } = s01WithQuestion()
  const question = costQuestion(log)
  store(log, deps, log.add(answer(question, { decision: 'approve', answerText: question.options?.[0] ?? '', understoodAs: 'Approve the call-out now' })))
  log.add({ type: 'ticket.dispatched', ticketId: repairTicket(log).id, contractorId: KOWALCZYK, channelMessageId: 'wamid.1' })
  return { deps, log }
}

describe('react: the back office answers a stored legacy after-hours approval (S01)', () => {
  it('S01: "now with the surcharge" sends the job card to Kowalczyk with the brief and accept/decline buttons', () => {
    const { deps, log } = s01WithQuestion()
    const question = costQuestion(log)
    const events = store(log, deps, log.add(answer(question, { decision: 'approve', answerText: question.options?.[0] ?? '', understoodAs: 'Now with the call-out fee' })))
    const ticket = repairTicket(log)
    expect(ofType(events, 'ticket.dispatch_requested')).toEqual([{ type: 'ticket.dispatch_requested', ticketId: ticket.id, contractorId: KOWALCZYK, effectId: expect.any(String) }])
    const [card] = ofType(events, 'outbound.requested')
    expect(card?.to).toEqual({ kind: 'contractor', contractorId: KOWALCZYK })
    expect(card?.channel).toBe('web')
    if (card?.content.kind !== 'job_card') throw new Error('expected a job card')
    expect(card.content.ticketId).toBe(ticket.id)
    expect(card.content.mediaIds).toEqual(['media_display'])
    expect(card.content.quickReplies).toEqual([
      { id: `accept:${ticket.id}`, label: 'Annehmen' },
      { id: `decline:${ticket.id}`, label: 'Ablehnen' },
    ])
    expect(card.content.text).toContain('Neuer Auftrag von Arbio (dringend)')
    expect(card.content.text).toContain('Lindenhof Loft 31, Lindenhofer Straße 38, 10437 Berlin')
    expect(card.content.text).toContain('Therme / Warmwasser: Vaillant ecoTEC, installed 2009')
    expect(card.content.text).toContain('Hat nicht geholfen: ')
    expect(card.content.text).toContain('keine Termine und kein Geld')
    expect(card.content.text).not.toMatch(/Zieli|Anna|\+48/)
    expect(card.relatesTo.ticketId).toBe(ticket.id)
    // The world now reflects the dispatch: reconcile has nothing to add.
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  })

  it('S01: "Monday at the normal rate" books Kowalczyk’s next working slot and says so on the ticket', () => {
    const { deps, log } = s01WithQuestion()
    const question = costQuestion(log)
    const events = store(log, deps, log.add(answer(question, { decision: 'reject', answerText: question.options?.[1] ?? '', understoodAs: 'Monday at the normal rate' })))
    const [update] = ofType(events, 'ticket.updated')
    expect(update?.changes.window).toEqual({ from: '2026-11-30T06:00:00.000Z', to: '2026-11-30T15:00:00.000Z' })
    expect(update?.reason).toBe('Das Backoffice hat den nächsten regulären Termin zum normalen Tarif gewählt: Monday at the normal rate')
    expect(ofType(events, 'ticket.dispatch_requested')).toHaveLength(1)
    const [card] = ofType(events, 'outbound.requested')
    expect(card?.content.kind === 'job_card' && card.content.text).toContain('Termin: Mo., 30. Nov., 07:00 bis 16:00')
  })

  it('S01: a plain no leaves the ticket open with the reason and is not asked again', () => {
    const { deps, log } = s01WithQuestion()
    const question = costQuestion(log)
    const events = store(log, deps, log.add(answer(question, { decision: 'reject', answerText: 'Nein, erst mit der Eigentümerin sprechen', understoodAs: 'Not approved: talk to the owner first' })))
    expect(ofType(events, 'ticket.updated').map((u) => u.reason)).toEqual(['Das Backoffice hat die Anfahrtspauschale nicht freigegeben: Not approved: talk to the owner first'])
    expect(ofType(events, 'ticket.dispatch_requested')).toEqual([])
    expect(repairTicket(log).status).toBe('open')
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  })
})

describe('reconcile after a failed delivery', () => {
  it('S01: a job card that could not be delivered is not sent to the same number again', () => {
    const { deps, log } = s01Dispatched()
    const ticket = repairTicket(log)
    const effect = Object.values(log.world.effects).find((e) => e.request.content.kind === 'job_card' && e.request.content.ticketId === ticket.id)
    if (effect === undefined) throw new Error('no job card')
    log.add({ type: 'outbound.failed', effectId: effect.id, reason: 'invalid_number', retryable: false })
    log.add({ type: 'ticket.dispatch_failed', ticketId: ticket.id, contractorId: KOWALCZYK, reason: 'invalid_number' })
    const events = reconcilerApi.reconcile(log.world, deps)
    expect(ofType(events, 'ticket.dispatch_requested')).toEqual([])
    expect(ofType(events, 'question.asked').map((q) => q.subject.kind)).toEqual(['no_contractor'])
  })
})

describe('react: craftsmen’s reports', () => {
  it('S01: "wrong team" closes the ticket as superseded and hands the same brief to the named team', () => {
    const { deps, log } = s01Dispatched()
    const ticket = repairTicket(log)
    const events = store(
      log,
      deps,
      log.add({ type: 'ticket.work_reported', ticketId: ticket.id, contractorId: KOWALCZYK, outcome: 'wrong_team', details: { otherTeam: 'local_ops', note: 'Gasgeruch? Bitte Property Management' }, sourceMessageId: asId<MessageId>('msg_1'), confidence: 0.8 }),
    )
    expect(ofType(events, 'ticket.closed')).toEqual([{ type: 'ticket.closed', ticketId: ticket.id, reason: 'superseded' }])
    const [referral] = ofType(events, 'ticket.created')
    expect(referral?.team).toBe('local_ops')
    expect(referral?.scope).toEqual(ticket.scope)
    expect(referral?.brief).toEqual(ticket.brief)
    expect(referral?.caseIds).toEqual(ticket.caseIds)
    expect(referral?.derivedFrom.workRuleId).toBe('contractor_referral')
    expect(referral?.title).toMatch(/^Weitergegeben von Haustechnik Kowalczyk: DRINGEND/)
    // The repair work is not created a second time; the on-call colleague gets the job.
    const next = reconcilerApi.reconcile(log.world, deps)
    expect(ofType(next, 'ticket.created')).toEqual([])
    expect(ofType(next, 'ticket.dispatch_requested').map((d) => d.contractorId)).toEqual(['ee1603d1d91df0af67ac0065'])
  })

  it('S01: a cost estimate above the limit asks Property Management, and the owner’s consent is noted above the budget', () => {
    const { deps, log } = s01Dispatched()
    const ticket = repairTicket(log)
    const small = store(
      log,
      deps,
      log.add({ type: 'ticket.work_reported', ticketId: ticket.id, contractorId: KOWALCZYK, outcome: 'needs_part', details: { partNeeded: 'Zündelektrode', costEstimate: { amountMinor: 42_000, currency: 'EUR' } }, sourceMessageId: asId<MessageId>('msg_2'), confidence: 0.9 }),
    )
    const [question] = ofType(small, 'question.asked')
    expect(question?.kind).toBe('approval')
    expect(question?.subject).toEqual({ kind: 'contractor_cost', ticketId: ticket.id, contractorId: ARBIO.kowalczyk })
    expect(question?.amount).toEqual({ amountMinor: 42_000, currency: 'EUR' })
    expect(question?.team).toBe('local_ops')
    expect(question?.why).toContain('über der Freigabegrenze von 150,00 EUR')
    expect(question?.why).not.toContain('Eigentümer')
    const large = store(
      log,
      deps,
      log.add({ type: 'ticket.work_reported', ticketId: ticket.id, contractorId: KOWALCZYK, outcome: 'needs_part', details: { cause: 'Wärmetauscher defekt', costEstimate: { amountMinor: 438_000, currency: 'EUR' } }, sourceMessageId: asId<MessageId>('msg_3'), confidence: 0.9 }),
    )
    expect(ofType(large, 'question.asked')[0]?.why).toContain('Vorher muss der Eigentümer schriftlich zustimmen')
  })

  it('S01: an approved estimate is passed on to the craftsman', () => {
    const { deps, log } = s01Dispatched()
    const ticket = repairTicket(log)
    store(
      log,
      deps,
      log.add({ type: 'ticket.work_reported', ticketId: ticket.id, contractorId: KOWALCZYK, outcome: 'needs_part', details: { costEstimate: { amountMinor: 42_000, currency: 'EUR' } }, sourceMessageId: asId<MessageId>('msg_2'), confidence: 0.9 }),
    )
    const estimate = Object.values(log.world.questions).find((q) => q.status === 'open' && q.subject.kind === 'contractor_cost')
    if (estimate === undefined) throw new Error('no estimate question')
    const events = store(log, deps, log.add(answer(estimate, { decision: 'approve', answerText: 'ok', understoodAs: 'Approved' })))
    expect(ofType(events, 'ticket.updated')[0]?.reason).toBe('Kostenvoranschlag freigegeben: Approved')
    const [note] = ofType(events, 'outbound.requested')
    expect(note?.content).toEqual({ kind: 'text', text: expect.stringContaining('ist freigegeben') })
  })

  it('S01: the guest says it still does not work: tickets reported done are reopened', () => {
    const { deps, log } = s01Dispatched()
    const ticket = repairTicket(log)
    log.add({ type: 'ticket.work_reported', ticketId: ticket.id, contractorId: KOWALCZYK, outcome: 'done', details: { workDone: 'Elektrode gereinigt' }, sourceMessageId: asId<MessageId>('msg_4'), confidence: 0.9 })
    const caseId = ticket.caseIds[0]
    if (caseId === undefined) throw new Error('no case')
    const events = store(log, deps, log.add({ type: 'resolution.reported', caseId, worked: false, note: 'F.28 again' }))
    expect(ofType(events, 'ticket.reopened')).toEqual([{ type: 'ticket.reopened', ticketId: ticket.id, reason: expect.stringContaining('das Problem besteht noch') }])
    expect(events.every((e) => e.causedBy !== undefined)).toBe(true)
  })

  it('S01: no access without a new window clears the old one', () => {
    const { deps, log } = s01Dispatched()
    const ticket = repairTicket(log)
    log.add({ type: 'ticket.scheduled', ticketId: ticket.id, window: { from: asId('2026-11-28T15:00:00.000Z'), to: asId('2026-11-28T16:00:00.000Z') }, source: 'contractor' })
    const events = store(log, deps, log.add({ type: 'ticket.work_reported', ticketId: ticket.id, contractorId: KOWALCZYK, outcome: 'no_access', details: {}, sourceMessageId: asId<MessageId>('msg_5'), confidence: 0.9 }))
    expect(ofType(events, 'ticket.updated')).toEqual([{ type: 'ticket.updated', ticketId: ticket.id, changes: { window: null }, reason: expect.stringContaining('kam nicht hinein') }])
  })
})

describe('react: other answers', () => {
  it('S01 Loft 31: an approved external firm gets the job', () => {
    const deps = testDeps()
    const log = new Log(deps)
    const caseId = openCase(log, deps, { caseId: 'case_radiator', reservationId: ARBIO.annaLoft31, playbookId: 'heating' })
    assertFacts(log, caseId, { 'heating.scope': 'unit' }, 'system')
    confirmPlan(log, caseId, { 'heating.status': 'some_cold', 'heating.restored': false })
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const question = Object.values(log.world.questions).find((q) => q.subject.kind === 'external_contractor')
    if (question === undefined) throw new Error('no approval question')
    const events = store(log, deps, log.add(answer(question, { decision: 'approve', answerText: 'Ja', understoodAs: 'Approve Kowalczyk' })))
    expect(ofType(events, 'ticket.dispatch_requested').map((d) => d.contractorId)).toEqual([KOWALCZYK])
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  })

  it('S04: the note from the call to the building management goes onto the building ticket', () => {
    const deps = testDeps()
    const log = new Log(deps)
    const caseId = openCase(log, deps, { caseId: 'case_sarah', reservationId: ARBIO.sarahBalcony21, playbookId: 'heating' })
    assertFacts(log, caseId, { 'heating.scope': 'building' }, 'system')
    confirmPlan(log, caseId, { 'heating.status': 'all_cold', 'heating.restored': false })
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const question = Object.values(log.world.questions)[0]
    if (question === undefined) throw new Error('no call question')
    const events = store(log, deps, log.add(answer(question, { via: 'voice', answerText: 'Bandansage, Notdienst Heizungsfirma angerufen, kommt bis 16 Uhr', understoodAs: 'Weekend recording; the heating company says it will be fixed by 16:00' })))
    expect(ofType(events, 'ticket.updated').map((u) => u.reason)).toEqual(['Hausverwaltung angerufen: Weekend recording; the heating company says it will be fixed by 16:00'])
  })

  it('does nothing for events it does not handle', () => {
    const { deps, log } = s01WithQuestion()
    const other = log.add({ type: 'case.reopened', caseId: asId('case_s01'), reason: 'staff' })
    expect(reconcilerApi.react(log.world, other, deps)).toEqual([])
  })
})
