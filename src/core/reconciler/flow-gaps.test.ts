import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, Contractor, ContractorId, IsoTime, MessageId, NewEvent, PayloadOf, QuestionId, QuestionState, StaffId, TicketId, TicketState, TimeWindow } from '@core/contracts'
import { cleanerFor } from './brief'
import { reconcilerApi } from './index'
import { ARBIO, Log, assertFacts, confirmPlan, openCase, s01, testDeps, type TestDeps } from './test-support'

/**
 * Gaps found in the end-to-end run on the real server (S01, S02, S04 replayed):
 * G3 local operations tickets reached nobody, G4 building updates went to guests who had not arrived and through
 * the night, G5 "book the earliest slot", G7 an access code in a guest's free text reached the craftsman.
 */

function ofType<T extends NewEvent['payload']['type']>(events: readonly NewEvent[], type: T): PayloadOf<T>[] {
  return events.map((e) => e.payload).filter((p): p is PayloadOf<T> => p.type === type)
}

/** Run reconcile, store its events, and check that a second run has nothing left to do. */
function settle(log: Log, deps: TestDeps): NewEvent[] {
  const events = reconcilerApi.reconcile(log.world, deps)
  log.addAll(events)
  expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  return events
}

function ticketByRule(log: Log, ruleId: string): TicketState {
  const ticket = Object.values(log.world.tickets).find((t) => t.derivedFrom.workRuleId === ruleId && t.status !== 'closed')
  if (ticket === undefined) throw new Error(`no open ticket for ${ruleId}`)
  return ticket
}

function jobCards(events: readonly NewEvent[]): { to: ContractorId; text: string }[] {
  return ofType(events, 'outbound.requested').flatMap((o) => (o.content.kind === 'job_card' && o.to.kind === 'contractor' ? [{ to: o.to.contractorId, text: o.content.text }] : []))
}

// ---------------------------------------------------------------------------------------------------
// G7
// ---------------------------------------------------------------------------------------------------

