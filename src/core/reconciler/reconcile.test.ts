import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { KnowledgeId, ReservationId, NewEvent, PayloadOf, QuestionId, StaffId, TicketState } from '@core/contracts'
import { reconcilerApi } from './index'
import { ARBIO, Log, legacyRosterEvents, S01_FACTS, assertFacts, confirmPlan, mediaId, openCase, s01, SNAPSHOT, testDeps, type TestDeps } from './test-support'

function ofType<T extends NewEvent['payload']['type']>(events: readonly NewEvent[], type: T): PayloadOf<T>[] {
  return events.map((e) => e.payload).filter((p): p is PayloadOf<T> => p.type === type)
}

function ticketByRule(log: Log, ruleId: string): TicketState {
  const ticket = Object.values(log.world.tickets).find((t) => t.derivedFrom.workRuleId === ruleId && t.status !== 'closed')
  if (ticket === undefined) throw new Error(`no open ticket for ${ruleId}`)
  return ticket
}

/** Run reconcile, store its events, and check that a second run has nothing left to do. */
function settle(log: Log, deps: TestDeps): NewEvent[] {
  const events = reconcilerApi.reconcile(log.world, deps)
  log.addAll(events)
  expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  return events
}

describe('reconcile: S01 Lindenhof Loft 31, F.28 on the Vaillant boiler', () => {
  it('S01: starts the urgent repair before plan confirmation, keeping entry and cost approval separate', () => {
    const { deps, log } = s01({ confirm: false })
    const events = reconcilerApi.reconcile(log.world, deps)
    expect(ofType(events, 'ticket.created').map(t => t.derivedFrom.workRuleId)).toEqual(['repair_boiler_urgent'])
    expect(ofType(events, 'ticket.created')[0]?.brief.access.mode).not.toBe('entry_consented')
    expect(ofType(events, 'ticket.dispatched')).toEqual([])
  })

  it('S01: after the plan is confirmed, the urgent boiler repair has the boiler model, the tried reset and the photo', () => {
    const { deps, log, caseId } = s01()
    const events = settle(log, deps)
    const created = ofType(events, 'ticket.created')
    const repair = created.find((t) => t.derivedFrom.workRuleId === 'repair_boiler_urgent')
    expect(repair).toBeDefined()
    if (repair === undefined) return
    expect(repair.scope).toEqual({ level: 'unit', unitId: ARBIO.loft31, buildingId: ARBIO.backBuilding })
    expect(repair.caseIds).toEqual([caseId])
    expect(repair.team).toBe('maintenance')
    expect(repair.priority).toBe('emergency')
    expect(repair.dueBy).toBe(SNAPSHOT)
    expect(repair.dedupeKey).toBe(`unit:${ARBIO.loft31}|heating|repair_boiler_urgent`)
    // German: the building's operating language.
    expect(repair.title).toMatch(/^DRINGEND/)
    expect(repair.guestLabel).toBe('We send a heating technician as a priority')
    const brief = repair.brief
    expect(brief.equipment).toContainEqual({ key: 'boiler.description', label: 'Therme / Warmwasser', value: 'Vaillant ecoTEC, installed 2009', source: 'unit_data' })
    expect(brief.equipment.map((e) => e.key)).toEqual(['heating.description', 'boiler.description', 'fusebox.location'])
    expect(brief.missingEquipment).toEqual([])
    expect(brief.tried).toHaveLength(1)
    expect(brief.tried[0]?.step).toMatch(/Reset-Taste/)
    expect(brief.tried[0]?.outcome).toBe('did_not_work')
    expect(brief.problem).toContain('Die Anzeige der Therme zeigt: F.28')
    expect(brief.problem).toContain('Therme heute schon zurückgesetzt: ja')
    expect(brief.problem).toContain('Raumtemperatur: etwa 15 °C')
    // The labelled still, and the finding on it with the box where the code is.
    expect(brief.evidence).toEqual([
      { mediaId: 'media_display', label: 'Anzeige der Therme mit eventuellem Fehlercode' },
      { mediaId: 'media_display', label: 'Boiler display shows F.28', box: { x: 0.4, y: 0.2, w: 0.2, h: 0.1 } },
    ])
    expect(brief.access).toEqual({ mode: 'guest_present' })
    expect(brief.likelyParts).toEqual(['Zündelektrode', 'Ionisationselektrode'])
    // The second heater for this guest is a separate, reservation-scoped job.
    const heater = created.find((t) => t.derivedFrom.workRuleId === 'bring_extra_heater')
    expect(heater?.scope.level).toBe('reservation')
    expect(heater?.brief.equipment).toEqual([{ key: 'equipment.electric_heater.location', label: 'Elektroheizgerät', value: 'Cupboard in the hallway', source: 'unit_data' }])
  })

  it('S01: a finding the guest rejected ("Ist es das?" - no) is taken off the ticket, with the reason', () => {
    const { deps, log, caseId } = s01()
    settle(log, deps)
    const repair = ticketByRule(log, 'repair_boiler_urgent')
    log.add({ type: 'finding.confirmed', caseId, mediaId: mediaId('media_display'), index: 0, confirmed: false })
    const events = settle(log, deps)
    const update = ofType(events, 'ticket.updated').find((u) => u.ticketId === repair.id)
    expect(update?.changes.brief?.evidence).toEqual([{ mediaId: 'media_display', label: 'Anzeige der Therme mit eventuellem Fehlercode' }])
    expect(update?.reason).toBe('Gast hat die markierte Stelle verneint, sie ist nicht mehr auf dem Auftrag.')
    // Rejected stays rejected: nothing to do on the next run.
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  })

  it('S01: the guest confirms the marked spot ("Ist es das?" - yes): it moves to the top of the brief, marked, with the reason', () => {
    const { deps, log, caseId } = s01()
    log.addAll(legacyRosterEvents(reconcilerApi.reconcile(log.world, deps)))
    const repair = ticketByRule(log, 'repair_boiler_urgent')
    log.add({ type: 'finding.confirmed', caseId, mediaId: mediaId('media_display'), index: 0, confirmed: true })
    const events = settle(log, deps)
    const update = ofType(events, 'ticket.updated').find((u) => u.ticketId === repair.id)
    expect(update?.reason).toBe('Gast hat die markierte Stelle bestätigt.')
    expect(update?.changes.brief?.evidence).toEqual([
      { mediaId: 'media_display', label: 'Boiler display shows F.28 (vom Gast bestätigt)', box: { x: 0.4, y: 0.2, w: 0.2, h: 0.1 } },
      { mediaId: 'media_display', label: 'Anzeige der Therme mit eventuellem Fehlercode' },
    ])
    expect(update?.changes.priority).toBeUndefined()
    // The job card names the confirmed spot, so that the craftsman knows where to look first.
    const question = Object.values(log.world.questions).find((q) => q.subject.kind === 'contractor_cost')
    if (question === undefined) throw new Error('no call-out question')
    const answer = log.add({
      type: 'question.answered',
      questionId: question.id,
      staffId: asId<StaffId>('staff_sophie'),
      via: 'tap',
      answerText: question.options?.[0] ?? '',
      understoodAs: question.options?.[0] ?? '',
      decision: 'approve',
      store: { as: 'none', scope: { level: 'case' } },
    })
    const card = ofType(reconcilerApi.react(log.world, answer, deps), 'outbound.requested')[0]
    expect(card?.content.kind === 'job_card' && card.content.text).toContain('Markiert und vom Gast bestätigt: Boiler display shows F.28')
  })

  it('S01: confirmed spots come first, then the requested pictures, then unanswered spots; rejected ones never', () => {
    const { deps, log, caseId } = s01()
    log.add({ type: 'guest.media_received', caseId, mediaId: mediaId('media_room'), kind: 'video', origin: 'guest', mime: 'video/mp4', bytes: 900_000, sha256: 'b2', capturedLive: true, durationSeconds: 20 })
    log.add({
      type: 'media.analyzed',
      caseId,
      mediaId: mediaId('media_room'),
      purpose: 'device_error',
      verdict: 'significant',
      sameRoom: null,
      findings: [
        { label: 'Pressure gauge at 0.4 bar', severity: 'defect', mediaId: mediaId('media_room'), atSeconds: 4, alsoInReference: null },
        { label: 'Boiler display blinking F.28', severity: 'defect', mediaId: mediaId('media_room'), atSeconds: 9, alsoInReference: null },
        { label: 'Boiler type plate: Vaillant ecoTEC VC 196', severity: 'normal', mediaId: mediaId('media_room'), atSeconds: 15, alsoInReference: null },
      ],
      comparedWith: [],
      openPoints: [],
      model: { provider: 'test', model: 'fixed' },
    })
    log.add({ type: 'finding.confirmed', caseId, mediaId: mediaId('media_room'), index: 1, confirmed: true })
    log.add({ type: 'finding.confirmed', caseId, mediaId: mediaId('media_room'), index: 2, confirmed: false })
    settle(log, deps)
    const labels = ticketByRule(log, 'repair_boiler_urgent').brief.evidence.map((e) => e.label)
    expect(labels).toEqual([
      'Boiler display blinking F.28 (vom Gast bestätigt)',
      'Anzeige der Therme mit eventuellem Fehlercode',
      'Boiler display shows F.28',
      'Pressure gauge at 0.4 bar',
    ])
  })

  it('S01: the brief carries no guest contact data, also when the guest wrote it into a message', () => {
    const { deps, log } = s01()
    settle(log, deps)
    const text = JSON.stringify(Object.values(log.world.tickets).map((t) => t.brief))
    expect(text).not.toMatch(/Zieli/)
    expect(text).not.toMatch(/Anna/)
    expect(text).not.toMatch(/example\.com/)
    expect(text).not.toMatch(/601 234 567/)
    expect(text).toMatch(/F\.28 again/)
  })

  it('S01: Kowalczyk only works Mon to Fri, so the back office chooses: today with the 180 EUR call-out or Monday at the normal rate', () => {
    const { deps, log } = s01()
    const events = settle(log, deps)
    const repair = ticketByRule(log, 'repair_boiler_urgent')
    const heater = ticketByRule(log, 'bring_extra_heater')
    // Nobody is sent for the repair before the back office chose. The heater is Property Management's own field
    // work: it goes to the colleague on call (flow-gaps.test.ts, G3).
    expect(ofType(events, 'ticket.dispatch_requested').map((d) => [d.ticketId, d.contractorId])).toEqual([[heater.id, ARBIO.sophie]])
    const [question] = ofType(events, 'question.asked').filter((q) => q.subject.kind === 'contractor_cost')
    expect(question).toBeDefined()
    if (question === undefined) return
    expect(question.kind).toBe('approval')
    expect(question.subject).toEqual({ kind: 'contractor_cost', ticketId: repair.id, contractorId: ARBIO.kowalczyk, awaitingOffer: true })
    expect(question.ticketId).toBe(repair.id)
    expect(question.amount).toEqual({ amountMinor: 18_000, currency: 'EUR' })
    expect(question.team).toBe('local_ops')
    expect(question.urgency).toBe('now')
    expect(question.text).toContain('Haustechnik Kowalczyk')
    expect(question.text).toContain('180,00 EUR Anfahrtspauschale')
    expect(question.text).toContain('Mo., 30. Nov., 07:00')
    expect(question.options).toEqual(['Jetzt, mit 180,00 EUR Anfahrtspauschale von Haustechnik Kowalczyk', 'Mo., 30. Nov., 07:00, nächster regulärer Termin zum normalen Tarif'])
    expect(question.proposal?.answer).toBe(question.options?.[0])
    expect(question.why).toContain('über der Freigabegrenze von 150,00 EUR')
    expect(question.why).toContain('als externe Firma beauftragt')
    // The heater job needs no question: high, not urgent, and Sophie Wendt is on call this weekend.
    expect(ofType(events, 'question.asked').filter((q) => q.ticketId === heater.id)).toEqual([])
  })

  it('S01: reconcile is idempotent and its result does not depend on folding order', () => {
    const { deps, log } = s01()
    const events = settle(log, deps)
    expect(events.length).toBeGreaterThan(0)
    expect(log.replayed()).toEqual(log.world)
    log.advance(5)
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  })

  it('S01: a changed fact updates the ticket and says why', () => {
    const { deps, log, caseId } = s01()
    settle(log, deps)
    const before = ticketByRule(log, 'repair_boiler_urgent')
    log.advance(10)
    assertFacts(log, caseId, { 'heating.room_temperature_c': 14.5 }, 'guest_confirmed')
    const events = settle(log, deps)
    const update = ofType(events, 'ticket.updated').find((u) => u.ticketId === before.id)
    expect(update?.changes.brief?.problem).toContain('Raumtemperatur: etwa 14.5 °C')
    expect(update?.changes.priority).toBeUndefined()
    expect(update?.reason).toBe('Gast oder Handwerker haben mehr zum Problem gesagt.')
    expect(ofType(events, 'ticket.created')).toEqual([])
  })

  it('S01: a small child confirmed later raises the same ticket to urgent instead of opening a second one', () => {
    const facts = { ...S01_FACTS, 'household.small_child': false, 'heating.room_temperature_c': 18 }
    const { deps, log, caseId } = s01({ facts })
    settle(log, deps)
    const normal = ticketByRule(log, 'repair_boiler')
    expect(normal.priority).toBe('high')
    log.advance(15)
    assertFacts(log, caseId, { 'household.small_child': true }, 'guest_confirmed')
    const events = settle(log, deps)
    expect(ofType(events, 'ticket.created').filter((t) => t.team === 'maintenance')).toEqual([])
    expect(ofType(events, 'ticket.closed').filter((c) => c.ticketId === normal.id)).toEqual([])
    const update = ofType(events, 'ticket.updated').find((u) => u.ticketId === normal.id)
    expect(update?.changes.priority).toBe('emergency')
    expect(update?.changes.title).toMatch(/^DRINGEND/)
    expect(update?.reason).toMatch(/^Priorität jetzt dringend statt hoch/)
    expect(update?.reason).toContain('jetzt fällig bis Sa., 28. Nov., 10:00 statt So., 29. Nov., 10:00')
  })

  it('S01: tickets close as no longer needed when the heating works again before anyone came', () => {
    const { deps, log, caseId } = s01()
    settle(log, deps)
    const repair = ticketByRule(log, 'repair_boiler_urgent')
    const heater = ticketByRule(log, 'bring_extra_heater')
    assertFacts(log, caseId, { 'heating.restored': true }, 'guest_confirmed')
    const events = settle(log, deps)
    const closed = ofType(events, 'ticket.closed')
    expect(closed).toContainEqual({ type: 'ticket.closed', ticketId: repair.id, reason: 'no_longer_needed' })
    expect(closed).toContainEqual({ type: 'ticket.closed', ticketId: heater.id, reason: 'no_longer_needed' })
    // The open surcharge question is withdrawn with its ticket.
    expect(ofType(events, 'question.withdrawn')).toHaveLength(1)
  })

  it('S01: a second case in the same flat links to the existing tickets instead of creating new ones', () => {
    const { deps, log } = s01()
    settle(log, deps)
    const second = openCase(log, deps, { caseId: 'case_s01_voice', reservationId: ARBIO.annaLoft31, playbookId: 'heating' })
    assertFacts(log, second, { 'heating.scope': 'unit' }, 'system')
    confirmPlan(log, second, S01_FACTS)
    const events = settle(log, deps)
    expect(ofType(events, 'ticket.created')).toEqual([])
    const linked = ofType(events, 'ticket.case_linked')
    expect(linked).toContainEqual({ type: 'ticket.case_linked', ticketId: ticketByRule(log, 'repair_boiler_urgent').id, caseId: second })
    expect(ticketByRule(log, 'repair_boiler_urgent').caseIds).toContain(second)
  })

  it('S01: when every linked case is resolved, a flat ticket waits for the craftsman’s report, a stay ticket closes', () => {
    const { deps, log, caseId } = s01()
    settle(log, deps)
    const repair = ticketByRule(log, 'repair_boiler_urgent')
    const heater = ticketByRule(log, 'bring_extra_heater')
    log.add({ type: 'case.resolved', caseId, confirmedBy: 'staff' })
    let events = settle(log, deps)
    expect(ofType(events, 'ticket.closed')).toEqual([{ type: 'ticket.closed', ticketId: heater.id, reason: 'guest_confirmed' }])
    log.add({ type: 'ticket.work_reported', ticketId: repair.id, contractorId: asId(ARBIO.kowalczyk), outcome: 'done', details: { workDone: 'Zündelektrode getauscht' }, sourceMessageId: asId('message_k1'), confidence: 0.9 })
    events = settle(log, deps)
    expect(ofType(events, 'ticket.closed')).toEqual([{ type: 'ticket.closed', ticketId: repair.id, reason: 'guest_confirmed' }])
  })
})

