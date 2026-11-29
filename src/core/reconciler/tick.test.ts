import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { BuildingId, ContractorId, NewEvent, PayloadOf, StaffId, TicketId, TicketPriority, UnitId } from '@core/contracts'
import { reconcilerApi } from './index'
import { ARBIO, Log, assertFacts, confirmPlan, openCase, s01, testDeps, type TestDeps } from './test-support'

function ofType<T extends NewEvent['payload']['type']>(events: readonly NewEvent[], type: T): PayloadOf<T>[] {
  return events.map((e) => e.payload).filter((p): p is PayloadOf<T> => p.type === type)
}

/** Runs tick, stores its events, and checks that a second tick at the same time has nothing to do. */
function tickOnce(log: Log, deps: TestDeps): NewEvent[] {
  const events = reconcilerApi.tick(log.world, deps)
  log.addAll(events)
  expect(reconcilerApi.tick(log.world, deps)).toEqual([])
  return events
}

const CLEANCREW = asId<ContractorId>(ARBIO.cleanCrewBerlin)
const TICKET = asId<TicketId>('t_clean')

/** A cleaning job in the Kanalblick Loft, sent to CleanCrew Berlin at 10:00 local time. */
function dispatchedCleaning(priority: TicketPriority): { deps: TestDeps; log: Log } {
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
    priority,
    dueBy: asId('2026-11-28T13:00:00.000Z'),
    needsAccess: true,
    brief: { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
    derivedFrom: { playbookId: 'cleanliness', playbookVersion: 1, workRuleId: 'test_clean' },
    dedupeKey: 'test|clean',
  })
  log.add({ type: 'ticket.dispatch_requested', ticketId: TICKET, contractorId: CLEANCREW, effectId: asId('effect_job') })
  log.add({ type: 'ticket.dispatched', ticketId: TICKET, contractorId: CLEANCREW, channelMessageId: 'wamid.clean' })
  return { deps, log }
}

describe('tick: a contractor who does not answer', () => {
  it('S05 Kanalblick Loft: one reminder after 20 minutes, one question to Property Management after 45', () => {
    const { deps, log } = dispatchedCleaning('high')
    log.advance(19)
    expect(reconcilerApi.tick(log.world, deps)).toEqual([])
    log.advance(1)
    const reminder = tickOnce(log, deps)
    expect(ofType(reminder, 'ticket.reminder_sent')).toEqual([{ type: 'ticket.reminder_sent', ticketId: TICKET, contractorId: CLEANCREW, attempt: 1, effectId: expect.any(String) }])
    const [message] = ofType(reminder, 'outbound.requested')
    expect(message?.content).toEqual({ kind: 'reminder', ticketId: TICKET, text: 'Erinnerung: Kannst du den Auftrag „Nachreinigung Bad“ in Kanalblick Loft übernehmen? Bitte auf der Auftragsseite annehmen oder ablehnen.' })
    expect(message?.to).toEqual({ kind: 'contractor', contractorId: CLEANCREW })
    expect(ofType(reminder, 'ticket.reminder_sent')[0]?.effectId).toBe(message?.effectId)
    log.advance(24)
    expect(reconcilerApi.tick(log.world, deps)).toEqual([])
    log.advance(1)
    const escalation = tickOnce(log, deps)
    const [question] = ofType(escalation, 'question.asked')
    expect(question?.kind).toBe('exception')
    // The next qualified person is proposed and pinned; the others are options (office-questions.test.ts, G5).
    expect(question?.subject).toEqual({ kind: 'no_contractor', ticketId: TICKET, contractorId: ARBIO.anaPopescu })
    expect(question?.options).toEqual(['An Ana Popescu geben', 'An Olena Shevchenko geben', 'Bei CleanCrew Berlin lassen, ich rufe an'])
    expect(question?.team).toBe('local_ops')
    expect(question?.urgency).toBe('now')
    expect(question?.text).toBe('CleanCrew Berlin hat den Auftrag in Kanalblick Loft nicht angenommen. Wer soll ihn übernehmen?')
    expect(question?.why).toBe('CleanCrew Berlin hat auf den Auftrag von Sa., 28. Nov., 10:00 nicht reagiert (vor 45 Minuten, Erinnerung ist raus). Bitte anrufen oder den Auftrag jemand anderem geben.')
    log.advance(60)
    expect(reconcilerApi.tick(log.world, deps)).toEqual([])
  })

  it('an urgent job escalates as soon as the reminder is out, because "urgent" means at once', () => {
    const { deps, log } = dispatchedCleaning('emergency')
    log.advance(20)
    const events = tickOnce(log, deps)
    expect(ofType(events, 'ticket.reminder_sent')).toHaveLength(1)
    expect(ofType(events, 'question.asked').map((q) => q.subject.kind)).toEqual(['no_contractor'])
  })

  it('an accepted job gets no reminder', () => {
    const { deps, log } = dispatchedCleaning('high')
    log.add({ type: 'ticket.accepted', ticketId: TICKET, contractorId: CLEANCREW })
    log.advance(90)
    expect(reconcilerApi.tick(log.world, deps)).toEqual([])
  })
})

