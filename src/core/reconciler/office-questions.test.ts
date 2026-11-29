import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { BuildingId, ContractorId, MessageId, NewEvent, PayloadOf, PolicyVerdict, QuestionAnswered, QuestionState, StaffId, TicketId, TicketState, UnitId } from '@core/contracts'
import { quoteTerms } from './contractor-quotes'
import { reconcilerApi } from './index'
import { noContractorQuestion } from './questions'
import { ARBIO, Log, assertFacts, confirmPlan, openCase, s01, testDeps, type TestDeps } from './test-support'
import { shortTitle } from './texts'

/**
 * The back office's questions after the audit of main (items G, G5 and the rest of inbound-3): the short title
 * keeps the words after "DRINGEND:", every exception question can be answered by a tap, the options are written
 * in German from fixed terms, nobody is addressed with "Sie", and the answer to "X has not accepted the job, who
 * should take it?" moves the job.
 */

function ofType<T extends NewEvent['payload']['type']>(events: readonly NewEvent[], type: T): PayloadOf<T>[] {
  return events.map((e) => e.payload).filter((p): p is PayloadOf<T> => p.type === type)
}

const STAFF = asId<StaffId>('staff_jonas')
const CLEANCREW = asId<ContractorId>(ARBIO.cleanCrewBerlin)
const ANA = asId<ContractorId>(ARBIO.anaPopescu)
const OLENA = asId<ContractorId>(ARBIO.olena)
const TICKET = asId<TicketId>('t_clean')

/** Stores an answer to the question and what the reconciler makes of it. */
function answer(log: Log, deps: TestDeps, question: QuestionState, fields: Partial<QuestionAnswered>): NewEvent[] {
  const envelope = log.add(
    { type: 'question.answered', questionId: question.id, staffId: STAFF, via: 'tap', answerText: '', understoodAs: '', store: { as: 'none', scope: { level: 'case' } }, ...fields },
    { kind: 'staff', staffId: STAFF },
  )
  const events = reconcilerApi.react(log.world, envelope, deps)
  log.addAll(events)
  return events
}

/** A tap in the staff client: the option's label as the answer, no decision on an exception question. */
function tap(log: Log, deps: TestDeps, question: QuestionState, option: string): NewEvent[] {
  return answer(log, deps, question, { answerText: option, understoodAs: option })
}

function openQuestion(log: Log, ticketId: TicketId): QuestionState {
  const question = Object.values(log.world.questions).find((q) => q.ticketId === ticketId && q.status === 'open')
  if (question === undefined) throw new Error('no open question')
  return question
}