describe('G7: what looks like an access code never goes onto a ticket, a job card or a question', () => {
  it('S05 Kanalblick Loft: a typed late check-out answer with the door code: the cleaning partner reads the time, not the code', () => {
    const deps = testDeps()
    const log = new Log(deps)
    const caseId = openCase(log, deps, { caseId: 'case_late', reservationId: ARBIO.tobiasKanalblick, playbookId: 'late_checkout' })
    confirmPlan(log, caseId, { 'late_checkout.requested_time': '13:00, and the door code 4821 jams' })
    const events = settle(log, deps)
    const created = ofType(events, 'ticket.created').find((t) => t.derivedFrom.workRuleId === 'ask_cleaning_partner')
    expect(created?.brief.problem).toEqual(['Check-out um 13:00, and the door code [Ziffern entfernt] jams Uhr statt zur regulären Zeit'])
    const cards = jobCards(events)
    expect(cards.map((c) => c.to)).toEqual([ARBIO.cleanCrewBerlin])
    expect(cards[0]?.text).toContain('13:00')
    expect(JSON.stringify(events)).not.toContain('4821')
  })

  it('S01: what the guest said while trying the reset contains the key box code: the code is removed, the readings stay', () => {
    const { deps, log, caseId } = s01({ confirm: false })
    log.add({ type: 'self_help.attempted', caseId, stepId: 'reset_boiler_once', attempt: 2, via: 'chat' })
    log.add({
      type: 'self_help.result',
      caseId,
      stepId: 'reset_boiler_once',
      worked: false,
      observation: 'F.28, 0.8 bar, 15 °C. Tried 2580 too',
      via: 'guest_report',
    })
    confirmPlan(log, caseId, { 'heating.status': 'all_cold', 'heating.restored': false, 'heating.error_code': 'F.28', 'heating.reset_tried_today': true, 'access.mode': 'guest_present' })
    const events = settle(log, deps)
    const repair = ofType(events, 'ticket.created').find((t) => t.team === 'maintenance')
    const step = repair?.brief.tried[0]?.step ?? ''
    expect(step).toMatch(/Reset-Taste.* \(F\.28, 0\.8 bar, 15 °C\. Tried \[Ziffern entfernt\] too\)$/)
    expect(JSON.stringify(events)).not.toContain('2580')
  })

  it('readings stay: a time, a date, money, temperature, pressure, a model, an error code and the postal code the directory supplies', () => {
    const deps = testDeps()
    const log = new Log(deps)
    const berlin = openCase(log, deps, { caseId: 'case_berlin', reservationId: ARBIO.annaLoft31, playbookId: 'heating' })
    const vienna = openCase(log, deps, { caseId: 'case_vienna', reservationId: ARBIO.arjunClassic3, playbookId: 'heating' })
    const cleanBerlin = cleanerFor([log.world.cases[berlin]].filter((c) => c !== undefined), deps)
    const cleanVienna = cleanerFor([log.world.cases[vienna]].filter((c) => c !== undefined), deps)
    const kept = [
      'Check-out um 13:00 Uhr, spätestens 1330 Uhr',
      'Seit 28.11.2026 kalt, Techniker war am 2026-11-27 da',
      'Der Heizlüfter wurde 11/2026 gekauft, die Therme ist Baujahr 2009',
      'Die Rechnung war 1500 EUR, Anzahlung € 1250, Rest 1250,50 €',
      'Anzeige: F.28, Druck 0.8 bar, 15 °C, Luftdruck 1013 hPa, 1013,25 hPa, 1500 mbar',
      'Die Waschmaschine schleudert mit 1400 U/min, der Heizlüfter hat 2000 W',
      'Router FRITZ!Box 5590 blinkt, Modell 7590, Fehler 5024, Fehlercode 2034, Gerät LST-7304, WAN28K40',
      'Lindenhofer Straße 38, 10437 Berlin',
    ]
    for (const line of kept) expect(cleanBerlin(line)).toBe(line)
    expect(cleanVienna('Hofgartengasse 12, 1050 Wien')).toBe('Hofgartengasse 12, 1050 Wien')
    // The same four digits in another city are no postal code the directory knows.
    expect(cleanBerlin('Hofgartengasse 12, 1050 Wien')).toBe('Hofgartengasse 12, [Ziffern entfernt] Wien')
  })

  it('a number on its own or after a code word is removed, also where it equals a reading or the postal code', () => {
    const deps = testDeps()
    const log = new Log(deps)
    const caseId = openCase(log, deps, { caseId: 'case_berlin', reservationId: ARBIO.annaLoft31, playbookId: 'heating' })
    const cases = [log.world.cases[caseId]].filter((c) => c !== undefined)
    const de = cleanerFor(cases, deps)
    const en = cleanerFor(cases, deps, 'en')
    expect(de('Der Türcode 4821 klemmt')).toBe('Der Türcode [Ziffern entfernt] klemmt')
    expect(de('1937 geht nicht, 2580 auch nicht')).toBe('[Ziffern entfernt] geht nicht, [Ziffern entfernt] auch nicht')
    expect(de('PIN: 0815, Schlüsselbox 258013')).toBe('PIN: [Ziffern entfernt], Schlüsselbox [Ziffern entfernt]')
    expect(de('Mein Code ist 10437')).toBe('Mein Code ist [Ziffern entfernt]')
    expect(de('THE CODE IS 4821 AND IT DOES NOT WORK')).toBe('THE CODE IS [Ziffern entfernt] AND IT DOES NOT WORK')
    expect(en('the code 1330 h does not open the door, I tried 4821')).toBe('the code [digits removed] h does not open the door, I tried [digits removed]')
    // Contact data as before; a cleaned text stays as it is.
    expect(de('Ruf mich an: +48 601 234 567 oder anna.z@example.com')).toBe('Ruf mich an: […] oder […]')
    expect(de(de('Der Türcode 4821 klemmt seit 28.11.2026'))).toBe('Der Türcode [Ziffern entfernt] klemmt seit 28.11.2026')
  })

  it('S01: a code in the craftsman’s estimate note or in the back office’s answer does not reach the question or the ticket’s timeline', () => {
    const { deps, log } = s01({ at: '2026-11-30T08:00:00.000Z' })
    settle(log, deps)
    const repair = ticketByRule(log, 'repair_boiler_urgent')
    const kowalczyk = asId<ContractorId>(ARBIO.kowalczyk)
    const report: PayloadOf<'ticket.work_reported'> = {
      type: 'ticket.work_reported',
      ticketId: repair.id,
      contractorId: kowalczyk,
      outcome: 'needs_part',
      details: { cause: 'Zündelektrode defekt, Tür ging mit 4821 auf', partNeeded: 'Elektrode für ecoTEC, 320 EUR', costEstimate: { amountMinor: 32000, currency: 'EUR' } },
      sourceMessageId: asId<MessageId>('msg_estimate'),
      confidence: 0.9,
    }
    const reported = log.add(report, { kind: 'contractor', contractorId: kowalczyk })
    const asked = reconcilerApi.react(log.world, reported, deps)
    const [question] = ofType(asked, 'question.asked')
    expect(question?.why).toContain('Bericht: Zündelektrode defekt, Tür ging mit [Ziffern entfernt] auf; Elektrode für ecoTEC, 320 EUR')
    log.addAll(asked)
    const answered = log.add(
      {
        type: 'question.answered',
        questionId: question?.questionId ?? asId<QuestionId>('missing'),
        staffId: asId<StaffId>('staff_jonas'),
        via: 'text',
        answerText: 'Nein, zu teuer. Gast hat den Code 4821 bekommen.',
        understoodAs: '',
        decision: 'reject',
        store: { as: 'none', scope: { level: 'case' } },
      },
      { kind: 'staff', staffId: asId<StaffId>('staff_jonas') },
    )
    const after = reconcilerApi.react(log.world, answered, deps)
    expect(ofType(after, 'ticket.updated')[0]?.reason).toBe('Kostenvoranschlag nicht freigegeben: Nein, zu teuer. Gast hat den Code [Ziffern entfernt] bekommen.')
  })

  it('S01: a brief stored before the rule existed is cleaned again when its job card is written', () => {
    const { deps, log, caseId } = s01({ at: '2026-11-30T08:00:00.000Z' })
    // The ticket as an earlier version stored it, with the guest's code in a problem line and in a tried step.
    const stored: CaseId[] = [caseId]
    log.add({
      type: 'ticket.created',
      ticketId: asId('t_old'),
      caseIds: stored,
      scope: { level: 'reservation', reservationId: ARBIO.annaLoft31, unitId: asId(ARBIO.loft31), buildingId: asId(ARBIO.backBuilding) },
      team: 'cleaning',
      skill: 'cleaning',
      category: 'cleanliness',
      title: 'Nachreinigung',
      guestLabel: 'We send the cleaning team',
      priority: 'normal',
      needsAccess: false,
      brief: {
        problem: ['Bad nicht sauber, Türcode 4821 geht nicht'],
        tried: [{ step: 'Tür neu geöffnet (mit 4821)', outcome: 'did_not_work' }],
        equipment: [],
        missingEquipment: [],
        evidence: [],
        access: { mode: 'unknown' },
        likelyParts: [],
      },
      derivedFrom: { playbookId: 'cleanliness', playbookVersion: 1, workRuleId: 'contractor_referral' },
      dedupeKey: 'test|old',
    })
    const cards = jobCards(reconcilerApi.reconcile(log.world, deps)).filter((c) => c.to === ARBIO.cleanCrewBerlin)
    expect(cards).toHaveLength(1)
    expect(cards[0]?.text).toContain('- Bad nicht sauber, Türcode [Ziffern entfernt] geht nicht')
    expect(cards[0]?.text).toContain('- Hat nicht geholfen: Tür neu geöffnet (mit [Ziffern entfernt])')
    expect(cards[0]?.text).not.toContain('4821')
  })
})

