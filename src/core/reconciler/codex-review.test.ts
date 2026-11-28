import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { Contractor, ContractorId, EventEnvelope, MessageId, NewEvent, PayloadOf, QuestionAnswered, QuestionState, ReservationId, StaffId, TicketState, WeeklyHours } from '@core/contracts'
import { reconcilerApi } from './index'
import { firstWorkingWindow, localToUtc, workingIntervals } from './time'
import { ARBIO, Log, S01_FACTS, confirmPlan, mediaId, openCase, s01, testDeps, type TestDeps } from './test-support'

/** Regression tests for the defects of the Codex review of the reconciler (R1 to R4). */

function ofType<T extends NewEvent['payload']['type']>(events: readonly NewEvent[], type: T): PayloadOf<T>[] {
  return events.map((e) => e.payload).filter((p): p is PayloadOf<T> => p.type === type)
}

const STAFF = asId<StaffId>('staff_sophie')
const KOWALCZYK = asId<ContractorId>(ARBIO.kowalczyk)

function store(log: Log, deps: TestDeps, envelope: EventEnvelope): NewEvent[] {
  const events = reconcilerApi.react(log.world, envelope, deps)
  log.addAll(events)
  return events
}

function answer(question: QuestionState, fields: Partial<QuestionAnswered>): QuestionAnswered {
  return { type: 'question.answered', questionId: question.id, staffId: STAFF, via: 'tap', answerText: '', understoodAs: '', store: { as: 'none', scope: { level: 'case' } }, ...fields }
}

function ticketByRule(log: Log, ruleId: string): TicketState {
  const ticket = Object.values(log.world.tickets).find((t) => t.derivedFrom.workRuleId === ruleId && t.status !== 'closed')
  if (ticket === undefined) throw new Error(`no open ticket for ${ruleId}`)
  return ticket
}

function jobCards(events: readonly NewEvent[], ticketId: string): { text: string; mediaIds: readonly string[] }[] {
  return ofType(events, 'outbound.requested').flatMap((o) => (o.content.kind === 'job_card' && o.content.ticketId === ticketId ? [{ text: o.content.text, mediaIds: o.content.mediaIds }] : []))
}

describe('R1: a merged building ticket carries nothing of one flat on its first dispatch', () => {
  const NO_POWER = { 'electricity.extent': 'whole_flat', 'electricity.restored': false, 'access.mode': 'entry_consented' }
  const CAMILLE_GARDEN_FLAT_02 = asId<ReservationId>('rsv-02979f46a940')
  /** Monday 30 Nov, 10:00 in Berlin: ElektroBlitz works. */
  const MONDAY = '2026-11-30T09:00:00.000Z'

  it('S01 back building on Monday: two flats without power become one building job; no job card of it has a flat photo or a guest’s entry consent', () => {
    const deps = testDeps(MONDAY)
    const log = new Log(deps)
    const anna = openCase(log, deps, { caseId: 'case_anna_power', reservationId: ARBIO.annaLoft31, playbookId: 'electricity' })
    log.add({ type: 'guest.media_received', caseId: anna, mediaId: mediaId('media_fusebox_loft31'), kind: 'photo', origin: 'guest', mime: 'image/jpeg', bytes: 120_000, sha256: 'f1', capturedLive: true, label: 'fuse_box' })
    confirmPlan(log, anna, NO_POWER)
    const camille = openCase(log, deps, { caseId: 'case_camille_power', reservationId: CAMILLE_GARDEN_FLAT_02, playbookId: 'electricity', language: 'fr' })
    confirmPlan(log, camille, NO_POWER)

    const events = reconcilerApi.reconcile(log.world, deps)
    log.addAll(events)
    const [merged] = ofType(events, 'ticket.merged')
    expect(merged).toBeDefined()
    const survivorId = merged?.survivorTicketId ?? ''
    // The building brief comes with the merge, before anything is dispatched in this pass.
    const types = events.map((e) => e.payload.type)
    const mergeAt = types.indexOf('ticket.merged')
    expect(types[mergeAt + 1]).toBe('ticket.updated')
    const firstDispatch = events.findIndex((e) => e.payload.type === 'ticket.dispatch_requested' && e.payload.ticketId === survivorId)
    if (firstDispatch !== -1) expect(firstDispatch).toBeGreaterThan(mergeAt + 1)

    // ElektroBlitz is an external firm: the back office approves, and the job card goes out.
    const question = Object.values(log.world.questions).find((q) => q.subject.kind === 'external_contractor' && q.status === 'open')
    expect(question?.ticketId).toBe(survivorId)
    if (question === undefined) return
    const approved = store(log, deps, log.add(answer(question, { decision: 'approve', answerText: 'Ja', understoodAs: 'Approve ElektroBlitz' })))
    const after = reconcilerApi.reconcile(log.world, deps)
    log.addAll(after)
    const cards = jobCards([...events, ...approved, ...after], survivorId)
    expect(cards.length).toBeGreaterThan(0)
    for (const card of cards) {
      expect(card.mediaIds).toEqual([])
      // German: the building's operating language. No "you may go in" of one guest, no pictures line.
      expect(card.text).toContain('Zugang: ')
      expect(card.text).not.toMatch(/Gast hat das Betreten erlaubt|Gast ist anwesend/)
      expect(card.text).not.toMatch(/Bilder|Foto/)
    }
    const survivor = log.world.tickets[survivorId]
    expect(survivor?.scope).toEqual({ level: 'building', buildingId: ARBIO.backBuilding })
    expect(survivor?.brief.access).toEqual({ mode: 'unknown' })
    expect(survivor?.brief.evidence).toEqual([])
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  })
})

