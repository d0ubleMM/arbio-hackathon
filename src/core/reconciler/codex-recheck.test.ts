import { describe, expect, it } from 'vitest'
import { asId, isoTime, RESERVED_FACTS } from '@core/contracts'
import type { CaseId, ContractorId, EventEnvelope, MessageId, NewEvent, PayloadOf, QuestionAnswered, QuestionState, ReservationId, StaffId, TicketState, WorldState } from '@core/contracts'
import { reconcilerApi } from './index'
import { incidentPhase } from './incidents'
import { ticketPhase } from './tickets'
import { undash } from './texts'
import { formatWindow } from './time'
import { ARBIO, Log, legacyRosterEvents, S01_FACTS, changingContractors, confirmPlan, mediaId, openCase, s01, testDeps, type TestDeps } from './test-support'

/** Regression tests for Codex's recheck of main at d542c34 (F1 to F5, docs/PILOT-HANDOFF.md). */

function ofType<T extends NewEvent['payload']['type']>(events: readonly NewEvent[], type: T): PayloadOf<T>[] {
  return events.map((e) => e.payload).filter((p): p is PayloadOf<T> => p.type === type)
}

const STAFF = asId<StaffId>('staff_sophie')
const KOWALCZYK = asId<ContractorId>(ARBIO.kowalczyk)
const ELEKTRO_BLITZ = asId<ContractorId>(ARBIO.elektroBlitz)
const CAMILLE_GARDEN_FLAT_02 = asId<ReservationId>('rsv-02979f46a940')

function store(log: Log, deps: TestDeps, envelope: EventEnvelope): NewEvent[] {
  const events = reconcilerApi.react(log.world, envelope, deps)
  log.addAll(events)
  return events
}

function answer(question: QuestionState, fields: Partial<QuestionAnswered>): QuestionAnswered {
  return { type: 'question.answered', questionId: question.id, staffId: STAFF, via: 'tap', answerText: '', understoodAs: '', store: { as: 'none', scope: { level: 'case' } }, ...fields }
}

function openQuestion(world: WorldState, kind: QuestionState['subject']['kind'], ticketId?: string): QuestionState {
  const question = Object.values(world.questions).find((q) => q.subject.kind === kind && q.status === 'open' && (ticketId === undefined || q.ticketId === ticketId))
  if (question === undefined) throw new Error(`no open ${kind} question`)
  return question
}

function ticketByRule(world: WorldState, ruleId: string): TicketState {
  const ticket = Object.values(world.tickets).find((t) => t.derivedFrom.workRuleId === ruleId && t.status !== 'closed')
  if (ticket === undefined) throw new Error(`no open ticket for ${ruleId}`)
  return ticket
}

function jobCardTexts(events: readonly NewEvent[]): string[] {
  return ofType(events, 'outbound.requested').flatMap((o) => (o.content.kind === 'job_card' ? [o.content.text] : []))
}

// ---------------------------------------------------------------------------------------------------
// F1: the "next regular visit" answer never authorizes the call-out fee
// ---------------------------------------------------------------------------------------------------