// ---------------------------------------------------------------------------------------------------
// G4
// ---------------------------------------------------------------------------------------------------

const BERLIN = 'Europe/Berlin'

function berlinClock(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: BERLIN, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso))
}

interface Sent {
  at: string
  caseId: CaseId
  text: string
  ticketId: TicketId | undefined
}

/** Ticks every `step` minutes for `minutes`, storing what tick sends; returns the guest messages with their local time. */
function runTicks(log: Log, deps: TestDeps, minutes: number, step = 10): Sent[] {
  const sent: Sent[] = []
  for (let passed = 0; passed < minutes; passed += step) {
    log.advance(step)
    const events = reconcilerApi.tick(log.world, deps)
    log.addAll(events)
    expect(reconcilerApi.tick(log.world, deps)).toEqual([])
    for (const m of ofType(events, 'agent.message_sent')) sent.push({ at: berlinClock(log.now()), caseId: m.caseId, text: m.text, ticketId: m.relatesTo?.ticketId })
  }
  return sent
}

/** S04 at 10:00: the central heating of the front building is out. Sarah is in Balcony 21; Daniel arrives in Studio 11 tonight (check-in from 15:00). */
function s04(options: { sarahLanguage?: string } = {}): { deps: TestDeps; log: Log; sarah: CaseId; daniel: CaseId; ticket: TicketState } {
  const deps = testDeps()
  const log = new Log(deps)
  const sarah = openCase(log, deps, { caseId: 'case_sarah', reservationId: ARBIO.sarahBalcony21, playbookId: 'heating', language: options.sarahLanguage ?? 'en' })
  assertFacts(log, sarah, { 'heating.scope': 'building' }, 'system')
  confirmPlan(log, sarah, { 'heating.status': 'all_cold', 'heating.restored': false })
  const daniel = openCase(log, deps, { caseId: 'case_daniel', reservationId: ARBIO.danielStudio11, playbookId: 'heating' })
  assertFacts(log, daniel, { 'heating.scope': 'building' }, 'system')
  confirmPlan(log, daniel, { 'heating.status': 'all_cold', 'heating.restored': false })
  log.addAll(reconcilerApi.reconcile(log.world, deps))
  const ticket = ticketByRule(log, 'call_building_management_heating')
  expect([...ticket.caseIds].sort()).toEqual([daniel, sarah])
  return { deps, log, sarah, daniel, ticket }
}

function guestWrites(log: Log, caseId: CaseId, text: string): void {
  const reservationId = log.world.cases[caseId]?.reservationId
  if (reservationId === undefined) throw new Error('unknown case')
  log.add({ type: 'guest.message_received', caseId, messageId: asId<MessageId>(`guest_${log.events.length}`), text, via: 'chat', mediaIds: [] }, { kind: 'guest', reservationId })
}