describe('reconcile: emergencies act first', () => {
  it('S05 Kanalblick Loft: a water leak creates the emergency ticket before any plan card, but no owner matter', () => {
    const deps = testDeps()
    const log = new Log(deps)
    const caseId = openCase(log, deps, { caseId: 'case_leak', reservationId: ARBIO.tobiasKanalblick, playbookId: 'water_leak' })
    assertFacts(log, caseId, { 'water.on_floor': true, 'water.leak_source': 'pipe_or_fitting', 'water.still_running': true })
    const events = settle(log, deps)
    const created = ofType(events, 'ticket.created')
    expect(created.map((t) => t.derivedFrom.workRuleId)).toEqual(['stop_leak_in_flat'])
    expect(created[0]?.priority).toBe('emergency')
    expect(created[0]?.brief.equipment.map((e) => e.key)).toContain('fusebox.location')
  })
})

describe('reconcile: due before the next check-in', () => {
  function radiatorCase(): { deps: TestDeps; log: Log } {
    const deps = testDeps()
    const log = new Log(deps)
    const caseId = openCase(log, deps, { caseId: 'case_radiator', reservationId: ARBIO.annaLoft31, playbookId: 'heating' })
    assertFacts(log, caseId, { 'heating.scope': 'unit' }, 'system')
    confirmPlan(log, caseId, { 'heating.status': 'some_cold', 'heating.restored': false })
    return { deps, log }
  }

  it('S01 Loft 31: the radiator repair is due 4 hours before Hannah Fischer arrives on 1 Dec', () => {
    const { deps, log } = radiatorCase()
    const events = settle(log, deps)
    const ticket = ofType(events, 'ticket.created').find((t) => t.derivedFrom.workRuleId === 'repair_radiator')
    expect(ticket?.dueBy).toBe('2026-12-01T10:00:00.000Z')
  })

  it('S01 Loft 31: a booking change in the channel manager moves the due time, with the reason', () => {
    const { deps, log } = radiatorCase()
    settle(log, deps)
    const hannah = deps.directory.getReservation(asId('rsv-ab1caa1e96cf'))
    expect(hannah).toBeDefined()
    if (hannah === undefined) return
    log.add({ type: 'reservation.upserted', reservation: { ...hannah, status: 'cancelled' }, source: 'channel_manager' })
    const events = settle(log, deps)
    const update = ofType(events, 'ticket.updated').find((u) => u.changes.dueBy !== undefined)
    // Next arrival is now Jessica Garcia on 4 Dec, 15:00 Berlin.
    expect(update?.changes.dueBy).toBe('2026-12-04T10:00:00.000Z')
    expect(update?.reason).toBe('Jetzt fällig bis Fr., 4. Dez., 11:00 statt Di., 1. Dez., 11:00 (Buchungen oder die Arbeit haben sich geändert).')
  })

  it('S01 Loft 31: Kowalczyk works on Monday, before the due time, but as an external firm he needs approval first', () => {
    const { deps, log } = radiatorCase()
    const events = settle(log, deps)
    expect(ofType(events, 'ticket.dispatch_requested')).toEqual([])
    const question = ofType(events, 'question.asked').find((q) => q.subject.kind === 'external_contractor')
    expect(question?.kind).toBe('approval')
    expect(question?.team).toBe('local_ops')
    expect(question?.urgency).toBe('next_shift')
    expect(question?.text).toContain('Haustechnik Kowalczyk')
    expect(question?.text).toBe('Dürfen wir Haustechnik Kowalczyk (externe Firma) nach Lindenhof Loft 31 schicken für: Einzelner Heizkörper bleibt kalt, lässt sich nicht regeln oder macht Geräusche?')
    expect(question?.proposal?.answer).toBe('Ja, Haustechnik Kowalczyk schicken, verfügbar Mo., 30. Nov., 07:00 bis 16:00.')
    expect(question?.options).toEqual(['Freigeben', 'Ablehnen'])
  })
})