describe('F1: choosing the next regular visit authorizes only the regular slot', () => {
  for (const decision of ['approve', 'reject'] as const) {
    it(`S01 Saturday: the back office taps "next regular visit" (${decision}), Kowalczyk loses all regular shifts before the answer; nobody is sent with the 180 EUR fee, the back office is asked again, also after a replay`, () => {
      const { deps, log } = s01()
      const directory = changingContractors(deps)
      log.addAll(legacyRosterEvents(reconcilerApi.reconcile(log.world, deps)))
      const question = openQuestion(log.world, 'contractor_cost')
      expect(question.options).toHaveLength(2)
      expect(question.amount).toEqual({ amountMinor: 18_000, currency: 'EUR' })
      const next = question.options?.[1] ?? ''

      // Before the answer: no normal shifts any more, still the weekend emergency service.
      directory.change(ARBIO.kowalczyk, { workingHours: {} })
      const reacted = store(log, deps, log.add(answer(question, { decision, value: next, answerText: next, understoodAs: 'Next regular visit at the normal rate' })))
      expect(ofType(reacted, 'ticket.dispatch_requested')).toEqual([])
      expect(jobCardTexts(reacted)).toEqual([])
      expect(ofType(reacted, 'ticket.updated').map((u) => u.reason)).toEqual([expect.stringContaining('hat keinen regulären Termin mehr')])

      // The next reconcile, on the live world and on the world rebuilt from the log, sends nobody and asks again.
      for (const world of [log.replayed(), log.world]) {
        const events = reconcilerApi.reconcile(world, deps)
        expect(ofType(events, 'ticket.dispatch_requested')).toEqual([])
        expect(jobCardTexts(events)).toEqual([])
        const asked = ofType(events, 'question.asked').filter((q) => q.subject.kind === 'contractor_cost')
        expect(asked).toHaveLength(1)
        expect(asked[0]?.subject).toEqual({ kind: 'contractor_cost', ticketId: question.ticketId, contractorId: KOWALCZYK, awaitingOffer: true })
        expect(asked[0]?.amount).toEqual({ amountMinor: 18_000, currency: 'EUR' })
        // No regular slot to offer any more: only "now with the fee" or no.
        expect(asked[0]?.options).toEqual([expect.any(String), 'Ablehnen'])
        if (world === log.world) log.addAll(events)
      }
      expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])

      // A new preference still waits for the contractor's actual offer.
      const again = openQuestion(log.world, 'contractor_cost')
      const approved = store(log, deps, log.add(answer(again, { decision: 'approve', value: again.options?.[0] ?? '', answerText: again.options?.[0] ?? '', understoodAs: 'Now with the call-out fee' })))
      expect(ofType(approved, 'ticket.dispatch_requested')).toEqual([])
      expect(jobCardTexts(approved)).toEqual([])
    })
  }

  it('S01 Saturday: "next regular visit" books Monday at the normal rate, without the fee, and the rebuilt world dispatches nothing more', () => {
    const { deps, log } = s01()
    log.addAll(legacyRosterEvents(reconcilerApi.reconcile(log.world, deps)))
    const question = openQuestion(log.world, 'contractor_cost')
    const next = question.options?.[1] ?? ''
    const events = store(log, deps, log.add(answer(question, { decision: 'approve', value: next, answerText: next, understoodAs: next })))
    expect(ofType(events, 'ticket.dispatch_requested').map((d) => d.contractorId)).toEqual([KOWALCZYK])
    const [card] = jobCardTexts(events)
    expect(card).toContain('Termin: Mo., 30. Nov.')
    expect(card).not.toContain('Anfahrtspauschale')
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
    expect(reconcilerApi.reconcile(log.replayed(), deps)).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------------
// F2: the pin is QuestionSubject.contractorId, not the bundle key
// ---------------------------------------------------------------------------------------------------

describe('F2: an approval pins the contractor named in QuestionSubject.contractorId', () => {
  it('S01 Saturday: a call-out question stored before contractorId existed (contractor only in the bundle key) counts as unpinned: its approval sends nobody and leads to a new question naming Kowalczyk', () => {
    const { deps, log } = s01()
    const events = reconcilerApi.reconcile(log.world, deps).map((e): NewEvent => {
      const p = e.payload
      if (p.type !== 'question.asked' || p.subject.kind !== 'contractor_cost') return e
      return { ...e, payload: { ...p, subject: { kind: 'contractor_cost', ticketId: p.subject.ticketId }, bundleKey: `${p.bundleKey}|contractor:${ARBIO.kowalczyk}` } }
    })
    log.addAll(events)
    const legacy = openQuestion(log.world, 'contractor_cost')
    expect(legacy.subject).toEqual({ kind: 'contractor_cost', ticketId: legacy.ticketId })
    const reacted = store(log, deps, log.add(answer(legacy, { decision: 'approve', value: legacy.options?.[0] ?? '', answerText: legacy.options?.[0] ?? '', understoodAs: 'Now with the call-out fee' })))
    expect(ofType(reacted, 'ticket.dispatch_requested')).toEqual([])
    const next = reconcilerApi.reconcile(log.world, deps)
    log.addAll(next)
    expect(ofType(next, 'ticket.dispatch_requested')).toEqual([])
    const asked = ofType(next, 'question.asked').filter((q) => q.subject.kind === 'contractor_cost')
    expect(asked.map((q) => q.subject)).toEqual([{ kind: 'contractor_cost', ticketId: legacy.ticketId, contractorId: KOWALCZYK, awaitingOffer: true }])
    // The new question has the plain bundle key; it waits for an actual offer from Kowalczyk.
    expect(asked[0]?.bundleKey).not.toContain('|contractor:')
    const pinned = openQuestion(log.world, 'contractor_cost')
    const dispatched = store(log, deps, log.add(answer(pinned, { decision: 'approve', value: pinned.options?.[0] ?? '', answerText: pinned.options?.[0] ?? '', understoodAs: 'Now with the call-out fee' })))
    expect(ofType(dispatched, 'ticket.dispatch_requested')).toEqual([])
  })

  it('S01 Loft 31: an external-firm question without contractorId is not an approval of anyone: nobody is sent, the firm is asked about again', () => {
    const deps = testDeps()
    const log = new Log(deps)
    const caseId = openCase(log, deps, { caseId: 'case_radiator', reservationId: ARBIO.annaLoft31, playbookId: 'heating' })
    log.add({ type: 'facts.asserted', caseId, assertions: [{ key: 'heating.scope', value: 'unit', provenance: 'system', at: log.now() }], source: 'lookup' })
    confirmPlan(log, caseId, { 'heating.status': 'some_cold', 'heating.restored': false })
    log.addAll(
      reconcilerApi.reconcile(log.world, deps).map((e): NewEvent => {
        const p = e.payload
        if (p.type !== 'question.asked' || p.subject.kind !== 'external_contractor') return e
        return { ...e, payload: { ...p, subject: { kind: 'external_contractor', ticketId: p.subject.ticketId }, bundleKey: `${p.bundleKey}|contractor:${ARBIO.kowalczyk}` } }
      }),
    )
    const legacy = openQuestion(log.world, 'external_contractor')
    const reacted = store(log, deps, log.add(answer(legacy, { decision: 'approve', answerText: 'Ja', understoodAs: 'Approve Kowalczyk' })))
    expect(ofType(reacted, 'ticket.dispatch_requested')).toEqual([])
    const next = reconcilerApi.reconcile(log.world, deps)
    expect(ofType(next, 'ticket.dispatch_requested')).toEqual([])
    expect(ofType(next, 'question.asked').map((q) => q.subject)).toEqual([{ kind: 'external_contractor', ticketId: legacy.ticketId, contractorId: KOWALCZYK }])
  })
})

// ---------------------------------------------------------------------------------------------------
// F3: a building job names only building-level equipment
// ---------------------------------------------------------------------------------------------------

describe('F3: the brief of a merged building job carries no flat-specific equipment', () => {
  const NO_POWER = { 'electricity.extent': 'whole_flat', 'electricity.restored': false, 'access.mode': 'entry_consented' }
  /** Monday 30 Nov, 10:00 in Berlin. */
  const MONDAY = '2026-11-30T09:00:00.000Z'
  /** Loft 31: "next to the entrance"; Garden flat 02: "in the hallway". */
  const FLAT_LOCATIONS = /next to the entrance|in the hallway/

  function twoFlats(): { deps: TestDeps; log: Log; anna: CaseId; camille: CaseId } {
    const deps = testDeps(MONDAY)
    const log = new Log(deps)
    const anna = openCase(log, deps, { caseId: 'case_anna_power', reservationId: ARBIO.annaLoft31, playbookId: 'electricity' })
    confirmPlan(log, anna, NO_POWER)
    const camille = openCase(log, deps, { caseId: 'case_camille_power', reservationId: CAMILLE_GARDEN_FLAT_02, playbookId: 'electricity', language: 'fr' })
    confirmPlan(log, camille, NO_POWER)
    return { deps, log, anna, camille }
  }

  it('a flat job names its own fuse box', () => {
    const deps = testDeps(MONDAY)
    const log = new Log(deps)
    const anna = openCase(log, deps, { caseId: 'case_anna_power', reservationId: ARBIO.annaLoft31, playbookId: 'electricity' })
    confirmPlan(log, anna, NO_POWER)
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const ticket = ticketByRule(log.world, 'electrician_whole_flat')
    expect(ticket.brief.equipment.map((e) => [e.key, e.value])).toContainEqual(['fusebox.location', 'next to the entrance'])
  })

  it('S01 back building: Loft 31 and Garden flat 02 without power; the building job names neither flat’s fuse box, on the ticket or on any job card', () => {
    const { deps, log } = twoFlats()
    const events = reconcilerApi.reconcile(log.world, deps)
    log.addAll(events)
    const [merged] = ofType(events, 'ticket.merged')
    const survivor = log.world.tickets[merged?.survivorTicketId ?? '']
    expect(survivor?.scope).toEqual({ level: 'building', buildingId: ARBIO.backBuilding })
    const keys = [...(survivor?.brief.equipment.map((e) => e.key) ?? []), ...(survivor?.brief.missingEquipment ?? [])]
    expect(keys).not.toContain('fusebox.location')
    expect(keys).not.toContain('electrical.description')
    expect(JSON.stringify(survivor?.brief)).not.toMatch(FLAT_LOCATIONS)
    const question = openQuestion(log.world, 'external_contractor', survivor?.id)
    const approved = store(log, deps, log.add(answer(question, { decision: 'approve', answerText: 'Ja', understoodAs: 'Approve ElektroBlitz' })))
    const cards = jobCardTexts([...events, ...approved])
    expect(cards.length).toBeGreaterThan(0)
    for (const card of cards) expect(card).not.toMatch(FLAT_LOCATIONS)
  })

  it('what one guest wrote in their own words (said while trying a step, their own description of the problem) stays on the flat job and never reaches the building job or its job cards', () => {
    const OBSERVATION = 'OBS-MARKER the box is behind the wardrobe in the bedroom, key under the blue mat'
    const OWN_WORDS = 'RAW-MARKER no power since my partner left for work'
    const MARKERS = /OBS-MARKER|RAW-MARKER|wardrobe|blue mat/
    const deps = testDeps(MONDAY)
    const log = new Log(deps)
    const anna = openCase(log, deps, { caseId: 'case_anna_power', reservationId: ARBIO.annaLoft31, playbookId: 'electricity' })
    log.add({ type: 'self_help.attempted', caseId: anna, stepId: 'check_fuse_box', attempt: 1, via: 'chat' })
    log.add({ type: 'self_help.result', caseId: anna, stepId: 'check_fuse_box', worked: false, observation: OBSERVATION, via: 'guest_report' })
    confirmPlan(log, anna, { ...NO_POWER, [RESERVED_FACTS.problem]: OWN_WORDS })
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    // The flat's own job keeps what the guest observed: the electrician for that flat needs it.
    const flat = ticketByRule(log.world, 'electrician_whole_flat')
    expect(flat.scope.level).not.toBe('building')
    expect(JSON.stringify(flat.brief.tried)).toContain('OBS-MARKER')

    const camille = openCase(log, deps, { caseId: 'case_camille_power', reservationId: CAMILLE_GARDEN_FLAT_02, playbookId: 'electricity', language: 'fr' })
    confirmPlan(log, camille, NO_POWER)
    const events = reconcilerApi.reconcile(log.world, deps)
    log.addAll(events)
    const [merged] = ofType(events, 'ticket.merged')
    const survivor = log.world.tickets[merged?.survivorTicketId ?? '']
    expect(survivor?.scope).toEqual({ level: 'building', buildingId: ARBIO.backBuilding })
    expect(JSON.stringify(survivor?.brief)).not.toMatch(MARKERS)
    // The step itself is still named, with its outcome.
    expect(survivor?.brief.tried.length).toBeGreaterThan(0)
    const question = openQuestion(log.world, 'external_contractor', survivor?.id)
    const approved = store(log, deps, log.add(answer(question, { decision: 'approve', answerText: 'Ja', understoodAs: 'Approve ElektroBlitz' })))
    const cards = jobCardTexts([...events, ...approved])
    expect(cards.length).toBeGreaterThan(0)
    for (const card of cards) expect(card).not.toMatch(MARKERS)
  })

  it('the work rule of the survivor is no longer in the playbook: the building brief is still rebuilt without flat equipment, access or pictures, with a neutral reason', () => {
    const { deps, log } = twoFlats()
    log.add({ type: 'guest.media_received', caseId: asId<CaseId>('case_anna_power'), mediaId: mediaId('media_fusebox_loft31'), kind: 'photo', origin: 'guest', mime: 'image/jpeg', bytes: 120_000, sha256: 'f1', capturedLive: true, label: 'fuse_box' })
    log.addAll(ticketPhase(log.world, deps))
    const flats = Object.values(log.world.tickets)
    expect(flats).toHaveLength(2)
    expect(flats[0]?.brief.equipment.map((e) => e.value)).toContain('next to the entrance')
    // A newer playbook version retired the rule both flat tickets came from.
    const retired: WorldState = {
      ...log.world,
      tickets: Object.fromEntries(Object.entries(log.world.tickets).map(([id, t]) => [id, { ...t, derivedFrom: { ...t.derivedFrom, workRuleId: 'retired_electrician_rule' } }])),
    }
    const events = incidentPhase(retired, deps)
    const [merged] = ofType(events, 'ticket.merged')
    expect(merged).toBeDefined()
    const update = ofType(events, 'ticket.updated').find((u) => u.ticketId === merged?.survivorTicketId && u.changes.brief !== undefined)
    expect(update).toBeDefined()
    const brief = update?.changes.brief
    expect(brief?.access).toEqual({ mode: 'unknown' })
    expect(brief?.evidence).toEqual([])
    expect(JSON.stringify(brief)).not.toMatch(FLAT_LOCATIONS)
    expect(update?.reason).toBe('Der Auftrag gilt jetzt für das ganze Haus: Zugang, Bilder und Ausstattung einzelner Wohnungen sind nicht mehr darauf.')
  })
})

// ---------------------------------------------------------------------------------------------------
// F4: a new occurrence is the fault itself again, and a new repair never takes in an earlier guest
// ---------------------------------------------------------------------------------------------------

describe('F4: only a renewed confirmation of the fault is a new occurrence', () => {
  const NO_POWER = { 'electricity.extent': 'whole_flat', 'electricity.restored': false }
  const SUNDAY = '2026-11-29T09:00:00.000Z'

  function done(log: Log, ticket: TicketState, message: string): void {
    log.add({ type: 'ticket.work_reported', ticketId: ticket.id, contractorId: ELEKTRO_BLITZ, outcome: 'done', details: { workDone: 'FI-Schalter getauscht' }, sourceMessageId: asId<MessageId>(message), confidence: 0.9 })
    expect(log.world.tickets[ticket.id]?.status).toBe('done_unconfirmed')
  }

  function created(events: readonly NewEvent[]): PayloadOf<'ticket.created'>[] {
    return ofType(events, 'ticket.created').filter((t) => t.derivedFrom.workRuleId === 'electrician_whole_flat')
  }

  it('Loft 31 over three report generations with distinct guests: a household fact creates nothing; each renewed outage gets a new job linked only to the guest who confirmed it', () => {
    const deps = testDeps(SUNDAY)
    const log = new Log(deps)
    const nextGuest = deps.directory.listReservationsForUnit(asId(ARBIO.loft31)).find((r) => r.id !== ARBIO.annaLoft31)
    if (nextGuest === undefined) throw new Error('Loft 31 has only one reservation')

    // Generation 1: Anna, no power. Reported done.
    const anna = openCase(log, deps, { caseId: 'case_anna_power', reservationId: ARBIO.annaLoft31, playbookId: 'electricity' })
    confirmPlan(log, anna, NO_POWER)
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const first = ticketByRule(log.world, 'electrician_whole_flat')
    expect(first.caseIds).toEqual([anna])
    done(log, first, 'msg_done_1')

    // Later: Anna confirms only that there is no small child. Not the fault: no new job, nobody redispatched.
    log.advance(60)
    confirmPlan(log, anna, { 'household.small_child': false })
    const household = reconcilerApi.reconcile(log.world, deps)
    expect(created(household)).toEqual([])
    expect(ofType(household, 'ticket.dispatch_requested')).toEqual([])
    expect(ofType(household, 'question.asked')).toEqual([])
    // At most the done ticket's brief notes the new detail; nothing is sent to anyone.
    expect(household.map((e) => e.payload.type)).toEqual(household.length === 0 ? [] : ['ticket.updated'])
    expect(ofType(household, 'outbound.requested')).toEqual([])
    log.addAll(household)

    // A single detail of the fault without the outage itself ("the power is back off?" not confirmed) is not one either.
    confirmPlan(log, anna, { 'electricity.extent': 'whole_flat' })
    expect(created(reconcilerApi.reconcile(log.world, deps))).toEqual([])

    // Generation 2: a day later the next guest of Loft 31 reports no power. A new job for her case only.
    log.advance(24 * 60)
    const ben = openCase(log, deps, { caseId: 'case_next_guest_power', reservationId: nextGuest.id, playbookId: 'electricity' })
    confirmPlan(log, ben, NO_POWER)
    const second = reconcilerApi.reconcile(log.world, deps)
    log.addAll(second)
    const [secondTicket] = created(second)
    expect(created(second)).toHaveLength(1)
    expect(secondTicket?.caseIds).toEqual([ben])
    expect(log.world.tickets[first.id]?.caseIds).toEqual([anna])
    expect(log.world.tickets[first.id]?.status).toBe('done_unconfirmed')
    expect(Object.values(log.world.tickets).filter((t) => t.caseIds.includes(anna)).map((t) => t.id)).toEqual([first.id])
    const secondId = secondTicket?.ticketId ?? ''
    const reconciled = log.world.tickets[secondId]
    if (reconciled === undefined) throw new Error('second ticket missing')
    done(log, reconciled, 'msg_done_2')

    // Anna's household fact again, and the next guest's household fact: still nothing.
    log.advance(60)
    confirmPlan(log, anna, { 'household.small_child': false })
    confirmPlan(log, ben, { 'household.small_child': false })
    const householdAgain = reconcilerApi.reconcile(log.world, deps)
    expect(created(householdAgain)).toEqual([])
    expect(ofType(householdAgain, 'ticket.dispatch_requested')).toEqual([])
    expect(ofType(householdAgain, 'outbound.requested')).toEqual([])
    expect(new Set(householdAgain.map((e) => e.payload.type))).toEqual(new Set(householdAgain.length === 0 ? [] : ['ticket.updated']))
    log.addAll(householdAgain)

    // Generation 3: the next guest confirms the outage again. A third job, again only for her.
    log.advance(24 * 60)
    confirmPlan(log, ben, NO_POWER)
    const third = reconcilerApi.reconcile(log.world, deps)
    log.addAll(third)
    expect(created(third).map((t) => t.caseIds)).toEqual([[ben]])
    expect(ofType(third, 'ticket.updated').filter((u) => u.reason.includes('erneut gemeldet')).map((u) => u.ticketId)).toEqual([secondId])
    expect(log.world.tickets[first.id]?.caseIds).toEqual([anna])
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  })

  it('Loft 31: after the done report a new guest of the flat confirms no power: the new job holds only her case, the earlier guest stays with the done job', () => {
    const deps = testDeps(SUNDAY)
    const log = new Log(deps)
    const nextGuest = deps.directory.listReservationsForUnit(asId(ARBIO.loft31)).find((r) => r.id !== ARBIO.annaLoft31)
    if (nextGuest === undefined) throw new Error('Loft 31 has only one reservation')
    const anna = openCase(log, deps, { caseId: 'case_anna_power', reservationId: ARBIO.annaLoft31, playbookId: 'electricity' })
    confirmPlan(log, anna, NO_POWER)
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const first = ticketByRule(log.world, 'electrician_whole_flat')
    done(log, first, 'msg_done_1')
    log.advance(24 * 60)
    const other = openCase(log, deps, { caseId: 'case_next_guest_power', reservationId: nextGuest.id, playbookId: 'electricity' })
    confirmPlan(log, other, NO_POWER)
    const events = reconcilerApi.reconcile(log.world, deps)
    log.addAll(events)
    expect(created(events).map((t) => t.caseIds)).toEqual([[other]])
    expect(ofType(events, 'ticket.merged')).toEqual([])
    expect(log.world.tickets[first.id]?.caseIds).toEqual([anna])
    // The done job was not passed over for its own guest: it gets no "reported again" note.
    expect(ofType(events, 'ticket.updated').filter((u) => u.ticketId === first.id)).toEqual([])
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  })

  it('S01: the guest of the done repair whose case was resolved is not linked to a new repair reported by another guest of the flat', () => {
    const { deps, log, caseId } = s01()
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const first = ticketByRule(log.world, 'repair_boiler_urgent')
    log.add({ type: 'ticket.work_reported', ticketId: first.id, contractorId: KOWALCZYK, outcome: 'done', details: { workDone: 'Zündelektrode gereinigt' }, sourceMessageId: asId<MessageId>('msg_done'), confidence: 0.9 })
    log.add({ type: 'resolution.reported', caseId, worked: true })
    log.add({ type: 'case.resolved', caseId, confirmedBy: 'guest' })
    log.advance(24 * 60)
    const nextGuest = deps.directory.listReservationsForUnit(asId(ARBIO.loft31)).find((r) => r.id !== ARBIO.annaLoft31)
    if (nextGuest === undefined) throw new Error('Loft 31 has only one reservation')
    const other = openCase(log, deps, { caseId: 'case_next_guest_boiler', reservationId: nextGuest.id, playbookId: 'heating' })
    log.add({ type: 'facts.asserted', caseId: other, assertions: [{ key: 'heating.scope', value: 'unit', provenance: 'system', at: log.now() }], source: 'lookup' })
    confirmPlan(log, other, S01_FACTS)
    const events = reconcilerApi.reconcile(log.world, deps)
    for (const t of ofType(events, 'ticket.created')) expect(t.caseIds).not.toContain(caseId)
    expect(ofType(events, 'ticket.created').filter((t) => t.derivedFrom.workRuleId === 'repair_boiler_urgent').map((t) => t.caseIds)).toEqual([[other]])
  })
})

// ---------------------------------------------------------------------------------------------------
// F5: no dashes as punctuation in what people read
// ---------------------------------------------------------------------------------------------------

/** An en or em dash, or a hyphen between words; a "- " at the start of a line is a list bullet. */
const DASH_PUNCTUATION = /[–—]|[^\s] +- +\S/

/** Every text of the events that a guest, a staff member or a craftsman reads. */
function readableTexts(events: readonly NewEvent[]): string[] {
  return events.flatMap((e) => {
    const p = e.payload
    switch (p.type) {
      case 'ticket.created':
        return [p.title, p.guestLabel, ...p.brief.problem, ...p.brief.tried.map((t) => t.step), ...p.brief.likelyParts, ...p.brief.evidence.map((x) => x.label)]
      case 'ticket.updated':
        return [p.reason, p.changes.title ?? '', p.changes.guestLabel ?? '']
      case 'question.asked':
        return [p.text, p.why, p.proposal?.answer ?? '', p.proposal?.basis ?? '', ...(p.options ?? [])]
      case 'outbound.requested':
        return 'text' in p.content && typeof p.content.text === 'string' ? [p.content.text] : []
      default:
        return []
    }
  })
}

describe('F5: ticket titles and texts for guests, staff and craftsmen contain no dashes', () => {
  it('undash turns a dash between words into a colon (then semicolons), a dash in a range into a hyphen, and leaves hyphenated words', () => {
    expect(undash('No heating – check and repair')).toBe('No heating: check and repair')
    expect(undash('Kein Strom – Fehler finden – beheben')).toBe('Kein Strom: Fehler finden; beheben')
    expect(undash('Tür: klemmt — Schloss tauschen')).toBe('Tür: klemmt; Schloss tauschen')
    expect(undash('a - b')).toBe('a: b')
    expect(undash('10–12 Uhr')).toBe('10-12 Uhr')
    expect(undash('FI-Schalter, E-Mail')).toBe('FI-Schalter, E-Mail')
  })

  it('a visit window reads "07:00 bis 16:00" / "07:00 to 16:00"', () => {
    const window = { from: isoTime(new Date('2026-11-30T06:00:00.000Z')), to: isoTime(new Date('2026-11-30T15:00:00.000Z')) }
    expect(formatWindow(window, 'Europe/Berlin', 'de')).toBe('Mo., 30. Nov., 07:00 bis 16:00')
    expect(formatWindow(window, 'Europe/Berlin', 'en')).not.toMatch(DASH_PUNCTUATION)
  })

  it('S01 Saturday through to Monday: titles, briefs, questions, reasons and job cards read without dashes', () => {
    const { deps, log } = s01()
    const all: NewEvent[] = []
    const run = (events: NewEvent[]): NewEvent[] => {
      all.push(...events)
      log.addAll(events)
      return events
    }
    run(legacyRosterEvents(reconcilerApi.reconcile(log.world, deps)))
    const question = openQuestion(log.world, 'contractor_cost')
    const next = question.options?.[1] ?? ''
    const selected = log.add(answer(question, { decision: 'approve', value: next, answerText: next, understoodAs: next }))
    run(reconcilerApi.react(log.world, selected, deps))
    // The boiler repair for Kowalczyk, and the extra heater for the colleague on call.
    expect(jobCardTexts(all)).toHaveLength(2)
    const texts = readableTexts(all).filter((t) => t !== '')
    expect(texts.length).toBeGreaterThan(5)
    for (const text of texts) expect(text, text).not.toMatch(DASH_PUNCTUATION)
  })

  it('S01 back building on Monday: the merged electricity job, its question and its job card read without dashes', () => {
    const deps = testDeps('2026-11-30T09:00:00.000Z')
    const log = new Log(deps)
    const anna = openCase(log, deps, { caseId: 'case_anna_power', reservationId: ARBIO.annaLoft31, playbookId: 'electricity' })
    confirmPlan(log, anna, { 'electricity.extent': 'whole_flat', 'electricity.restored': false })
    const camille = openCase(log, deps, { caseId: 'case_camille_power', reservationId: CAMILLE_GARDEN_FLAT_02, playbookId: 'electricity', language: 'fr' })
    confirmPlan(log, camille, { 'electricity.extent': 'whole_flat', 'electricity.restored': false })
    const events = reconcilerApi.reconcile(log.world, deps)
    log.addAll(events)
    const question = openQuestion(log.world, 'external_contractor')
    const selected = log.add(answer(question, { decision: 'approve', answerText: 'Ja', understoodAs: 'Freigeben' }))
    const approved = reconcilerApi.react(log.world, selected, deps)
    const texts = readableTexts([...events, ...approved]).filter((t) => t !== '')
    expect(jobCardTexts(approved)).toHaveLength(1)
    for (const text of texts) expect(text, text).not.toMatch(DASH_PUNCTUATION)
  })
})