describe('G4: status updates for a building emergency go to guests who are in the flat, when there is something to say', () => {
  it('S04: Daniel has not arrived: no update reaches him before his check-in time (15:00); from then on he is updated like Sarah', () => {
    const { deps, log, sarah, daniel } = s04()
    const beforeCheckIn = runTicks(log, deps, 290)
    expect(beforeCheckIn.filter((m) => m.caseId === daniel)).toEqual([])
    expect(beforeCheckIn.filter((m) => m.caseId === sarah).map((m) => m.at)).toEqual(['Sat 10:30', 'Sat 11:00', 'Sat 11:30', 'Sat 12:00', 'Sat 12:30', 'Sat 13:00', 'Sat 13:30', 'Sat 14:00', 'Sat 14:30'])
    const after = runTicks(log, deps, 70)
    expect(after.filter((m) => m.caseId === sarah).map((m) => m.at)).toEqual(['Sat 15:00', 'Sat 15:30', 'Sat 16:00'])
    expect(after.filter((m) => m.caseId === daniel).map((m) => m.at)).toEqual(['Sat 15:30', 'Sat 16:00'])
  })

  it('S02/S04: Daniel said he lands late (23:40): the check-in time alone does not put him in the flat, so no "we will write again by 19:00" reaches him on the way', () => {
    const { deps, log, daniel } = s04()
    assertFacts(log, daniel, { 'stay.arrival_time': '23:40', 'stay.late_arrival': true }, 'guest_confirmed')
    const untilArrival = runTicks(log, deps, 13 * 60 + 30)
    expect(berlinClock(log.now())).toBe('Sat 23:30')
    expect(untilArrival.filter((m) => m.caseId === daniel)).toEqual([])
    // From his arrival he is told like everyone in the house: at night only what was promised, so at 07:00.
    const after = runTicks(log, deps, 8 * 60)
    expect(after.filter((m) => m.caseId === daniel).map((m) => m.at)).toEqual(['Sun 07:00', 'Sun 07:30'])
  })

  it('S04: a guest who only said "after 22:00" counts as in the flat from 22:00', () => {
    const { deps, log, daniel } = s04()
    assertFacts(log, daniel, { 'stay.late_arrival': true }, 'guest_confirmed')
    const sent = runTicks(log, deps, 21 * 60 + 10).filter((m) => m.caseId === daniel)
    expect(sent.map((m) => m.at)).toEqual(['Sun 07:00'])
  })

  it('S04: every update names the time of the next one, and the next one comes at exactly that time, not before', () => {
    const { deps, log, sarah } = s04({ sarahLanguage: 'de' })
    const sent = runTicks(log, deps, 95, 1).filter((m) => m.caseId === sarah)
    expect(sent.map((m) => m.at)).toEqual(['Sat 10:30', 'Sat 11:00', 'Sat 11:30'])
    expect(sent[0]?.text).toBe(
      'Ein kurzer Zwischenstand: wir sind wegen der Heizung mit der Hausverwaltung in Kontakt. Eine bestätigte Uhrzeit für die Reparatur gibt es noch nicht, wir bleiben dran. Wir melden uns spätestens um 11:00 wieder bei dir.',
    )
    expect(sent[1]?.text).toContain('spätestens um 11:30')
    for (const m of sent) expect(m.text).not.toMatch(/\s[-–—]\s|[–—]/)
  })

  it('S04 through the night: the last update before 22:00 names 07:00 the next morning, nothing is sent in between, the 07:00 update comes, and nothing after Sarah’s check-out', () => {
    const { deps, log, sarah } = s04()
    const sent = runTicks(log, deps, 26 * 60).filter((m) => m.caseId === sarah)
    const night = sent.filter((m) => /^(Sat 2[23]|Sun 0[0-6])/.test(m.at))
    expect(night).toEqual([])
    const lastOfDay = sent.filter((m) => m.at.startsWith('Sat')).at(-1)
    expect(lastOfDay?.at).toBe('Sat 21:30')
    expect(lastOfDay?.text).toBe(
      'An update from us: we are in contact with the building management about the heating. There is no confirmed time for the repair yet, and we keep pushing. During the night we only write when something changes; otherwise you will hear from us again by 07:00 tomorrow morning at the latest.',
    )
    // Sarah checks out on Sunday at 11:00.
    expect(sent.filter((m) => m.at.startsWith('Sun')).map((m) => m.at)).toEqual(['Sun 07:00', 'Sun 07:30', 'Sun 08:00', 'Sun 08:30', 'Sun 09:00', 'Sun 09:30', 'Sun 10:00', 'Sun 10:30'])
    expect(sent.find((m) => m.at === 'Sun 07:00')?.text).toContain('by 07:30 at the latest')
  })

  it('S04 at night: a guest who wrote within the last hour still gets the update that was promised to her, and that one names the morning', () => {
    const { deps, log, sarah } = s04()
    runTicks(log, deps, 680)
    expect(berlinClock(log.now())).toBe('Sat 21:20')
    guestWrites(log, sarah, 'Still cold here. Any news?')
    const evening = runTicks(log, deps, 200).filter((m) => m.caseId === sarah)
    expect(evening.map((m) => m.at)).toEqual(['Sat 21:30', 'Sat 22:00'])
    expect(evening[0]?.text).toContain('by 22:00 at the latest')
    expect(evening[1]?.text).toContain('by 07:00 tomorrow morning at the latest')
    // A message in the middle of the night is answered by the agent; the status rhythm stays with its promise.
    guestWrites(log, sarah, 'I cannot sleep, it is too cold.')
    const rest = runTicks(log, deps, 400).filter((m) => m.caseId === sarah)
    expect(rest.map((m) => m.at)).toEqual(['Sun 07:00'])
  })

  it('S04 at night: when the ticket changes (a visit window is set at 02:00), the guest in the flat is told at once, once, and the morning update follows as promised', () => {
    const { deps, log, sarah, daniel, ticket } = s04()
    runTicks(log, deps, 16 * 60)
    expect(berlinClock(log.now())).toBe('Sun 02:00')
    log.add({ type: 'ticket.updated', ticketId: ticket.id, changes: { window: { from: asId('2026-11-29T07:00:00.000Z'), to: asId('2026-11-29T09:00:00.000Z') } }, reason: 'Hausverwaltung angerufen: Techniker kommt um 8.' })
    const events = reconcilerApi.tick(log.world, deps)
    log.addAll(events)
    const told = ofType(events, 'agent.message_sent')
    // Daniel's check-in time has passed, so he counts as in the flat as well.
    expect(told.map((m) => m.caseId).sort()).toEqual([daniel, sarah])
    expect(told.find((m) => m.caseId === sarah)?.text).toBe(
      'An update from us: we are in contact with the building management about the heating. A visit is planned for Sun 29 Nov, 08:00 to 10:00. During the night we only write when something changes; otherwise you will hear from us again by 07:00 this morning at the latest.',
    )
    expect(reconcilerApi.tick(log.world, deps)).toEqual([])
    const morning = runTicks(log, deps, 300).filter((m) => m.caseId === sarah)
    expect(morning[0]?.at).toBe('Sun 07:00')
    expect(morning[0]?.text).toContain('A visit is planned for Sun 29 Nov, 08:00 to 10:00.')
  })

  it('S04 by day: a visit window the agent has already announced is not announced a second time; one nobody announced is, at once', () => {
    const told = s04()
    told.log.advance(10)
    const window: TimeWindow = { from: asId<IsoTime>('2026-11-28T13:00:00.000Z'), to: asId<IsoTime>('2026-11-28T15:00:00.000Z') }
    told.log.add({ type: 'ticket.scheduled', ticketId: told.ticket.id, window, source: 'staff' })
    // What the decision module writes when a ticket is scheduled (its own wording, the window's clock times).
    told.log.add({ type: 'agent.message_sent', caseId: told.sarah, messageId: asId<MessageId>('m_decision'), kind: 'status', text: 'We are in contact with the building management. This is scheduled today between 14:00 and 16:00.', relatesTo: { ticketId: told.ticket.id } })
    expect(reconcilerApi.tick(told.log.world, told.deps)).toEqual([])
    const next = runTicks(told.log, told.deps, 60).filter((m) => m.caseId === told.sarah)
    expect(next.map((m) => m.at)).toEqual(['Sat 10:40', 'Sat 11:10'])
    expect(next[0]?.text).toContain('A visit is planned for Sat 28 Nov, 14:00 to 16:00.')

    const silent = s04()
    silent.log.advance(10)
    silent.log.add({ type: 'ticket.scheduled', ticketId: silent.ticket.id, window, source: 'staff' })
    const atOnce = runTicks(silent.log, silent.deps, 60, 5).filter((m) => m.caseId === silent.sarah)
    expect(atOnce.map((m) => m.at)).toEqual(['Sat 10:15', 'Sat 10:45'])
    expect(atOnce[0]?.text).toContain('A visit is planned for Sat 28 Nov, 14:00 to 16:00. We will write to you again by 10:45 at the latest.')
  })

  it('S04: when someone takes the job the guest hears it once; work reported done ends the status updates (the agent asks whether it works again)', () => {
    const { deps, log, sarah, ticket } = s04()
    log.advance(40)
    log.addAll(reconcilerApi.tick(log.world, deps))
    const sophie = asId<ContractorId>(ARBIO.sophie)
    log.advance(5)
    log.add({ type: 'ticket.dispatch_requested', ticketId: ticket.id, contractorId: sophie, effectId: asId('effect_x') })
    log.add({ type: 'ticket.dispatched', ticketId: ticket.id, contractorId: sophie, channelMessageId: 'wamid.x' })
    expect(reconcilerApi.tick(log.world, deps)).toEqual([])
    log.add({ type: 'ticket.accepted', ticketId: ticket.id, contractorId: sophie })
    log.advance(1)
    const accepted = reconcilerApi.tick(log.world, deps)
    log.addAll(accepted)
    expect(ofType(accepted, 'agent.message_sent').filter((m) => m.caseId === sarah).map((m) => m.text)).toEqual([
      'An update from us: we are in contact with the building management about the heating. Someone from our team has taken this on; a time is not fixed yet. We will write to you again by 11:16 at the latest.',
    ])
    expect(reconcilerApi.tick(log.world, deps)).toEqual([])
    log.add({ type: 'ticket.work_reported', ticketId: ticket.id, contractorId: sophie, outcome: 'done', details: { workDone: 'Heizung läuft wieder' }, sourceMessageId: asId<MessageId>('msg_done'), confidence: 0.9 })
    expect(runTicks(log, deps, 120)).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------------
// G3
// ---------------------------------------------------------------------------------------------------

const SOPHIE = asId<ContractorId>(ARBIO.sophie)
/** Nothing that identifies or reaches Daniel Okafor may be in a text for a colleague on call or a craftsman. */
const DANIEL_CONTACT = /Daniel|Okafor|@|\+\d|\d{6,}/

/** S02: the system noticed something about the way into Studio 11 before or while Daniel arrives (a proactive case). */
function s02(at: string, facts: Record<string, boolean | string>): { deps: TestDeps; log: Log; caseId: CaseId } {
  const deps = testDeps(at)
  const log = new Log(deps)
  const caseId = openCase(log, deps, { caseId: 'case_s02', reservationId: ARBIO.danielStudio11, playbookId: 'access' })
  assertFacts(log, caseId, facts, 'system')
  return { deps, log, caseId }
}

describe('G3: work for the local operations team reaches a person', () => {
  it('S02 Saturday 10:00: the lock battery of Studio 11 is low before Daniel arrives: the battery job goes to Sophie Wendt, who is on call, as a job card', () => {
    const { deps, log } = s02('2026-11-28T09:00:00.000Z', { 'access.lock_battery_low': true })
    const events = settle(log, deps)
    const [created] = ofType(events, 'ticket.created')
    expect(created?.derivedFrom.workRuleId).toBe('change_lock_battery')
    expect([created?.team, created?.skill, created?.priority]).toEqual(['local_ops', 'smart_lock', 'high'])
    expect(ofType(events, 'ticket.dispatch_requested')).toEqual([{ type: 'ticket.dispatch_requested', ticketId: created?.ticketId, contractorId: SOPHIE, effectId: expect.any(String) }])
    const cards = jobCards(events)
    expect(cards.map((c) => c.to)).toEqual([SOPHIE])
    const text = cards[0]?.text ?? ''
    expect(text).toContain('Neuer Auftrag von Arbio (hoch)')
    expect(text).toContain('Schlossbatterie schwach, bevor der nächste Gast hinein muss')
    expect(text).toContain('Wohnung: Lindenhof Studio 11, Lindenhofer Straße 38, 10437 Berlin')
    expect(text).toContain('Wenn möglich mitbringen: 4x AA-Batterien für das Schloss')
    expect(text).not.toMatch(DANIEL_CONTACT)
    // High, not urgent: the job card is enough, nobody is asked to phone.
    expect(ofType(events, 'question.asked')).toEqual([])
  })

  it('S02 Saturday 23:46: the keypad of Studio 11 is not reachable while Daniel stands at the door: Sophie gets the job at once and the night phone (Marek Nowak) is asked to call her, with a short brief and no guest contact data', () => {
    const { deps, log, caseId } = s02('2026-11-28T22:46:00.000Z', { 'access.device_offline': true, 'access.layer': 'apartment_door' })
    const events = settle(log, deps)
    const [created] = ofType(events, 'ticket.created')
    expect(created?.derivedFrom.workRuleId).toBe('device_offline_on_call')
    expect([created?.team, created?.skill, created?.priority]).toEqual(['local_ops', 'on_call', 'emergency'])
    expect(jobCards(events).map((c) => c.to)).toEqual([SOPHIE])
    expect(jobCards(events)[0]?.text).toContain('Neuer Auftrag von Arbio (dringend)')
    expect(jobCards(events)[0]?.text).not.toMatch(DANIEL_CONTACT)
    const questions = ofType(events, 'question.asked')
    expect(questions).toHaveLength(1)
    const alert = questions[0]
    expect(alert).toMatchObject({ kind: 'exception', subject: { kind: 'free' }, team: 'guest_comms', urgency: 'now', ticketId: created?.ticketId, caseIds: [caseId] })
    expect(alert?.text).toBe(
      'Nachtdienst Marek Nowak: Bitte ruf sofort Sophie Wendt (Rufbereitschaft Property Management) an und notiere die Antwort hier: „Ein Schloss oder Tastenfeld des Zugangs ist offline oder nicht erreichbar, während ein Gast da ist oder gleich ankommt“ in Lindenhof Studio 11.',
    )
    // What, where, the guest's situation; who has the job already.
    expect(alert?.why).toContain('Es ist außerhalb der Bürozeiten (07:00 bis 23:00)')
    expect(alert?.why).toContain('Der Auftrag ist als Nachricht an Sophie Wendt gegangen.')
    expect(alert?.why).toContain('Lage: Anreisetag des Gastes (Check-in ab 15:00), 1 Person.')
    expect(`${alert?.text} ${alert?.why}`).not.toMatch(DANIEL_CONTACT)
  })

  it('S02 Saturday 18:30: the battery is critical and Daniel arrives tonight: the job Sophie already has becomes urgent, and the shift is asked to phone her (no night phone before 23:00)', () => {
    const { deps, log, caseId } = s02('2026-11-28T09:00:00.000Z', { 'access.lock_battery_low': true })
    settle(log, deps)
    const battery = ticketByRule(log, 'change_lock_battery')
    log.advance(510)
    assertFacts(log, caseId, { 'stay.arrives_tonight': true }, 'system')
    const events = settle(log, deps)
    expect(ofType(events, 'ticket.created')).toEqual([])
    expect(ofType(events, 'ticket.updated').map((u) => [u.ticketId, u.changes.priority])).toEqual([[battery.id, 'emergency']])
    expect(jobCards(events)).toEqual([])
    const [alert] = ofType(events, 'question.asked')
    expect(alert?.team).toBe('guest_comms')
    expect(alert?.urgency).toBe('now')
    expect(alert?.text).toBe(
      'Bitte ruf sofort Sophie Wendt (Rufbereitschaft Property Management) an und notiere die Antwort hier: „Schlossbatterie schwach und der Gast kommt heute Abend“ in Lindenhof Studio 11.',
    )
    expect(alert?.why).not.toContain('außerhalb der Bürozeiten')
  })

  it('S02: what the night phone notes after the call goes onto the ticket', () => {
    const { deps, log } = s02('2026-11-28T22:46:00.000Z', { 'access.device_offline': true })
    settle(log, deps)
    const alert = Object.values(log.world.questions)[0]
    if (alert === undefined) throw new Error('no alert question')
    const staff = asId<StaffId>(ARBIO.marek)
    const answered = log.add(
      { type: 'question.answered', questionId: alert.id, staffId: staff, via: 'voice', answerText: 'Sophie fährt los, 20 Minuten', understoodAs: 'Sophie is on her way, 20 minutes', store: { as: 'none', scope: { level: 'case' } } },
      { kind: 'staff', staffId: staff },
    )
    const events = reconcilerApi.react(log.world, answered, deps)
    expect(ofType(events, 'ticket.updated').map((u) => u.reason)).toEqual(['Rufbereitschaft angerufen: Sophie is on her way, 20 minutes'])
    log.addAll(events)
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  })

  it('Hofgarten Classic 3 (Vienna) on Saturday: Field Ops Vienna is not reachable on weekends, so Property Management is asked who goes instead of the job waiting unseen', () => {
    const deps = testDeps()
    const log = new Log(deps)
    const caseId = openCase(log, deps, { caseId: 'case_vienna', reservationId: ARBIO.arjunClassic3, playbookId: 'access' })
    assertFacts(log, caseId, { 'access.lock_battery_low': true }, 'system')
    const events = settle(log, deps)
    expect(jobCards(events)).toEqual([])
    const [question] = ofType(events, 'question.asked')
    expect(question?.subject.kind).toBe('no_contractor')
    expect(question?.team).toBe('local_ops')
    expect(question?.urgency).toBe('now')
    expect(question?.why).toContain('Niemand arbeitet vor der Fälligkeit; frühestens Mo., 30. Nov., 08:00 bis 18:00')
  })

  it('S05 Kanalblick Loft: desk work of Property Management (chasing an open repair, medium priority, nobody has to go) is not sent to the colleague on call', () => {
    const deps = testDeps()
    const log = new Log(deps)
    const caseId = openCase(log, deps, { caseId: 'case_s05', reservationId: ARBIO.tobiasKanalblick, playbookId: 'appliance' })
    confirmPlan(log, caseId, { 'appliance.kind': 'washing_machine', 'appliance.restored': false })
    const events = settle(log, deps)
    expect(ticketByRule(log, 'chase_washing_machine_repair').team).toBe('local_ops')
    expect(jobCards(events).filter((c) => c.to === SOPHIE)).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------------
// G5
// ---------------------------------------------------------------------------------------------------

/** The directory with one more contractor on the roster from now on (the situation changed after a question was asked). */
function joinsRoster(deps: TestDeps, extra: Contractor): void {
  const original = deps.directory
  deps.directory = new Proxy(original, {
    get(target, prop, receiver) {
      if (prop === 'listContractors') {
        return (filter?: Parameters<typeof original.listContractors>[0]) => {
          const fits = (filter?.team === undefined || filter.team === extra.team) && (filter?.skill === undefined || extra.skills.includes(filter.skill))
          return fits ? [...original.listContractors(filter), extra] : original.listContractors(filter)
        }
      }
      if (prop === 'getContractor') return (id: ContractorId) => (id === extra.id ? extra : original.getContractor(id))
      const value: unknown = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
}

function openQuestionOf(log: Log, kind: QuestionState['subject']['kind']): QuestionState {
  const question = Object.values(log.world.questions).find((q) => q.subject.kind === kind && q.status === 'open')
  if (question === undefined) throw new Error(`no open ${kind} question`)
  return question
}

function approve(log: Log, deps: TestDeps, question: QuestionState): NewEvent[] {
  const staff = asId<StaffId>('staff_jonas')
  const answered = log.add(
    { type: 'question.answered', questionId: question.id, staffId: staff, via: 'tap', answerText: 'Ja', understoodAs: 'Book the earliest slot', decision: 'approve', store: { as: 'none', scope: { level: 'case' } } },
    { kind: 'staff', staffId: staff },
  )
  const events = reconcilerApi.react(log.world, answered, deps)
  log.addAll(events)
  return events
}

describe('G5: "book the earliest slot" books the slot the question proposed, or asks again', () => {
  const SUNDAY_ELECTRICIAN = asId<ContractorId>('ctr_strom_sonntag')

  /** S01 Loft 31 on Saturday: some rooms without power; ElektroBlitz works on weekdays only, so the earliest slot is Monday 08:00. */
  function partialPowerCut(): { deps: TestDeps; log: Log; question: QuestionState } {
    const deps = testDeps()
    const log = new Log(deps)
    const caseId = openCase(log, deps, { caseId: 'case_power', reservationId: ARBIO.annaLoft31, playbookId: 'electricity' })
    confirmPlan(log, caseId, { 'electricity.extent': 'some_rooms', 'electricity.restored': false, 'building.others_affected': false })
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const question = openQuestionOf(log, 'no_contractor')
    expect(question.proposal?.answer).toMatch(/ElektroBlitz.*Mo., 30. Nov., 08:00 bis 17:00 buchen/)
    return { deps, log, question }
  }

  it('S01 Loft 31: the back office agrees to Monday 08:00; by then an electrician with Sunday hours is on the roster: nobody is booked for Sunday on that answer, the back office is asked again with the new slot', () => {
    const { deps, log, question } = partialPowerCut()
    const blitz = deps.directory.getContractor(asId<ContractorId>(ARBIO.elektroBlitz))
    if (blitz === undefined) throw new Error('ElektroBlitz is not in the directory')
    joinsRoster(deps, { ...blitz, id: SUNDAY_ELECTRICIAN, name: 'Strom Sonntag', external: false, workingHours: { 0: [{ from: '09:00', to: '13:00' }] } })
    const events = approve(log, deps, question)
    expect(ofType(events, 'ticket.dispatch_requested')).toEqual([])
    expect(ofType(events, 'ticket.updated').map((u) => [u.changes, u.reason])).toEqual([
      [{}, 'Das Backoffice war mit dem vorgeschlagenen Termin einverstanden (Mo., 30. Nov., 08:00 bis 17:00). Der früheste Termin ist inzwischen So., 29. Nov., 09:00 bis 13:00: darauf wird niemand gebucht, das Backoffice wird neu gefragt.'],
    ])
    const [again] = ofType(events, 'question.asked')
    expect(again?.subject).toEqual({
      kind: 'no_contractor', ticketId: question.ticketId, contractorId: SUNDAY_ELECTRICIAN,
      window: { from: '2026-11-29T08:00:00.000Z', to: '2026-11-29T12:00:00.000Z' },
    })
    expect(again?.proposal?.answer).toBe('Strom Sonntag für So., 29. Nov., 09:00 bis 13:00 buchen.')
    // The open question holds the ticket; the answer to it books exactly the slot it proposed.
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
    const booked = approve(log, deps, openQuestionOf(log, 'no_contractor'))
    expect(ofType(booked, 'ticket.dispatch_requested').map((d) => d.contractorId)).toEqual([SUNDAY_ELECTRICIAN])
    expect(ofType(booked, 'ticket.updated')[0]?.changes.window).toEqual({ from: '2026-11-29T08:00:00.000Z', to: '2026-11-29T12:00:00.000Z' })
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  })

  it('S01 Loft 31: the proposed slot is still the earliest: the answer books it (ElektroBlitz, Monday 08:00)', () => {
    const { deps, log, question } = partialPowerCut()
    const events = approve(log, deps, question)
    expect(ofType(events, 'ticket.dispatch_requested').map((d) => d.contractorId)).toEqual([ARBIO.elektroBlitz])
    expect(ofType(events, 'question.asked')).toEqual([])
  })

  it('can still book the same shift after its start', () => {
    const { deps, log, question } = partialPowerCut()
    log.advance((Date.parse('2026-11-30T07:02:00Z') - deps.clock.now().getTime()) / 60_000)
    expect(ofType(approve(log, deps, question), 'ticket.dispatch_requested').map(d => d.contractorId)).toEqual([ARBIO.elektroBlitz])
  })

  it('asks for manual coverage when no one on the roster can accept the proposal any more', () => {
    const { deps, log, question } = partialPowerCut()
    deps.directory = { ...deps.directory, listContractors: () => [] }
    const events = approve(log, deps, question)
    expect(ofType(events, 'ticket.dispatch_requested')).toEqual([])
    expect(ofType(events, 'question.asked')).toMatchObject([{ subject: { kind: 'no_contractor' } }])
  })

  it('requests a fresh approval when the same window belongs to a different contractor', () => {
    const { deps, log, question } = partialPowerCut()
    const original = deps.directory.getContractor(asId<ContractorId>(ARBIO.elektroBlitz))!
    joinsRoster(deps, { ...original, id: SUNDAY_ELECTRICIAN, name: 'Alternative', external: false })
    const list = deps.directory.listContractors.bind(deps.directory)
    deps.directory = { ...deps.directory, listContractors: (...args) => list(...args).filter(c => c.id !== original.id) }
    const events = approve(log, deps, question)
    expect(ofType(events, 'ticket.dispatch_requested')).toEqual([])
    expect(ofType(events, 'question.asked')[0]?.subject).toMatchObject({ contractorId: SUNDAY_ELECTRICIAN })
  })
})