describe('reconcile: equipment the craftsman needs', () => {
  function tapCase(): { deps: TestDeps; log: Log } {
    const deps = testDeps()
    const log = new Log(deps)
    const caseId = openCase(log, deps, { caseId: 'case_tap', reservationId: ARBIO.arjunClassic3, playbookId: 'tap' })
    confirmPlan(log, caseId, { 'tap.location': 'bathroom_sink', 'tap.symptom': 'drips', 'tap.drips_after_closing': true })
    return { deps, log }
  }

  it('Hofgarten Classic 3: an unknown tap model becomes one knowledge question per key and holds the job back', () => {
    const { deps, log } = tapCase()
    const events = settle(log, deps)
    const ticket = ticketByRule(log, 'repair_tap_bathroom')
    expect(ticket.brief.missingEquipment).toEqual(['equipment.bathroom_tap.brand', 'equipment.bathroom_tap.model'])
    const questions = ofType(events, 'question.asked')
    expect(questions.map((q) => q.subject)).toEqual([
      { kind: 'unit_attribute', attributeKey: 'equipment.bathroom_tap.brand', unitId: ARBIO.hofgartenClassic3 },
      { kind: 'unit_attribute', attributeKey: 'equipment.bathroom_tap.model', unitId: ARBIO.hofgartenClassic3 },
    ])
    expect(questions.every((q) => q.kind === 'knowledge' && q.team === 'local_ops' && q.urgency === 'next_shift' && q.scopeHint.level === 'unit')).toBe(true)
    expect(questions[0]?.knowledgeKey).toBe('equipment.bathroom_tap.brand')
    expect(ofType(events, 'ticket.dispatch_requested')).toEqual([])
  })

  it('Hofgarten Classic 3: once the back office answered, the brief is updated and Installateur Wagner (Sat 08:00 to 12:00) is proposed for approval', () => {
    const { deps, log } = tapCase()
    settle(log, deps)
    const ticket = ticketByRule(log, 'repair_tap_bathroom')
    const values: Record<string, string> = { 'equipment.bathroom_tap.brand': 'Grohe', 'equipment.bathroom_tap.model': 'Eurosmart' }
    for (const question of Object.values(log.world.questions)) {
      const key = question.knowledgeKey ?? ''
      log.add({ type: 'question.answered', questionId: question.id as QuestionId, staffId: asId<StaffId>('staff_1'), via: 'tap', answerText: values[key] ?? '', understoodAs: values[key] ?? '', value: values[key] ?? null, store: { as: 'fact', scope: question.scopeHint } })
      log.add({ type: 'knowledge.stored', knowledgeId: asId<KnowledgeId>(`k_${key}`), kind: 'fact', key, value: values[key] ?? null, scope: question.scopeHint, author: { kind: 'staff', staffId: asId<StaffId>('staff_1') }, trust: 'confirmed', sourceQuestionId: question.id })
    }
    const events = settle(log, deps)
    const update = ofType(events, 'ticket.updated').find((u) => u.ticketId === ticket.id)
    expect(update?.changes.brief?.equipment.map((e) => `${e.label}: ${e.value} (${e.source})`)).toEqual(['Waschtischarmatur Marke: Grohe (knowledge)', 'Waschtischarmatur Modell: Eurosmart (knowledge)'])
    expect(update?.reason).toBe('Jetzt bekannt, was eingebaut ist (equipment.bathroom_tap.brand, equipment.bathroom_tap.model).')
    const approval = ofType(events, 'question.asked').find((q) => q.subject.kind === 'external_contractor')
    expect(approval?.text).toContain('Installateur Wagner')
    expect(approval?.team).toBe('local_ops')
  })
})

