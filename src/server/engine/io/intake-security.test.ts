import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type {
  CaseId,
  ContractorId,
  EffectId,
  EventPayload,
  InboundChannelMessage,
  IsoTime,
  MessageId,
  NewEvent,
  PerceptionModel,
  QuestionId,
  Reservation,
  StaffId,
  TicketId,
} from '@core/contracts'
import { createEngine } from '../create-engine'
import { CONTRACTOR_RECORDING_SECONDS } from './contractor-intake'
import { createEngineIoWith } from './index'
import { createHarness, Log, opened, S01, ticketCreated, type Harness } from './test-support'

/**
 * Regression tests for the security audit's findings on the contractor intake (inbound-3, -4, -5, -6, -13,
 * -14, models-3, models-10, media-9). No test prints guest data, numbers or codes.
 */

const CASE = asId<CaseId>('case_sec')
const OTHER_CASE = asId<CaseId>('case_sec_other')
const TICKET = asId<TicketId>('ticket_sec')
const SECOND = asId<TicketId>('ticket_sec_second')
const AT = asId<IsoTime>('2026-11-28T10:40:00.000Z')
const STAFF = asId<StaffId>('staff_sec')

function ofType<T extends EventPayload['type']>(events: NewEvent[], type: T): Extract<EventPayload, { type: T }>[] {
  return events.map(event => event.payload).filter((payload): payload is Extract<EventPayload, { type: T }> => payload.type === type)
}

function dispatched(log: Log, ticketId: TicketId, contractorId: ContractorId, channelMessageId: string): void {
  log.add({ type: 'ticket.dispatch_requested', ticketId, contractorId, effectId: asId<EffectId>(`effect_${ticketId}`) })
  log.add({ type: 'ticket.dispatched', ticketId, contractorId, channelMessageId })
}

let counter = 0
function inbound(over: Partial<InboundChannelMessage>): InboundChannelMessage {
  counter += 1
  return { providerMessageId: `sec-${counter}`, fromE164: S01.kowalczykPhone, at: AT, ...over }
}

function setup(): { harness: Harness; log: Log; io: ReturnType<typeof createEngineIoWith> } {
  const harness = createHarness({ now: AT })
  const log = new Log(harness)
  log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
  log.add(ticketCreated(TICKET, CASE, { category: 'tap', title: 'Wasserhahn im Bad tropft', skill: 'plumbing', priority: 'normal' }))
  dispatched(log, TICKET, S01.kowalczyk, 'wamid-job-1')
  return { harness, log, io: createEngineIoWith(harness.deps, { mediaTools: harness.tools }) }
}

function guestName(harness: Harness, reservation: Reservation): string {
  return harness.deps.directory.getGuest(reservation.guestId)?.displayName ?? ''
}

/** Another stay in the same building as S01. */
function neighbour(harness: Harness): Reservation {
  const { directory } = harness.deps
  const other = directory.listReservations().find(reservation => reservation.id !== S01.reservationId && directory.getUnit(reservation.unitId)?.buildingId === S01.buildingId)
  if (other === undefined) throw new Error('the seed has no second stay in the building')
  return other
}

function captureContractorInput(harness: Harness): Parameters<PerceptionModel['interpretContractorMessage']>[0][] {
  const seen: Parameters<PerceptionModel['interpretContractorMessage']>[0][] = []
  const base = harness.deps.models.perception
  harness.deps.models.perception = { ...base, ref: base.ref, interpretContractorMessage: async input => (seen.push(input), base.interpretContractorMessage(input)) }
  return seen
}

// ---------------------------------------------------------------------------------------------------