function openQuestion(log: Log, kind: QuestionState['subject']['kind'], ticketId?: string): QuestionState {
  const question = Object.values(log.world.questions).find((q) => q.subject.kind === kind && q.status === 'open' && (ticketId === undefined || q.ticketId === ticketId))
  if (question === undefined) throw new Error(`no open ${kind} question`)
  return question
}

describe('R2: work reported done is not reused for a new occurrence', () => {
  it('S01: Kowalczyk reports the boiler done, the guest confirms nothing; a day later she confirms F.28 again: a new repair ticket with a fresh due time is dispatched', () => {
    const { deps, log, caseId } = s01()
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const first = ticketByRule(log, 'repair_boiler_urgent')
    const callOut = openQuestion(log, 'contractor_cost', first.id)
    store(log, deps, log.add(answer(callOut, { decision: 'approve', answerText: callOut.options?.[0] ?? '', understoodAs: 'Approve the call-out now' })))
    log.add({ type: 'ticket.dispatched', ticketId: first.id, contractorId: KOWALCZYK, channelMessageId: 'wamid.1' })
    log.add({ type: 'ticket.work_reported', ticketId: first.id, contractorId: KOWALCZYK, outcome: 'done', details: { workDone: 'Zündelektrode gereinigt' }, sourceMessageId: asId<MessageId>('msg_done'), confidence: 0.9 })
    expect(log.world.tickets[first.id]?.status).toBe('done_unconfirmed')
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])

    // Sunday: the boiler shows F.28 again and the guest confirms it on a new plan card.
    log.advance(24 * 60)
    confirmPlan(log, caseId, S01_FACTS, { presence: 'guest_present' })
    const events = reconcilerApi.reconcile(log.world, deps)
    log.addAll(events)
    const created = ofType(events, 'ticket.created').filter((t) => t.derivedFrom.workRuleId === 'repair_boiler_urgent')
    expect(created).toHaveLength(1)
    const second = created[0]
    if (second === undefined) return
    expect(second.ticketId).not.toBe(first.id)
    expect(second.caseIds).toEqual([caseId])
    expect(second.dueBy).toBe(log.now())
    // The done ticket says why it is not reused, and keeps waiting for the guest's confirmation of its own work.
    const note = ofType(events, 'ticket.updated').find((u) => u.ticketId === first.id)
    expect(note?.reason).toMatch(/erneut gemeldet/)
    expect(log.world.tickets[first.id]?.status).toBe('done_unconfirmed')
    // Sunday: Kowalczyk only with the call-out fee, asked anew for the new ticket; approved, he gets the new job.
    const again = openQuestion(log, 'contractor_cost', second.ticketId)
    const dispatched = store(log, deps, log.add(answer(again, { decision: 'approve', answerText: again.options?.[0] ?? '', understoodAs: 'Approve the call-out now' })))
    expect(ofType(dispatched, 'ticket.dispatch_requested')).toEqual([expect.objectContaining({ ticketId: second.ticketId, contractorId: KOWALCZYK })])
    expect(jobCards(dispatched, second.ticketId)).toHaveLength(1)
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  })

  it('S01 back building: the building job for two flats without power is reported done; a day later both guests confirm the outage again: a new building job, not the done one, goes out', () => {
    const NO_POWER = { 'electricity.extent': 'whole_flat', 'electricity.restored': false }
    const deps = testDeps('2026-11-29T09:00:00.000Z')
    const log = new Log(deps)
    const anna = openCase(log, deps, { caseId: 'case_anna_power', reservationId: ARBIO.annaLoft31, playbookId: 'electricity' })
    confirmPlan(log, anna, NO_POWER)
    const camille = openCase(log, deps, { caseId: 'case_camille_power', reservationId: asId<ReservationId>('rsv-02979f46a940'), playbookId: 'electricity', language: 'fr' })
    confirmPlan(log, camille, NO_POWER)
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const done = ticketByRule(log, 'electrician_whole_flat')
    expect(done.scope.level).toBe('building')
    const elektroBlitz = asId<ContractorId>(ARBIO.elektroBlitz)
    log.add({ type: 'ticket.work_reported', ticketId: done.id, contractorId: elektroBlitz, outcome: 'done', details: { workDone: 'FI-Schalter getauscht' }, sourceMessageId: asId<MessageId>('msg_done'), confidence: 0.9 })
    expect(log.world.tickets[done.id]?.status).toBe('done_unconfirmed')

    // Monday: the power is gone again in both flats.
    log.advance(24 * 60)
    confirmPlan(log, anna, NO_POWER)
    confirmPlan(log, camille, NO_POWER)
    const events = reconcilerApi.reconcile(log.world, deps)
    log.addAll(events)
    const merged = ofType(events, 'ticket.merged')
    expect(merged).toHaveLength(1)
    expect(merged[0]?.survivorTicketId).not.toBe(done.id)
    expect(merged[0]?.mergedTicketIds).not.toContain(done.id)
    const fresh = log.world.tickets[merged[0]?.survivorTicketId ?? '']
    expect(fresh?.scope).toEqual({ level: 'building', buildingId: ARBIO.backBuilding })
    expect(fresh?.dueBy).toBe(log.now())
    expect(log.world.tickets[done.id]?.status).toBe('done_unconfirmed')
    // ElektroBlitz is an external firm: approved, he gets the new building job.
    const question = openQuestion(log, 'external_contractor', fresh?.id)
    const dispatched = store(log, deps, log.add(answer(question, { decision: 'approve', answerText: 'Ja', understoodAs: 'Approve ElektroBlitz' })))
    expect(ofType(dispatched, 'ticket.dispatch_requested')).toEqual([expect.objectContaining({ ticketId: fresh?.id, contractorId: elektroBlitz })])
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  })

  it('S01: without anything new from the guest, the ticket reported done stays the one ticket for the work', () => {
    const { deps, log } = s01()
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const first = ticketByRule(log, 'repair_boiler_urgent')
    log.add({ type: 'ticket.work_reported', ticketId: first.id, contractorId: KOWALCZYK, outcome: 'done', details: { workDone: 'Zündelektrode gereinigt' }, sourceMessageId: asId<MessageId>('msg_done'), confidence: 0.9 })
    log.advance(24 * 60)
    const events = reconcilerApi.reconcile(log.world, deps)
    expect(ofType(events, 'ticket.created')).toEqual([])
  })
})