describe('reconcile: S04 front building, central heating', () => {
  const COLD = { 'heating.status': 'all_cold', 'heating.restored': false }

  it('S04: the unit data says the building runs the heating of Balcony 21 and Studio 11: one building ticket for both flats, and Guest Communication is asked to call HV Brandl’s line', () => {
    const deps = testDeps()
    const log = new Log(deps)
    // No heating.scope fact is asserted: it is looked up in the unit data, as the decision module does.
    const sarah = openCase(log, deps, { caseId: 'case_sarah', reservationId: ARBIO.sarahBalcony21, playbookId: 'heating' })
    confirmPlan(log, sarah, COLD)
    const first = settle(log, deps)
    const [ticket] = ofType(first, 'ticket.created')
    expect(ofType(first, 'ticket.created')).toHaveLength(1)
    expect(ticket?.scope).toEqual({ level: 'building', buildingId: ARBIO.frontBuilding })
    expect(ticket?.team).toBe('guest_comms')
    expect(ticket?.derivedFrom.workRuleId).toBe('call_building_management_heating')
    expect(ticket?.brief.problem).toContain('Heizungsanlage: Zentralheizung des Hauses')
    const [call] = ofType(first, 'question.asked')
    expect(call?.kind).toBe('exception')
    expect(call?.team).toBe('guest_comms')
    expect(call?.urgency).toBe('now')
    expect(call?.text).toBe(
      'Bitte rufen Sie den Notdienst der Hausverwaltung (Petra Brandl) wegen „Zentralheizung des Hauses ausgefallen“ in Lindenhof (Front building) an und notieren Sie die Antwort hier.',
    )
    // Nobody from Arbio touches the building's heating: no craftsman is sent.
    expect(ofType(first, 'ticket.dispatch_requested')).toEqual([])

    const daniel = openCase(log, deps, { caseId: 'case_daniel', reservationId: ARBIO.danielStudio11, playbookId: 'heating' })
    confirmPlan(log, daniel, COLD)
    const second = settle(log, deps)
    expect(ofType(second, 'ticket.created')).toEqual([])
    expect(ofType(second, 'ticket.case_linked')).toEqual([{ type: 'ticket.case_linked', ticketId: ticket?.ticketId, caseId: daniel }])
    // The same call covers both flats: no second question.
    expect(ofType(second, 'question.asked')).toEqual([])
  })
})