describe('tick: a visit window that passed without a report', () => {
  it('asks the craftsman once how it went, 30 minutes after the window', () => {
    const { deps, log } = dispatchedCleaning('normal')
    log.add({ type: 'ticket.accepted', ticketId: TICKET, contractorId: CLEANCREW })
    log.add({ type: 'ticket.scheduled', ticketId: TICKET, window: { from: asId('2026-11-28T10:00:00.000Z'), to: asId('2026-11-28T11:00:00.000Z') }, source: 'contractor' })
    log.advance(150)
    expect(reconcilerApi.tick(log.world, deps)).toEqual([])
    log.advance(1)
    const events = tickOnce(log, deps)
    expect(ofType(events, 'ticket.reminder_sent')).toHaveLength(1)
    const [message] = ofType(events, 'outbound.requested')
    expect(message?.content.kind === 'reminder' && message.content.text).toBe(
      'Wie ist der Termin in Kanalblick Loft gelaufen (Sa., 28. Nov., 11:00 bis 12:00)? Bitte trage einen Bericht auf der Auftragsseite ein.',
    )
  })
})

describe('tick: building emergencies (HOW_WE_WORK #11)', () => {
  it('S04: the guest in the front building hears from us every 30 minutes, with what is known and the next update time; Daniel, who has not arrived, does not (flow-gaps.test.ts, G4)', () => {
    const deps = testDeps()
    const log = new Log(deps)
    const sarah = openCase(log, deps, { caseId: 'case_sarah', reservationId: ARBIO.sarahBalcony21, playbookId: 'heating' })
    assertFacts(log, sarah, { 'heating.scope': 'building' }, 'system')
    confirmPlan(log, sarah, { 'heating.status': 'all_cold', 'heating.restored': false })
    const daniel = openCase(log, deps, { caseId: 'case_daniel', reservationId: ARBIO.danielStudio11, playbookId: 'heating', language: 'en' })
    assertFacts(log, daniel, { 'heating.scope': 'building' }, 'system')
    confirmPlan(log, daniel, { 'heating.status': 'all_cold', 'heating.restored': false })
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    log.advance(29)
    expect(reconcilerApi.tick(log.world, deps)).toEqual([])
    log.advance(1)
    const first = tickOnce(log, deps)
    const messages = ofType(first, 'agent.message_sent')
    expect(messages.map((m) => m.caseId)).toEqual([sarah])
    expect(log.world.cases[daniel]?.ticketIds).toEqual(log.world.cases[sarah]?.ticketIds)
    const toSarah = messages.find((m) => m.caseId === sarah)
    expect(toSarah?.kind).toBe('status')
    expect(toSarah?.relatesTo?.ticketId).toBeDefined()
    expect(toSarah?.text).toBe(
      'An update from us: we are in contact with the building management about the heating. There is no confirmed time for the repair yet, and we keep pushing. We will write to you again by 11:00 at the latest.',
    )
    log.advance(29)
    expect(reconcilerApi.tick(log.world, deps)).toEqual([])
    log.advance(1)
    expect(ofType(tickOnce(log, deps), 'agent.message_sent').map((m) => m.caseId)).toEqual([sarah])
  })

  it('S04: with no fix expected today there are two building tickets, but each guest still gets one update per half hour', () => {
    const deps = testDeps()
    const log = new Log(deps)
    const sarah = openCase(log, deps, { caseId: 'case_sarah', reservationId: ARBIO.sarahBalcony21, playbookId: 'heating' })
    assertFacts(log, sarah, { 'heating.scope': 'building' }, 'system')
    confirmPlan(log, sarah, { 'heating.status': 'all_cold', 'heating.restored': false, 'repair.expected_fix': 'not_today' })
    const created = reconcilerApi.reconcile(log.world, deps)
    log.addAll(created)
    expect(ofType(created, 'ticket.created').map((t) => [t.derivedFrom.workRuleId, t.team])).toEqual([
      ['call_building_management_heating', 'guest_comms'],
      ['escalate_building_heating', 'local_ops'],
    ])
    log.advance(30)
    expect(ofType(tickOnce(log, deps), 'agent.message_sent').map((m) => m.caseId)).toEqual([sarah])
  })

  it('S04: a guest whose case a person took over is updated by that person, not by the agent', () => {
    const deps = testDeps()
    const log = new Log(deps)
    const sarah = openCase(log, deps, { caseId: 'case_sarah', reservationId: ARBIO.sarahBalcony21, playbookId: 'heating' })
    assertFacts(log, sarah, { 'heating.scope': 'building' }, 'system')
    confirmPlan(log, sarah, { 'heating.status': 'all_cold', 'heating.restored': false })
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    log.add({ type: 'case.taken_over', caseId: sarah, staffId: asId<StaffId>('staff_lena') })
    log.advance(45)
    expect(reconcilerApi.tick(log.world, deps)).toEqual([])
  })

  it('S01: flat tickets get no building updates', () => {
    const { deps, log } = s01()
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    log.advance(45)
    expect(ofType(reconcilerApi.tick(log.world, deps), 'agent.message_sent')).toEqual([])
  })
})