/** The live directory with contractors added or changed after a question was asked (the situation changed). */
function changingContractors(deps: TestDeps): { add: (c: Contractor) => void; change: (id: string, change: Partial<Contractor>) => void } {
  const extra: Contractor[] = []
  const changed = new Map<string, Partial<Contractor>>()
  const original = deps.directory
  const view = (c: Contractor): Contractor => ({ ...c, ...(changed.get(c.id) ?? {}) })
  deps.directory = new Proxy(original, {
    get(target, prop, receiver) {
      if (prop === 'listContractors') {
        return (filter?: Parameters<typeof original.listContractors>[0]) => {
          const listed = original.listContractors(filter)
          return [...listed, ...(listed.some((c) => c.id === ARBIO.kowalczyk) ? extra : [])].map(view)
        }
      }
      if (prop === 'getContractor') {
        return (id: ContractorId) => {
          const found = original.getContractor(id) ?? extra.find((c) => c.id === id)
          return found === undefined ? undefined : view(found)
        }
      }
      const value: unknown = Reflect.get(target, prop, receiver)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
  return { add: (c) => extra.push(c), change: (id, change) => changed.set(id, change) }
}

function kowalczyk(deps: TestDeps): Contractor {
  const found = deps.directory.getContractor(KOWALCZYK)
  if (found === undefined) throw new Error('Kowalczyk is not in the directory')
  return found
}

describe('R3: an approval dispatches exactly the contractor and the amount it named', () => {
  it('S01 Saturday: approving Kowalczyk’s weekend call-out sends Kowalczyk, with the approved 180 EUR fee on the job card', () => {
    const { deps, log } = s01()
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const question = openQuestion(log, 'contractor_cost')
    expect(question.amount).toEqual({ amountMinor: 18_000, currency: 'EUR' })
    const events = store(log, deps, log.add(answer(question, { decision: 'approve', answerText: question.options?.[0] ?? '', understoodAs: 'Now with the call-out fee' })))
    expect(ofType(events, 'ticket.dispatch_requested').map((d) => d.contractorId)).toEqual([KOWALCZYK])
    const ticketId = question.ticketId ?? ''
    const [card] = jobCards(events, ticketId)
    expect(card?.text).toContain('Anfahrtspauschale freigegeben: 180,00 EUR')
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  })

  it('S01 Saturday: another emergency service comes up before the answer; the approval of Kowalczyk sends Kowalczyk at 180 EUR, not the other one', () => {
    const { deps, log } = s01()
    const directory = changingContractors(deps)
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const question = openQuestion(log, 'contractor_cost')
    // In-house and therefore first in line now, with a higher fee.
    directory.add({
      ...kowalczyk(deps),
      id: asId<ContractorId>('ctr_notdienst_nord'),
      name: 'Heizungsnotdienst Nord',
      external: false,
      afterHours: { available: true, callOutFee: { amountMinor: 25_000, currency: 'EUR' } },
    })
    expect(reconcilerApi.pickContractor(log.world, ticketByRule(log, 'repair_boiler_urgent'), deps).contractor?.name).toBe('Heizungsnotdienst Nord')
    const events = store(log, deps, log.add(answer(question, { decision: 'approve', answerText: question.options?.[0] ?? '', understoodAs: 'Now with the call-out fee' })))
    expect(ofType(events, 'ticket.dispatch_requested').map((d) => d.contractorId)).toEqual([KOWALCZYK])
    expect(jobCards(events, question.ticketId ?? '')[0]?.text).toContain('Anfahrtspauschale freigegeben: 180,00 EUR')
    expect(reconcilerApi.reconcile(log.world, deps)).toEqual([])
  })

  it('S01 Saturday: Kowalczyk declines by phone before the answer; the other emergency service is not sent on his approval, the back office is asked about it at its own fee', () => {
    const { deps, log } = s01()
    const directory = changingContractors(deps)
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const question = openQuestion(log, 'contractor_cost')
    const ticketId = question.ticketId ?? ''
    const other: Contractor = {
      ...kowalczyk(deps),
      id: asId<ContractorId>('ctr_notdienst_nord'),
      name: 'Heizungsnotdienst Nord',
      afterHours: { available: true, callOutFee: { amountMinor: 25_000, currency: 'EUR' } },
    }
    directory.add(other)
    log.add({ type: 'ticket.declined', ticketId: asId(ticketId), contractorId: KOWALCZYK, reason: 'no time' })
    const events = store(log, deps, log.add(answer(question, { decision: 'approve', answerText: question.options?.[0] ?? '', understoodAs: 'Now with the call-out fee' })))
    expect(ofType(events, 'ticket.dispatch_requested')).toEqual([])
    expect(ofType(events, 'outbound.requested')).toEqual([])
    expect(ofType(events, 'ticket.updated').map((u) => u.reason)).toEqual([expect.stringContaining('Die Freigabe galt für Haustechnik Kowalczyk (180,00 EUR)')])
    const next = reconcilerApi.reconcile(log.world, deps)
    log.addAll(next)
    expect(ofType(next, 'ticket.dispatch_requested')).toEqual([])
    const asked = ofType(next, 'question.asked').filter((q) => q.subject.kind === 'contractor_cost')
    expect(asked).toHaveLength(1)
    expect(asked[0]?.text).toContain('Heizungsnotdienst Nord')
    expect(asked[0]?.amount).toEqual({ amountMinor: 25_000, currency: 'EUR' })
    // Approved in turn, the new question sends the contractor it named, at its amount.
    const again = openQuestion(log, 'contractor_cost')
    const dispatched = store(log, deps, log.add(answer(again, { decision: 'approve', answerText: again.options?.[0] ?? '', understoodAs: 'Now with the call-out fee' })))
    expect(ofType(dispatched, 'ticket.dispatch_requested').map((d) => d.contractorId)).toEqual([other.id])
    expect(jobCards(dispatched, ticketId)[0]?.text).toContain('Anfahrtspauschale freigegeben: 250,00 EUR')
  })

  it('S01 Saturday: Kowalczyk’s call-out fee changes before the answer; nobody is sent at the old amount, the back office is asked again', () => {
    const { deps, log } = s01()
    const directory = changingContractors(deps)
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const question = openQuestion(log, 'contractor_cost')
    directory.change(ARBIO.kowalczyk, { afterHours: { available: true, callOutFee: { amountMinor: 22_000, currency: 'EUR' } } })
    const events = store(log, deps, log.add(answer(question, { decision: 'approve', answerText: question.options?.[0] ?? '', understoodAs: 'Now with the call-out fee' })))
    expect(ofType(events, 'ticket.dispatch_requested')).toEqual([])
    const next = reconcilerApi.reconcile(log.world, deps)
    log.addAll(next)
    const asked = ofType(next, 'question.asked').filter((q) => q.subject.kind === 'contractor_cost')
    expect(asked.map((q) => q.amount)).toEqual([{ amountMinor: 22_000, currency: 'EUR' }])
    expect(ofType(next, 'ticket.dispatch_requested')).toEqual([])
  })

  it('S01 Loft 31: approving the external firm Kowalczyk sends Kowalczyk, not another firm that became available meanwhile', () => {
    const deps = testDeps()
    const directory = changingContractors(deps)
    const log = new Log(deps)
    const caseId = openCase(log, deps, { caseId: 'case_radiator', reservationId: ARBIO.annaLoft31, playbookId: 'heating' })
    log.add({ type: 'facts.asserted', caseId, assertions: [{ key: 'heating.scope', value: 'unit', provenance: 'system', at: log.now() }], source: 'lookup' })
    confirmPlan(log, caseId, { 'heating.status': 'some_cold', 'heating.restored': false })
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const question = openQuestion(log, 'external_contractor')
    expect(question.text).toContain('Haustechnik Kowalczyk')
    directory.add({ ...kowalczyk(deps), id: asId<ContractorId>('ctr_aaa_heizung'), name: 'AAA Heizung' })
    const events = store(log, deps, log.add(answer(question, { decision: 'approve', answerText: 'Ja', understoodAs: 'Approve Kowalczyk' })))
    expect(ofType(events, 'ticket.dispatch_requested').map((d) => d.contractorId)).toEqual([KOWALCZYK])
  })

  it('S01 Loft 31: the approved external firm declined meanwhile: nobody else is sent on that approval, the next firm is asked about', () => {
    const deps = testDeps()
    const directory = changingContractors(deps)
    const log = new Log(deps)
    const caseId = openCase(log, deps, { caseId: 'case_radiator', reservationId: ARBIO.annaLoft31, playbookId: 'heating' })
    log.add({ type: 'facts.asserted', caseId, assertions: [{ key: 'heating.scope', value: 'unit', provenance: 'system', at: log.now() }], source: 'lookup' })
    confirmPlan(log, caseId, { 'heating.status': 'some_cold', 'heating.restored': false })
    log.addAll(reconcilerApi.reconcile(log.world, deps))
    const question = openQuestion(log, 'external_contractor')
    // Kowalczyk turns the job down by phone meanwhile; another external firm could come in time.
    directory.add({ ...kowalczyk(deps), id: asId<ContractorId>('ctr_zett_heizung'), name: 'Zett Heizung' })
    log.add({ type: 'ticket.declined', ticketId: asId(question.ticketId ?? ''), contractorId: KOWALCZYK, reason: 'no time' })
    const events = store(log, deps, log.add(answer(question, { decision: 'approve', answerText: 'Ja', understoodAs: 'Approve Kowalczyk' })))
    expect(ofType(events, 'ticket.dispatch_requested')).toEqual([])
    const next = reconcilerApi.reconcile(log.world, deps)
    expect(ofType(next, 'ticket.dispatch_requested')).toEqual([])
    expect(ofType(next, 'question.asked').filter((q) => q.subject.kind === 'external_contractor').map((q) => q.text)).toEqual([expect.stringContaining('Zett Heizung')])
  })
})

describe('R4: working hours never give a reversed range across daylight saving time', () => {
  const BERLIN = 'Europe/Berlin'
  /** Sunday 28 Mar 2027: 02:00 to 03:00 does not exist in Berlin. Sunday 31 Oct 2027: 02:00 to 03:00 happens twice. */
  const SPRING = { year: 2027, month: 3, day: 28 }
  const AUTUMN = { year: 2027, month: 10, day: 31 }

  it('a local time in the spring gap maps to the moment the clocks jump, never after a later local time', () => {
    const at = (minutes: number): number => localToUtc(SPRING.year, SPRING.month, SPRING.day, minutes, BERLIN)
    expect(new Date(at(150)).toISOString()).toBe('2027-03-28T01:00:00.000Z')
    expect(new Date(at(180)).toISOString()).toBe('2027-03-28T01:00:00.000Z')
    expect(new Date(at(119)).toISOString()).toBe('2027-03-28T00:59:00.000Z')
    expect(new Date(at(181)).toISOString()).toBe('2027-03-28T01:01:00.000Z')
  })

  it('local times are mapped in order through the spring gap and the autumn overlap', () => {
    for (const day of [SPRING, AUTUMN]) {
      let previous = -Infinity
      for (let minutes = 0; minutes <= 24 * 60; minutes++) {
        const utc = localToUtc(day.year, day.month, day.day, minutes, BERLIN)
        expect(utc).toBeGreaterThanOrEqual(previous)
        previous = utc
      }
    }
  })

  it('a slot 02:30 to 03:00 on the spring day gives no interval, and none that ends before it starts', () => {
    const hours: WeeklyHours = { 0: [{ from: '02:30', to: '03:00' }] }
    const from = Date.parse('2027-03-27T12:00:00.000Z')
    const to = Date.parse('2027-03-29T12:00:00.000Z')
    const intervals = workingIntervals(hours, BERLIN, from, to)
    expect(intervals.every((i) => i.from < i.to)).toBe(true)
    expect(intervals).toEqual([])
    expect(firstWorkingWindow(hours, BERLIN, from, to)).toBeUndefined()
  })

  it('a slot 01:30 to 03:30 on the spring day is one real hour; 02:30 to 03:00 on the autumn day is half an hour', () => {
    const spring = workingIntervals({ 0: [{ from: '01:30', to: '03:30' }] }, BERLIN, Date.parse('2027-03-27T12:00:00.000Z'), Date.parse('2027-03-29T12:00:00.000Z'))
    expect(spring.map((i) => [new Date(i.from).toISOString(), new Date(i.to).toISOString()])).toEqual([['2027-03-28T00:30:00.000Z', '2027-03-28T01:30:00.000Z']])
    const autumn = workingIntervals({ 0: [{ from: '02:30', to: '03:00' }] }, BERLIN, Date.parse('2027-10-30T12:00:00.000Z'), Date.parse('2027-11-01T12:00:00.000Z'))
    expect(autumn).toHaveLength(1)
    expect(autumn.every((i) => i.from < i.to)).toBe(true)
    expect((autumn[0]?.to ?? 0) - (autumn[0]?.from ?? 0)).toBe(30 * 60_000)
  })
})