describe('reconcile: building incidents', () => {
  const NO_POWER = { 'electricity.extent': 'whole_flat', 'electricity.restored': false }
  const CAMILLE_GARDEN_FLAT_02 = asId<ReservationId>('rsv-02979f46a940')

  it('S01 back building: Loft 31 and Garden Flat 02 lose power within the hour, so the flat tickets become one incident, once; when the staircase is dark too, Guest Communication calls the building management', () => {
    const deps = testDeps()
    const log = new Log(deps)
    const anna = openCase(log, deps, { caseId: 'case_anna_power', reservationId: ARBIO.annaLoft31, playbookId: 'electricity' })
    confirmPlan(log, anna, NO_POWER)
    settle(log, deps)
    const first = ticketByRule(log, 'electrician_whole_flat')
    expect(first.scope.level).toBe('unit')
    log.advance(40)
    const camille = openCase(log, deps, { caseId: 'case_camille_power', reservationId: CAMILLE_GARDEN_FLAT_02, playbookId: 'electricity', language: 'fr' })
    confirmPlan(log, camille, NO_POWER)
    const events = settle(log, deps)
    const [merged] = ofType(events, 'ticket.merged')
    expect(ofType(events, 'ticket.merged')).toHaveLength(1)
    expect(merged?.survivorTicketId).toBe(first.id)
    expect(merged?.mergedTicketIds).toHaveLength(1)
    expect(merged?.scope).toEqual({ level: 'building', buildingId: ARBIO.backBuilding })
    expect(merged?.reason).toBe(
      'Dasselbe Problem wurde aus 2 Wohnungen in Lindenhof (Back building) gemeldet (Lindenhof Loft 31, Lindenhof Garden Flat 02): ein Vorfall für das ganze Haus.',
    )
    const survivor = log.world.tickets[first.id]
    expect(survivor?.caseIds).toEqual([anna, camille])
    expect(survivor?.scope).toEqual({ level: 'building', buildingId: ARBIO.backBuilding })
    // The second flat's ticket is merged in the same run, before anyone was asked about it: one question for
    // the incident (ElektroBlitz works on weekdays only), the one asked for Loft 31 at the start.
    const mergedId = merged?.mergedTicketIds[0]
    expect(ofType(events, 'question.asked').filter((q) => q.ticketId === mergedId)).toEqual([])
    expect(Object.values(log.world.questions).filter((q) => q.status === 'open').map((q) => q.ticketId)).toEqual([first.id])

    // The staircase is dark too: the building's wiring, which nobody from Arbio touches (HOW_WE_WORK #11).
    assertFacts(log, anna, { 'building.others_affected': true }, 'guest_confirmed')
    assertFacts(log, camille, { 'building.others_affected': true }, 'guest_confirmed')
    const after = settle(log, deps)
    expect(ofType(after, 'ticket.closed')).toEqual([{ type: 'ticket.closed', ticketId: first.id, reason: 'no_longer_needed' }])
    const call = ofType(after, 'ticket.created').find((t) => t.derivedFrom.workRuleId === 'call_building_management_power')
    expect(call?.scope).toEqual({ level: 'building', buildingId: ARBIO.backBuilding })
    expect(call?.team).toBe('guest_comms')
    expect(call?.caseIds).toEqual([anna, camille])
    const asked = ofType(after, 'question.asked')
    expect(asked.map((q) => [q.kind, q.team, q.urgency, q.ticketId])).toEqual([['exception', 'guest_comms', 'now', call?.ticketId]])
    expect(asked[0]?.text).toMatch(/^Bitte rufen Sie den Notdienst der Hausverwaltung \(Petra Brandl\) wegen „/)
    expect(ofType(after, 'ticket.dispatch_requested')).toEqual([])
  })
})