describe('inbound-3: a cost named in an accept or schedule reply', () => {
  const SURCHARGE = 'Komme heute um 18 Uhr, Notdienstzuschlag 180 EUR'

  it('is not booked above the approval limit: it becomes an approval question with the amount', async () => {
    const { harness, log, io } = setup()
    expect(harness.deps.policyRules.contractor.costApprovalAbove.amountMinor).toBeLessThan(18000)
    const events = await io.intakeContractorMessages([inbound({ text: SURCHARGE })], log.world)
    expect(ofType(events, 'ticket.accepted')).toEqual([])
    expect(ofType(events, 'ticket.scheduled')).toEqual([])
    const question = ofType(events, 'question.asked')[0]
    expect(question).toMatchObject({
      kind: 'approval',
      subject: { kind: 'contractor_cost', ticketId: TICKET, contractorId: S01.kowalczyk },
      amount: { amountMinor: 18000, currency: 'EUR' },
      ticketId: TICKET,
      caseIds: [CASE],
    })
    expect(question?.options).toHaveLength(2)
    log.addAll(events)
    expect(log.world.tickets[TICKET]?.status).toBe('dispatched')
  })

  it('asks once for the same amount while the question is open', async () => {
    const { log, io } = setup()
    log.addAll(await io.intakeContractorMessages([inbound({ text: SURCHARGE })], log.world))
    const again = await io.intakeContractorMessages([inbound({ text: SURCHARGE })], log.world)
    expect(again.map(event => event.payload.type)).toEqual(['contractor.message_received'])
  })

  it('is booked once the back office approved that amount for this craftsman', async () => {
    const { log, io } = setup()
    const asked = await io.intakeContractorMessages([inbound({ text: SURCHARGE })], log.world)
    log.addAll(asked)
    const questionId = ofType(asked, 'question.asked')[0]?.questionId ?? asId<QuestionId>('missing')
    log.add({ type: 'question.answered', questionId, staffId: STAFF, via: 'tap', answerText: 'Freigeben', understoodAs: 'Freigegeben', decision: 'approve', store: { as: 'none', scope: { level: 'case' } } })
    const events = await io.intakeContractorMessages([inbound({ text: SURCHARGE })], log.world)
    expect(events.map(event => event.payload.type)).toEqual(['contractor.message_received', 'ticket.accepted', 'ticket.scheduled'])
  })

  it('stays unbooked after a rejection, and a higher amount than the approved one is asked again', async () => {
    const { log, io } = setup()
    const asked = await io.intakeContractorMessages([inbound({ text: SURCHARGE })], log.world)
    log.addAll(asked)
    const questionId = ofType(asked, 'question.asked')[0]?.questionId ?? asId<QuestionId>('missing')
    log.add({ type: 'question.answered', questionId, staffId: STAFF, via: 'tap', answerText: 'Freigeben', understoodAs: 'Freigegeben', decision: 'approve', store: { as: 'none', scope: { level: 'case' } } })
    const higher = await io.intakeContractorMessages([inbound({ text: 'Komme heute um 18 Uhr, Notdienstzuschlag 240 EUR' })], log.world)
    expect(ofType(higher, 'ticket.scheduled')).toEqual([])
    expect(ofType(higher, 'question.asked')[0]?.amount).toEqual({ amountMinor: 24000, currency: 'EUR' })
  })

  it('is booked without a question when the policy allows the amount', async () => {
    const { harness, log, io } = setup()
    harness.deps.policyRules = {
      ...harness.deps.policyRules,
      contractor: { ...harness.deps.policyRules.contractor, costApprovalAbove: { amountMinor: 50_000, currency: 'EUR' }, ownerConsentAbove: { amountMinor: 90_000, currency: 'EUR' } },
    }
    const events = await io.intakeContractorMessages([inbound({ text: SURCHARGE })], log.world)
    expect(events.map(event => event.payload.type)).toEqual(['contractor.message_received', 'ticket.accepted', 'ticket.scheduled'])
  })

  it('goes to a person when the job has no case to judge the cost by', async () => {
    const harness = createHarness({ now: AT })
    const log = new Log(harness)
    log.add(ticketCreated(TICKET, CASE, { caseIds: [], title: 'Rauchmelder Flur' }))
    dispatched(log, TICKET, S01.kowalczyk, 'wamid-job-1')
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    const events = await io.intakeContractorMessages([inbound({ text: SURCHARGE })], log.world)
    expect(ofType(events, 'ticket.accepted')).toEqual([])
    expect(ofType(events, 'ticket.scheduled')).toEqual([])
    expect(ofType(events, 'question.asked')[0]).toMatchObject({ kind: 'other', ticketId: TICKET })
  })

  it('control: a visit time without a cost is booked as before', async () => {
    const { log, io } = setup()
    const events = await io.intakeContractorMessages([inbound({ text: 'Komme morgen um 9 Uhr vorbei.' })], log.world)
    expect(events.map(event => event.payload.type)).toEqual(['contractor.message_received', 'ticket.accepted', 'ticket.scheduled'])
  })
})