/** A cleaning job in the Kanalblick Loft that CleanCrew Berlin got at 10:00 and has not answered for 45 minutes. */
function silentCleaning(): { deps: TestDeps; log: Log; question: QuestionState } {
  const deps = testDeps()
  const log = new Log(deps)
  log.add({
    type: 'ticket.created',
    ticketId: TICKET,
    caseIds: [],
    scope: { level: 'unit', unitId: asId<UnitId>(ARBIO.kanalblickLoft), buildingId: asId<BuildingId>(ARBIO.kanalblick) },
    team: 'cleaning',
    skill: 'cleaning',
    category: 'cleanliness',
    title: 'Nachreinigung Bad – Haare im Abfluss',
    guestLabel: 'We send the cleaning team',
    priority: 'high',
    dueBy: asId('2026-11-28T13:00:00.000Z'),
    needsAccess: true,
    brief: { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
    derivedFrom: { playbookId: 'cleanliness', playbookVersion: 1, workRuleId: 'test_clean' },
    dedupeKey: 'test|clean',
  })
  log.add({ type: 'ticket.dispatch_requested', ticketId: TICKET, contractorId: CLEANCREW, effectId: asId('effect_job') })
  log.add({ type: 'ticket.dispatched', ticketId: TICKET, contractorId: CLEANCREW, channelMessageId: 'wamid.clean' })
  log.advance(45)
  log.addAll(reconcilerApi.tick(log.world, deps))
  return { deps, log, question: openQuestion(log, TICKET) }
}

function ticketOf(log: Log): TicketState {
  const ticket = log.world.tickets[TICKET]
  if (ticket === undefined) throw new Error('no ticket')
  return ticket
}

describe('G: the short title keeps the words after a leading "DRINGEND:"', () => {
  it('names the job, not only its urgency', () => {
    expect(shortTitle('DRINGEND: keine Heizung mit kleinem Kind, kranker Person oder unter 17 °C: eigene Heizung der Wohnung heute prüfen und instand setzen')).toBe(
      'DRINGEND: keine Heizung mit kleinem Kind, kranker Person oder unter 17 °C',
    )
    expect(shortTitle('DRINGEND: keine Heizung mit kleinem Kind – eigene Heizung der Wohnung heute prüfen')).toBe('DRINGEND: keine Heizung mit kleinem Kind')
    expect(shortTitle('DRINGEND für den Gast: arbeitet von der Wohnung aus und das Internet ist ausgefallen: Router heute prüfen')).toBe(
      'DRINGEND für den Gast: arbeitet von der Wohnung aus und das Internet ist ausgefallen',
    )
    expect(shortTitle('URGENT: burning smell: electrician now')).toBe('URGENT: burning smell')
    // Titles without an urgency in front are cut as before.
    expect(shortTitle('Kein Warmwasser: Therme prüfen')).toBe('Kein Warmwasser')
    expect(shortTitle('Nachreinigung Bad – Haare im Abfluss')).toBe('Nachreinigung Bad')
    expect(shortTitle('DRINGEND')).toBe('DRINGEND')
  })

  it('S01: the call-out question says which job it is about', () => {
    const { deps, log } = s01()
    const events = reconcilerApi.reconcile(log.world, deps)
    const [question] = ofType(events, 'question.asked').filter((q) => q.subject.kind === 'contractor_cost')
    expect(question?.text).toContain('Für „DRINGEND: keine Heizung mit kleinem Kind, kranker Person oder unter 17 °C“ in Lindenhof Loft 31')
    expect(question?.text).not.toContain('„DRINGEND“')
  })
})

describe('G: every exception question can be answered by a tap, in German, without "Sie"', () => {
  function expectTappable(question: PayloadOf<'question.asked'> | QuestionState | undefined): void {
    expect(question).toBeDefined()
    const taps = [...(question?.options ?? []), ...(question?.proposal === undefined ? [] : [question.proposal.answer])]
    expect(taps.length).toBeGreaterThan(0)
    for (const text of [question?.text ?? '', question?.why ?? '', ...taps]) {
      expect(text).not.toMatch(/\bSie\b|\bIhnen\b|\bIhre?[mnrs]?\b/)
      expect(text).not.toMatch(/\s[-–—]\s|[–—]/)
    }
  }

  it('S04: the call to the building management has three outcomes to tap', () => {
    const deps = testDeps()
    const log = new Log(deps)
    const sarah = openCase(log, deps, { caseId: 'case_sarah', reservationId: ARBIO.sarahBalcony21, playbookId: 'heating' })
    assertFacts(log, sarah, { 'heating.scope': 'building' }, 'system')
    confirmPlan(log, sarah, { 'heating.status': 'all_cold', 'heating.restored': false })
    const [call] = ofType(reconcilerApi.reconcile(log.world, deps), 'question.asked').filter((q) => q.subject.kind === 'free')
    expectTappable(call)
    expect(call?.text).toMatch(/^Bitte ruf den Notdienst der Hausverwaltung .* an und notiere die Antwort hier\.$/)
    expect(call?.options).toEqual(['Erreicht, Reparatur ist beauftragt', 'Erreicht, noch kein Termin', 'Niemand erreicht'])
  })

  it('S02 at night: the call to the colleague on call has three outcomes to tap', () => {
    const deps = testDeps('2026-11-28T22:46:00.000Z')
    const log = new Log(deps)
    const caseId = openCase(log, deps, { caseId: 'case_s02', reservationId: ARBIO.danielStudio11, playbookId: 'access' })
    assertFacts(log, caseId, { 'access.device_offline': true, 'access.layer': 'apartment_door' }, 'system')
    const [alert] = ofType(reconcilerApi.reconcile(log.world, deps), 'question.asked').filter((q) => q.subject.kind === 'free')
    expectTappable(alert)
    expect(alert?.text).toContain('Bitte ruf sofort Sophie Wendt')
    expect(alert?.options).toEqual(['Erreicht, übernimmt', 'Erreicht, kann nicht übernehmen', 'Niemand erreicht'])
  })

  it('"nobody can take it": with a slot there is a proposal; without one, what a person can do, and "I take it on" shows on the ticket', () => {
    const deps = testDeps()
    const log = new Log(deps)
    // S01 Loft 31 on Saturday: some rooms without power; the electrician works on weekdays only.
    const caseId = openCase(log, deps, { caseId: 'case_power', reservationId: ARBIO.annaLoft31, playbookId: 'electricity' })
    confirmPlan(log, caseId, { 'electricity.extent': 'some_rooms', 'electricity.restored': false, 'building.others_affected': false })
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const withSlot = Object.values(log.world.questions).find((q) => q.subject.kind === 'no_contractor' && q.status === 'open')
    expectTappable(withSlot)
    if (withSlot?.ticketId === undefined) throw new Error('no question about a ticket')
    const ticket = log.world.tickets[withSlot.ticketId]
    if (ticket === undefined) throw new Error('no ticket')
    log.add({ type: 'question.withdrawn', questionId: withSlot.id, reason: 'no_longer_needed' })
    // The same question when nobody has a slot to propose.
    const noSlot = noContractorQuestion(log.world, ticket, undefined, 'Alle, die es machen könnten, haben abgelehnt.', deps)
    log.addAll([noSlot])
    const question = openQuestion(log, ticket.id)
    expectTappable(question)
    expect(question.proposal).toBeUndefined()
    expect(question.options).toEqual(['Ich übernehme das selbst', 'Ich beauftrage eine externe Firma'])
    const events = tap(log, deps, question, 'Ich übernehme das selbst')
    expect(ofType(events, 'ticket.updated')).toEqual([
      { type: 'ticket.updated', ticketId: ticket.id, changes: { deskProgress: 'working' }, reason: 'Das Backoffice übernimmt das selbst: Ich übernehme das selbst' },
    ])
    expect(log.world.tickets[ticket.id]?.deskProgress).toBe('working')
  })

  it('a job passed back without a team: the teams are the options, and the tapped team gets the job', () => {
    const { deps, log } = s01()
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const ticket = Object.values(log.world.tickets).find((t) => t.derivedFrom.workRuleId === 'repair_boiler_urgent')
    if (ticket === undefined) throw new Error('no repair ticket')
    const kowalczyk = asId<ContractorId>(ARBIO.kowalczyk)
    log.add({ type: 'ticket.dispatch_requested', ticketId: ticket.id, contractorId: kowalczyk, effectId: asId('effect_job') })
    log.add({ type: 'ticket.dispatched', ticketId: ticket.id, contractorId: kowalczyk, channelMessageId: 'wamid.1' })
    for (const q of Object.values(log.world.questions).filter((open) => open.status === 'open')) log.add({ type: 'question.withdrawn', questionId: q.id, reason: 'no_longer_needed' })
    const report = log.add({ type: 'ticket.work_reported', ticketId: ticket.id, contractorId: kowalczyk, outcome: 'wrong_team', details: { note: 'nicht meins' }, sourceMessageId: asId<MessageId>('msg_1'), confidence: 0.8 })
    const asked = reconcilerApi.react(log.world, report, deps)
    log.addAll(asked)
    const [question] = ofType(asked, 'question.asked')
    expectTappable(question)
    expect(question?.text).toBe('Welches Team soll den Auftrag in Lindenhof Loft 31 übernehmen, den Haustechnik Kowalczyk zurückgegeben hat?')
    expect(question?.options).toEqual(['Reinigung', 'Property Management', 'Central Ops'])
    const events = tap(log, deps, openQuestion(log, ticket.id), 'Property Management')
    expect(ofType(events, 'ticket.closed')).toEqual([{ type: 'ticket.closed', ticketId: ticket.id, reason: 'superseded' }])
    const [referral] = ofType(events, 'ticket.created')
    expect(referral?.team).toBe('local_ops')
    expect(referral?.brief).toEqual(ticket.brief)
    expect(referral?.title).toMatch(/^Weitergegeben von Haustechnik Kowalczyk: /)
  })

  it('offers of a firm are labelled with fixed German terms, whatever words the reader of its message used', () => {
    const fee = { amountMinor: 18000, currency: 'EUR' as const }
    expect(quoteTerms({ cost: fee, note: 'surcharge, call-out fee, plus hours' }, 'de')).toBe('180,00 EUR · Notdienstzuschlag, Anfahrtspauschale, zzgl. Arbeitszeit')
    expect(quoteTerms({ note: 'normal rate' }, 'de')).toBe('Normaltarif')
    expect(quoteTerms({ note: 'Wochenendzuschlag, Anfahrt, zzgl. Arbeitszeit' }, 'de')).toBe('Notdienstzuschlag, Anfahrtspauschale, zzgl. Arbeitszeit')
    expect(quoteTerms({ note: 'no surcharge' }, 'de')).toBe('Normaltarif')
    expect(quoteTerms({ note: 'call me back, John 0171 5550101' }, 'de')).toBe('ohne bezifferten Preis')
    expect(quoteTerms({ cost: fee, note: 'call-out fee' }, 'en')).toBe('180.00 EUR · call-out fee')
  })
})

describe('G5: "X has not accepted the job, who should take it?" moves the job', () => {
  it('offers the next qualified people as options and proposes the first of them, pinned', () => {
    const { question } = silentCleaning()
    expect(question.text).toBe('CleanCrew Berlin hat den Auftrag in Kanalblick Loft nicht angenommen. Wer soll ihn übernehmen?')
    expect(question.options).toEqual(['An Ana Popescu geben', 'An Olena Shevchenko geben', 'Bei CleanCrew Berlin lassen, ich rufe an'])
    expect(question.proposal?.answer).toBe('An Ana Popescu geben')
    expect(question.subject).toEqual({ kind: 'no_contractor', ticketId: TICKET, contractorId: ANA })
  })

  it('a tapped person gets the job: the old dispatch is withdrawn, CleanCrew is told, and the job is not offered to CleanCrew again', () => {
    const { deps, log, question } = silentCleaning()
    const events = tap(log, deps, question, 'An Olena Shevchenko geben')
    expect(ofType(events, 'ticket.declined')).toEqual([{ type: 'ticket.declined', ticketId: TICKET, contractorId: CLEANCREW, reason: 'Vom Backoffice zurückgezogen: keine Reaktion auf den Auftrag.' }])
    expect(ofType(events, 'ticket.dispatch_requested')).toEqual([{ type: 'ticket.dispatch_requested', ticketId: TICKET, contractorId: OLENA, effectId: expect.any(String) }])
    const sent = ofType(events, 'outbound.requested')
    const card = sent.find((o) => o.content.kind === 'job_card')
    expect(card?.to).toEqual({ kind: 'contractor', contractorId: OLENA })
    expect(card?.content.kind === 'job_card' && card.content.text).toContain('Nachreinigung Bad')
    const told = sent.find((o) => o.content.kind === 'text')
    expect(told?.to).toEqual({ kind: 'contractor', contractorId: CLEANCREW })
    expect(told?.content.kind === 'text' && told.content.text).toBe('Der Auftrag „Nachreinigung Bad“ in Kanalblick Loft wurde anders vergeben. Du musst nichts mehr tun. Vielen Dank!')
    expect(ofType(events, 'ticket.updated').map((u) => u.reason)).toEqual(['Das Backoffice hat den Auftrag an Olena Shevchenko gegeben, weil CleanCrew Berlin nicht reagiert hat: An Olena Shevchenko geben'])
    const ticket = ticketOf(log)
    expect([ticket.status, ticket.contractorId, ticket.declinedBy]).toEqual(['dispatching', OLENA, [CLEANCREW]])
    // Nothing is left to do, and the same world replayed from the log is the same.
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
    expect(reconcilerApi.tick(log.world, deps)).toEqual([])
    expect(log.replayed().tickets[TICKET]?.contractorId).toBe(OLENA)
  })

  it('a typed answer that names one of them sends that person', () => {
    const { deps, log, question } = silentCleaning()
    const events = answer(log, deps, question, { via: 'text', answerText: 'Olena soll das machen', understoodAs: 'Olena übernimmt den Auftrag' })
    expect(ofType(events, 'ticket.dispatch_requested').map((d) => d.contractorId)).toEqual([OLENA])
  })

  it('a plain yes sends exactly the proposed person', () => {
    const { deps, log, question } = silentCleaning()
    const events = answer(log, deps, question, { via: 'text', answerText: 'Ja', understoodAs: 'Einverstanden', decision: 'approve' })
    expect(ofType(events, 'ticket.declined').map((d) => d.contractorId)).toEqual([CLEANCREW])
    expect(ofType(events, 'ticket.dispatch_requested').map((d) => d.contractorId)).toEqual([ANA])
  })

  it('"leave it with CleanCrew" changes nobody, and the back office is not asked again', () => {
    const { deps, log, question } = silentCleaning()
    const events = tap(log, deps, question, 'Bei CleanCrew Berlin lassen, ich rufe an')
    expect(events.map((e) => e.payload.type)).toEqual(['ticket.updated'])
    expect(ofType(events, 'ticket.updated')[0]?.reason).toBe('Das Backoffice lässt den Auftrag bei CleanCrew Berlin und ruft an: Bei CleanCrew Berlin lassen, ich rufe an')
    expect(ticketOf(log).contractorId).toBe(CLEANCREW)
    log.advance(60)
    expect(ofType(reconcilerApi.tick(log.world, deps), 'question.asked')).toEqual([])
  })

  it('an answer that names nobody we can send leaves the job where it is and says so on the ticket', () => {
    const { deps, log, question } = silentCleaning()
    const events = answer(log, deps, question, { via: 'text', answerText: 'Frag mal die Nachbarn', understoodAs: 'Die Nachbarn fragen' })
    expect(events.map((e) => e.payload.type)).toEqual(['ticket.updated'])
    expect(ofType(events, 'ticket.updated')[0]?.reason).toBe('Die Antwort nennt niemanden, der den Auftrag jetzt übernehmen kann; er bleibt bei CleanCrew Berlin: Die Nachbarn fragen')
    expect(ticketOf(log).contractorId).toBe(CLEANCREW)
  })

  it('CleanCrew accepts after all: the question is withdrawn, and a late answer moves nothing', () => {
    const { deps, log, question } = silentCleaning()
    log.add({ type: 'ticket.accepted', ticketId: TICKET, contractorId: CLEANCREW })
    const settled = reconcilerApi.reconcile(log.world, deps)
    expect(ofType(settled, 'question.withdrawn')).toEqual([{ type: 'question.withdrawn', questionId: question.id, reason: 'no_longer_needed' }])
    log.addAll(settled)
    expect(tap(log, deps, question, 'An Olena Shevchenko geben')).toEqual([])
    expect([ticketOf(log).status, ticketOf(log).contractorId]).toEqual(['accepted', CLEANCREW])
  })

  it('the next person does not answer either: the back office is asked again, without the one already withdrawn', () => {
    const { deps, log, question } = silentCleaning()
    tap(log, deps, question, 'An Ana Popescu geben')
    log.add({ type: 'ticket.dispatched', ticketId: TICKET, contractorId: ANA, channelMessageId: 'wamid.ana' })
    log.advance(45)
    const [again] = ofType(reconcilerApi.tick(log.world, deps), 'question.asked')
    expect(again?.text).toBe('Ana Popescu hat den Auftrag in Kanalblick Loft nicht angenommen. Wer soll ihn übernehmen?')
    expect(again?.options).toEqual(['An Olena Shevchenko geben', 'Bei Ana Popescu lassen, ich rufe an'])
  })
})

describe('inbound-3: a cost in a completion report always reaches a person', () => {
  const amount = { amountMinor: 24000, currency: 'EUR' as const }

  function reported(log: Log, deps: TestDeps, ticketId: TicketId, contractorId: ContractorId): NewEvent[] {
    const report = log.add({
      type: 'ticket.work_reported',
      ticketId,
      contractorId,
      outcome: 'done',
      details: { workDone: 'Abfluss gereinigt, Siphon getauscht', costEstimate: amount },
      sourceMessageId: asId<MessageId>(`msg_${log.events.length}`),
      confidence: 0.9,
    })
    const events = reconcilerApi.react(log.world, report, deps)
    log.addAll(events)
    return events
  }

  it('a job without a guest case: no rule can be checked, so the approval team is asked', () => {
    const { deps, log } = silentCleaning()
    log.add({ type: 'ticket.accepted', ticketId: TICKET, contractorId: CLEANCREW })
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const events = reported(log, deps, TICKET, CLEANCREW)
    const [question] = ofType(events, 'question.asked')
    expect(question?.kind).toBe('approval')
    expect(question?.team).toBe('local_ops')
    expect(question?.amount).toEqual(amount)
    expect(question?.subject).toEqual({ kind: 'contractor_cost', ticketId: TICKET, contractorId: CLEANCREW })
    expect(question?.text).toBe('CleanCrew Berlin schätzt 240,00 EUR für: Nachreinigung Bad in Kanalblick Loft. Freigeben?')
    expect(question?.why).toContain('Eine Person entscheidet.')
    expect(question?.options).toEqual(['Freigeben', 'Ablehnen'])
    // The same amount reported once more asks nothing new.
    expect(ofType(reported(log, deps, TICKET, CLEANCREW), 'question.asked')).toEqual([])
  })

  it('a cost the rules refuse: the back office hears about it, and no tap approves it', () => {
    const { deps, log } = s01()
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const ticket = Object.values(log.world.tickets).find((t) => t.derivedFrom.workRuleId === 'repair_boiler_urgent')
    if (ticket === undefined) throw new Error('no repair ticket')
    const kowalczyk = asId<ContractorId>(ARBIO.kowalczyk)
    log.add({ type: 'ticket.accepted', ticketId: ticket.id, contractorId: kowalczyk })
    const refuse: PolicyVerdict = { outcome: 'deny', ruleIds: ['test.refuse'], reasons: ['refused in this test'] }
    const refusing: TestDeps = { ...deps, policy: { ...deps.policy, evaluate: (input) => (input.subject.kind === 'contractor_cost' ? refuse : deps.policy.evaluate(input)) } }
    const events = reported(log, refusing, ticket.id, kowalczyk)
    const [question] = ofType(events, 'question.asked')
    expect(question?.kind).toBe('exception')
    expect(question?.team).toBe('local_ops')
    expect(question?.options).toEqual(['Ablehnen', 'Ich kläre das mit dem Betrieb'])
    expect(question?.text).toContain('Die Regeln erlauben das nicht.')
    const stored = Object.values(log.world.questions).find((q) => q.id === question?.questionId)
    if (stored === undefined) throw new Error('question not stored')
    // Even a "yes" approves nothing: the craftsman is not told to go ahead.
    const yes = answer(log, refusing, stored, { via: 'text', answerText: 'ja', understoodAs: 'ja', decision: 'approve' })
    expect(ofType(yes, 'outbound.requested')).toEqual([])
    expect(yes.map((e) => e.payload.type)).toEqual(['ticket.updated'])
  })
})