describe('reconcile: S05 Kanalblick, washing machines', () => {
  it('S05 Kanalblick Loft: the Miele already marked out of order gets no second repair ticket; Property Management chases the open repair', () => {
    const deps = testDeps()
    const log = new Log(deps)
    // The status "out of order" comes from the unit data (equipment.washing_machine.status), looked up.
    const caseId = openCase(log, deps, { caseId: 'case_s05', reservationId: ARBIO.tobiasKanalblick, playbookId: 'appliance' })
    confirmPlan(log, caseId, { 'appliance.kind': 'washing_machine', 'appliance.restored': false })
    const events = settle(log, deps)
    const rules = ofType(events, 'ticket.created').map((t) => t.derivedFrom.workRuleId)
    expect(rules).toContain('chase_washing_machine_repair')
    expect(rules).not.toContain('repair_washing_machine')
    const chase = ticketByRule(log, 'chase_washing_machine_repair')
    expect(chase.team).toBe('local_ops')
    expect(chase.brief.equipment.map((e) => e.value)).toEqual(expect.arrayContaining(['Miele', 'WCA 030']))
  })

  it('Kanalblick 1.2: no appliance technician serves Berlin, so Property Management is asked once who does the repair', () => {
    const deps = testDeps()
    const log = new Log(deps)
    const caseId = openCase(log, deps, { caseId: 'case_kb12', reservationId: asId('rsv-c3c3c18f9dec'), playbookId: 'appliance' })
    confirmPlan(log, caseId, { 'appliance.kind': 'washing_machine', 'appliance.restored': false })
    const events = settle(log, deps)
    const repair = ticketByRule(log, 'repair_washing_machine')
    const questions = ofType(events, 'question.asked').filter((q) => q.subject.kind === 'no_contractor')
    expect(questions).toHaveLength(1)
    expect(questions[0]?.ticketId).toBe(repair.id)
    expect(questions[0]?.kind).toBe('exception')
    expect(questions[0]?.team).toBe('local_ops')
    expect(questions[0]?.urgency).toBe('next_shift')
    expect(questions[0]?.why).toBe('Keiner der Techniker mit der Fachrichtung „appliances“ betreut dieses Haus.')
  })
})