describe('inbound-4: which job a free text belongs to', () => {
  async function twoJobs(over: Partial<InboundChannelMessage>) {
    const { harness, log, io } = setup()
    harness.clock.set(new Date('2026-11-28T10:50:00.000Z'))
    log.add(ticketCreated(SECOND, CASE, { dedupeKey: 'second', title: 'Heizung kalt' }))
    dispatched(log, SECOND, S01.kowalczyk, 'wamid-job-2')
    log.add({
      type: 'outbound.requested',
      effectId: asId<EffectId>('effect_reminder'),
      to: { kind: 'contractor', contractorId: S01.kowalczyk },
      channel: 'whatsapp',
      content: { kind: 'reminder', ticketId: TICKET, text: 'Erinnerung' },
      relatesTo: { ticketId: TICKET },
    })
    log.add({ type: 'outbound.delivered', effectId: asId<EffectId>('effect_reminder'), providerMessageId: 'wamid-reminder-1' })
    return io.intakeContractorMessages([inbound({ text: 'Kartusche getauscht, erledigt.', ...over })], log.world)
  }

  it('without a quote and with two open jobs nothing is reported done: the back office is asked', async () => {
    const events = await twoJobs({})
    expect(ofType(events, 'ticket.work_reported')).toEqual([])
    expect(ofType(events, 'contractor.message_received')[0]?.ticketId).toBeUndefined()
    expect(ofType(events, 'question.asked')).toHaveLength(1)
  })

  it('a quote of a message that belongs to none of the own jobs is not pinned on a job either', async () => {
    const events = await twoJobs({ replyToProviderMessageId: 'wamid-of-some-other-job' })
    expect(ofType(events, 'ticket.work_reported')).toEqual([])
    expect(ofType(events, 'question.asked')).toHaveLength(1)
  })

  it('a foreign quote is not pinned on the only open job', async () => {
    const { log, io } = setup()
    const events = await io.intakeContractorMessages([inbound({ text: 'Kartusche getauscht, erledigt.', replyToProviderMessageId: 'wamid-of-some-other-job' })], log.world)
    expect(ofType(events, 'ticket.work_reported')).toEqual([])
    expect(ofType(events, 'contractor.message_received')[0]?.ticketId).toBeUndefined()
  })

  it('a quote of a job card lands on that job, and so does a quote of a reminder for it', async () => {
    const byCard = ofType(await twoJobs({ replyToProviderMessageId: 'wamid-job-1' }), 'ticket.work_reported')
    expect(byCard.map(report => report.ticketId)).toEqual([TICKET])
    const second = ofType(await twoJobs({ replyToProviderMessageId: 'wamid-job-2' }), 'ticket.work_reported')
    expect(second.map(report => report.ticketId)).toEqual([SECOND])
    const byReminder = ofType(await twoJobs({ replyToProviderMessageId: 'wamid-reminder-1' }), 'ticket.work_reported')
    expect(byReminder.map(report => report.ticketId)).toEqual([TICKET])
  })

  it('control: the only open job still takes free text without a quote', async () => {
    const { log, io } = setup()
    log.add({ type: 'ticket.accepted', ticketId: TICKET, contractorId: S01.kowalczyk })
    const events = await io.intakeContractorMessages([inbound({ text: 'Kartusche getauscht, erledigt.' })], log.world)
    expect(ofType(events, 'ticket.work_reported').map(report => report.ticketId)).toEqual([TICKET])
  })
})