describe('reconcile: purity', () => {
  function deepFreeze<T>(value: T): T {
    if (typeof value === 'object' && value !== null) {
      for (const inner of Object.values(value)) deepFreeze(inner)
      Object.freeze(value)
    }
    return value
  }

  it('S01: reconcile, tick and react leave a frozen world untouched', () => {
    const { deps, log } = s01()
    const world = deepFreeze(structuredClone(log.world))
    const before = structuredClone(world)
    expect(reconcilerApi.reconcile(world, deps).length).toBeGreaterThan(0)
    reconcilerApi.tick(world, deps)
    const last = log.events[log.events.length - 1]
    if (last !== undefined) reconcilerApi.react(world, deepFreeze(structuredClone(last)), deps)
    expect(world).toEqual(before)
  })
})

describe('reconcile: dedupe keys', () => {
  it('names the scope target, the category and the work rule', () => {
    expect(reconcilerApi.dedupeKey({ workRuleId: 'repair_boiler', category: 'heating', scope: { level: 'unit', unitId: asId('U1'), buildingId: asId('B1') } })).toBe('unit:U1|heating|repair_boiler')
    expect(reconcilerApi.dedupeKey({ workRuleId: 'x', category: 'hot_water', scope: { level: 'building', buildingId: asId('B1') } })).toBe('building:B1|hot_water|x')
  })
})