describe('inbound-5: a decline after the work was started or reported', () => {
  async function reportedDone() {
    const made = setup()
    made.log.add({ type: 'ticket.accepted', ticketId: TICKET, contractorId: S01.kowalczyk })
    made.log.addAll(await made.io.intakeContractorMessages([inbound({ text: 'Kartusche getauscht, erledigt.' })], made.log.world))
    expect(made.log.world.tickets[TICKET]?.status).toBe('done_unconfirmed')
    return made
  }

  it('free text: the job keeps its status and its craftsman, and the back office gets a note', async () => {
    const { log, io } = await reportedDone()
    const events = await io.intakeContractorMessages([inbound({ text: 'Morgen kann ich leider nicht, keine Zeit' })], log.world)
    expect(ofType(events, 'ticket.declined')).toEqual([])
    expect(ofType(events, 'question.asked')[0]).toMatchObject({ kind: 'other', ticketId: TICKET, team: 'local_ops' })
    log.addAll(events)
    expect(log.world.tickets[TICKET]?.status).toBe('done_unconfirmed')
    expect(log.world.tickets[TICKET]?.contractorId).toBe(S01.kowalczyk)
  })

  it('the decline button of the old job card does not unassign the job; repeated taps ask once', async () => {
    const { log, io } = await reportedDone()
    const first = await io.intakeContractorMessages([inbound({ quickReplyId: `decline:${TICKET}` })], log.world)
    expect(ofType(first, 'ticket.declined')).toEqual([])
    expect(ofType(first, 'question.asked')).toHaveLength(1)
    log.addAll(first)
    const second = await io.intakeContractorMessages([inbound({ quickReplyId: `decline:${TICKET}` })], log.world)
    expect(second.map(event => event.payload.type)).toEqual(['contractor.message_received'])
    expect(log.world.tickets[TICKET]?.contractorId).toBe(S01.kowalczyk)
  })

  it('control: an offered or accepted job can still be declined, by text and by button', async () => {
    const offered = setup()
    const byButton = await offered.io.intakeContractorMessages([inbound({ quickReplyId: `decline:${TICKET}` })], offered.log.world)
    expect(ofType(byButton, 'ticket.declined')).toHaveLength(1)
    const accepted = setup()
    accepted.log.add({ type: 'ticket.accepted', ticketId: TICKET, contractorId: S01.kowalczyk })
    const byText = await accepted.io.intakeContractorMessages([inbound({ text: 'Morgen kann ich leider nicht, keine Zeit' })], accepted.log.world)
    expect(ofType(byText, 'ticket.declined')).toHaveLength(1)
  })
})

describe('inbound-6: provider message ids are taken from the event log', () => {
  const message: InboundChannelMessage = { providerMessageId: 'sim-s01-2', fromE164: S01.kowalczykPhone, at: AT, text: 'Bin um 14 Uhr da' }
  const received = async (harness: Harness) => (await harness.deps.store.readFrom(0, 1000)).filter(event => event.payload.type === 'contractor.message_received')

  it('after a demo reset the same replayed message is taken in again', async () => {
    const harness = createHarness({ now: AT })
    const engine = createEngine(harness.deps)
    await engine.start()
    await engine.handleContractorMessages([message])
    expect(await received(harness)).toHaveLength(1)
    await harness.deps.store.clear()
    await engine.reset()
    await engine.handleContractorMessages([message])
    expect(await received(harness)).toHaveLength(1)
  })

  it('after a restart on the same log a retried webhook is dropped', async () => {
    const harness = createHarness({ now: AT })
    const first = createEngine(harness.deps)
    await first.start()
    await first.handleContractorMessages([message])
    // A new process: a new engine over the same store.
    const second = createEngine(harness.deps)
    await second.start()
    await second.handleContractorMessages([message])
    expect(await received(harness)).toHaveLength(1)
  })

  it('a retry within the same process is dropped as before', async () => {
    const harness = createHarness({ now: AT })
    const engine = createEngine(harness.deps)
    await engine.start()
    await engine.handleContractorMessages([message, message])
    await engine.handleContractorMessages([message])
    expect(await received(harness)).toHaveLength(1)
  })
})

describe('inbound-13, models-3, models-10: what a model is given from a craftsman reply', () => {
  it('a reply on a ticket that links two stays reaches the model without either guest and without a cleaner', async () => {
    const harness = createHarness({ now: AT })
    const { directory } = harness.deps
    const own = directory.getReservation(S01.reservationId)
    if (own === undefined) throw new Error('seed reservation missing')
    const other = neighbour(harness)
    const guestA = guestName(harness, own)
    const guestB = guestName(harness, other)
    expect(guestA.split(/\s+/).length).toBeGreaterThan(1)
    expect(guestB.split(/\s+/).length).toBeGreaterThan(1)
    const person = directory.listContractors().find(contractor => (contractor.kind === 'cleaner' || contractor.kind === 'staff') && contractor.name.trim().split(/\s+/).length > 1)
    const firstName = person?.name.trim().split(/\s+/)[0] ?? ''
    expect(firstName.length).toBeGreaterThan(2)

    const seen = captureContractorInput(harness)
    const log = new Log(harness)
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    log.add(opened(OTHER_CASE, other.id, other.unitId, S01.buildingId))
    log.add(ticketCreated(TICKET, CASE, { caseIds: [CASE, OTHER_CASE], scope: { level: 'building', buildingId: S01.buildingId }, title: 'Heizung im Haus ausgefallen' }))
    dispatched(log, TICKET, S01.kowalczyk, 'wamid-job-1')
    log.add({ type: 'ticket.accepted', ticketId: TICKET, contractorId: S01.kowalczyk })
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    await io.intakeContractorMessages([inbound({ text: `Bei ${guestA} war niemand da, ${guestB} hat mich reingelassen, ${firstName} weiss Bescheid. Komme morgen um 10 Uhr wieder.` })], log.world)
    expect(seen).toHaveLength(1)
    const sent: string = seen[0]?.text ?? ''
    expect(sent).not.toContain(guestA)
    expect(sent).not.toContain(guestB)
    for (const part of [...guestA.split(/\s+/), ...guestB.split(/\s+/)].filter(word => word.length > 2)) expect(sent).not.toContain(part)
    expect(sent).not.toContain(firstName)
    expect(sent).toContain('morgen um 10 Uhr')
  })

  it('a reply on a job without any case loses the names of colleagues and cleaners too', async () => {
    const harness = createHarness({ now: AT })
    const person = harness.deps.directory.listContractors().find(contractor => (contractor.kind === 'cleaner' || contractor.kind === 'staff') && contractor.name.trim().split(/\s+/).length > 1)
    const firstName = person?.name.trim().split(/\s+/)[0] ?? ''
    const seen = captureContractorInput(harness)
    const log = new Log(harness)
    log.add(ticketCreated(TICKET, CASE, { caseIds: [], scope: { level: 'building', buildingId: S01.buildingId }, title: 'Treppenhauslicht' }))
    dispatched(log, TICKET, S01.kowalczyk, 'wamid-job-1')
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    await io.intakeContractorMessages([inbound({ text: `${firstName} hat mir aufgemacht. Komme morgen um 10 Uhr wieder.` })], log.world)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.text).not.toContain(firstName)
  })

  it("a ticket title that carries a person's name goes to the model without it", async () => {
    const harness = createHarness({ now: AT })
    const person = harness.deps.directory.listContractors().find(contractor => (contractor.kind === 'cleaner' || contractor.kind === 'staff') && contractor.name.trim().split(/\s+/).length > 1)
    if (person === undefined) throw new Error('the seed has no contractor registered under a personal name')
    const seen = captureContractorInput(harness)
    const log = new Log(harness)
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    log.add(ticketCreated(TICKET, CASE, { category: 'tap', title: `Weitergegeben von ${person.name}: Wasserhahn im Bad tropft`, skill: 'plumbing', priority: 'normal' }))
    dispatched(log, TICKET, S01.kowalczyk, 'wamid-job-1')
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    await io.intakeContractorMessages([inbound({ text: 'Komme morgen um 9 Uhr.' })], log.world)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.ticket.title).not.toContain(person.name)
    expect(seen[0]?.ticket.title).toContain('Wasserhahn im Bad tropft')
  })
})

describe('models-3: a staff answer and an outside message that concern two stays', () => {
  it("removes every bundled case's guest from the answer the model restates", async () => {
    const harness = createHarness({ now: AT })
    const { directory } = harness.deps
    const own = directory.getReservation(S01.reservationId)
    if (own === undefined) throw new Error('seed reservation missing')
    const other = neighbour(harness)
    const guestA = guestName(harness, own)
    const guestB = guestName(harness, other)
    const seen: Parameters<PerceptionModel['restateStaffAnswer']>[0][] = []
    const base = harness.deps.models.perception
    harness.deps.models.perception = { ...base, ref: base.ref, restateStaffAnswer: async input => (seen.push(input), base.restateStaffAnswer(input)) }
    const log = new Log(harness)
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    log.add(opened(OTHER_CASE, other.id, other.unitId, S01.buildingId))
    const questionId = asId<QuestionId>('question_two_stays')
    log.add({
      type: 'question.asked',
      questionId,
      caseIds: [CASE, OTHER_CASE],
      kind: 'other',
      subject: { kind: 'free' },
      team: 'local_ops',
      urgency: 'now',
      text: `Wann kommt die Hausverwaltung zu ${guestB}?`,
      why: 'x',
      bundleKey: 'b',
      scopeHint: { level: 'building', buildingId: S01.buildingId },
    })
    const draft = await io.interpretStaffAnswer({ questionId, text: `Um 14 Uhr. ${guestA} und ${guestB} wissen Bescheid.` }, log.world)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.answer).not.toContain(guestA)
    expect(seen[0]?.answer).not.toContain(guestB)
    expect(seen[0]?.question).not.toContain(guestB)
    // The staff member's own words are kept for the record as typed.
    expect(draft.answerText).toContain(guestB)
  })

  it("removes both guests from a message about a building with two guests' open cases", async () => {
    const harness = createHarness({ now: AT })
    const { directory } = harness.deps
    const own = directory.getReservation(S01.reservationId)
    if (own === undefined) throw new Error('seed reservation missing')
    const other = neighbour(harness)
    const guestA = guestName(harness, own)
    const guestB = guestName(harness, other)
    const seen: Parameters<PerceptionModel['interpretExternalMessage']>[0][] = []
    const base = harness.deps.models.perception
    harness.deps.models.perception = { ...base, ref: base.ref, interpretExternalMessage: async input => (seen.push(input), base.interpretExternalMessage(input)) }
    const log = new Log(harness)
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    log.add(opened(OTHER_CASE, other.id, other.unitId, S01.buildingId))
    const event = log.add({
      type: 'external.message_received',
      messageId: asId<MessageId>('msg_two_stays'),
      party: { name: 'Hausverwaltung Nord GmbH', role: 'building_management' },
      channel: 'email',
      text: `Der Aufzug steht bis Montag. ${guestA} und ${guestB} haben sich bei uns beschwert.`,
      relatesTo: { buildingId: S01.buildingId },
      mediaIds: [],
    })
    await io.perceive(event, log.world)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.text).not.toContain(guestA)
    expect(seen[0]?.text).not.toContain(guestB)
    expect(seen[0]?.text).toContain('Aufzug')
  })
})

describe('inbound-14: messages of unknown senders', () => {
  const stranger = (index: number, fromE164: string): InboundChannelMessage => ({ providerMessageId: `stranger-${fromE164}-${index}`, fromE164, at: AT, text: 'hi' })
  const flagged = async (harness: Harness) => (await harness.deps.store.readFrom(0, 10_000)).filter(event => event.payload.type === 'security.flagged')

  it('forty messages of one number leave one stored event', async () => {
    const harness = createHarness({ now: AT })
    const engine = createEngine(harness.deps)
    await engine.start()
    await engine.handleContractorMessages(Array.from({ length: 40 }, (_, index) => stranger(index, '+4915100000099')))
    expect(await flagged(harness)).toHaveLength(1)
  })

  it('many different numbers leave a few events per minute, and a number is flagged again after an hour', async () => {
    const harness = createHarness({ now: AT })
    const engine = createEngine(harness.deps)
    await engine.start()
    await engine.handleContractorMessages(Array.from({ length: 200 }, (_, index) => stranger(index, `+49151000${String(1000 + index)}`)))
    const first = (await flagged(harness)).length
    expect(first).toBeGreaterThan(0)
    expect(first).toBeLessThanOrEqual(5)
    harness.clock.set(new Date('2026-11-28T11:45:00.000Z'))
    await engine.handleContractorMessages([stranger(999, '+491510001000')])
    expect((await flagged(harness)).length).toBe(first + 1)
    expect(harness.logger.lines.join('\n')).not.toContain('+49151')
  })
})

describe('media-9: a craftsman recording is heard up to a limit', () => {
  it('asks for at most three minutes of the sound track', async () => {
    const { harness, log, io } = setup()
    const seen: (number | undefined)[] = []
    harness.tools.extractAudio = async input => (seen.push(input.maxSeconds), { ok: false, reason: 'failed' })
    harness.messaging.registerMedia('https://media.example/voice', new TextEncoder().encode('OggS long voice note'), 'audio/ogg')
    await io.intakeContractorMessages([inbound({ media: { kind: 'audio', url: 'https://media.example/voice', mime: 'audio/ogg' } })], log.world)
    expect(seen).toEqual([CONTRACTOR_RECORDING_SECONDS])
    expect(CONTRACTOR_RECORDING_SECONDS).toBeLessThanOrEqual(180)
  })
})
