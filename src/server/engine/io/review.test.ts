import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type {
  BuildingId,
  CaseId,
  EffectId,
  EventEnvelope,
  EventPayload,
  InboundChannelMessage,
  IsoTime,
  MessageId,
  NewEvent,
  OutboundRequested,
  PerceptionModel,
  PolicyVerdict,
  ReservationId,
  TicketId,
  UnitId,
} from '@core/contracts'
import { createMockPerception } from '@adapters/mock'
import { seedReference } from '@data/seed'
import { createEngineIoWith } from './index'
import { historySummary } from './perceive-text'
import { createHarness, GLOBAL_SPECS, Log, opened, S01, ticketCreated } from './test-support'

/** Defects found in review, each kept as a regression test. */

const AT = asId<IsoTime>('2026-11-28T10:40:00.000Z')
const ALLOW: PolicyVerdict = { outcome: 'allow', ruleIds: [], reasons: [] }

function ofType<T extends EventPayload['type']>(events: NewEvent[], type: T): Extract<EventPayload, { type: T }>[] {
  return events.map(event => event.payload).filter((payload): payload is Extract<EventPayload, { type: T }> => payload.type === type)
}

describe('review: contractor buttons', () => {
  const CASE = asId<CaseId>('case_btn')
  const OWN = asId<TicketId>('ticket_own')
  const FOREIGN = asId<TicketId>('ticket_foreign')

  function setup() {
    const harness = createHarness({ now: AT })
    const log = new Log(harness)
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    log.add(ticketCreated(OWN, CASE, { title: 'Wasserhahn tropft', dedupeKey: 'own' }))
    log.add({ type: 'ticket.dispatch_requested', ticketId: OWN, contractorId: S01.kowalczyk, effectId: asId<EffectId>('effect_own') })
    log.add({ type: 'ticket.dispatched', ticketId: OWN, contractorId: S01.kowalczyk, channelMessageId: 'wamid-own' })
    log.add(ticketCreated(FOREIGN, CASE, { dedupeKey: 'foreign' }))
    return { harness, log, io: createEngineIoWith(harness.deps, { mediaTools: harness.tools }) }
  }

  it('a tapped button for a ticket that is not this craftsman\'s never acts on another ticket, even with the button label as text', async () => {
    const { harness, log, io } = setup()
    // A real model reads the button label "Annehmen" as a clear acceptance.
    const base = createMockPerception()
    harness.deps.models.perception = {
      ...base,
      ref: base.ref,
      interpretContractorMessage: async () => ({ intent: 'accept', details: {}, confidence: 0.95, suspectedInjection: false }),
    }
    const message: InboundChannelMessage = { providerMessageId: 'in-foreign', fromE164: S01.kowalczykPhone, at: AT, quickReplyId: `accept:${FOREIGN}`, text: 'Annehmen' }
    const events = await io.intakeContractorMessages([message], log.world)
    expect(ofType(events, 'ticket.accepted')).toEqual([])
    expect(ofType(events, 'ticket.declined')).toEqual([])
    expect(ofType(events, 'contractor.message_received')).toHaveLength(1)
    expect(ofType(events, 'contractor.message_received')[0]?.ticketId).toBeUndefined()
    expect(ofType(events, 'question.asked')).toHaveLength(1)
  })

  it('a decline button for a foreign ticket does not decline the own one', async () => {
    const { log, io } = setup()
    const message: InboundChannelMessage = { providerMessageId: 'in-foreign-2', fromE164: S01.kowalczykPhone, at: AT, quickReplyId: `decline:${FOREIGN}`, text: 'Ablehnen' }
    const events = await io.intakeContractorMessages([message], log.world)
    expect(ofType(events, 'ticket.declined')).toEqual([])
  })
})

describe('review: access codes before check-in (S02)', () => {
  const CASE = asId<CaseId>('case_s02')
  const S02 = {
    reservationId: asId<Parameters<typeof opened>[1]>('rsv-198d6c3f0eda'),
    unitId: asId<Parameters<typeof opened>[2]>('unt-04d1cfc2733a'),
    buildingId: asId<Parameters<typeof opened>[3]>('bld-c4dd6b9eba2c'),
  }

  it('sends the personal code that will open the door at check-in when the guest asks in the morning', async () => {
    // 10:00 Berlin; Daniel checks in tonight, his code is valid from 15:00.
    const harness = createHarness({ now: '2026-11-28T09:00:00.000Z' })
    const log = new Log(harness)
    log.add(opened(CASE, S02.reservationId, S02.unitId, S02.buildingId))
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    const first = await io.perform(
      log.add({ type: 'system_action.requested', caseId: CASE, action: 'resend_access_code', ruleId: 'resend_access_code', effectId: asId<EffectId>('effect_code'), policy: ALLOW }),
      log.world,
    )
    expect(ofType(first, 'system_action.completed')[0]).toMatchObject({ ok: true, detail: 'delivery_requested' })
    const stored = log.addAll(first)
    const outbound = stored.find((event): event is EventEnvelope<OutboundRequested> => event.payload.type === 'outbound.requested')
    if (outbound === undefined) throw new Error('expected outbound.requested')
    const second = await io.perform(outbound, log.world)
    expect(ofType(second, 'outbound.delivered')).toHaveLength(1)
    const code = harness.deps.security.secrets.resolve({ unitId: S02.unitId, name: 'door_code', reservationId: S02.reservationId }, asId<IsoTime>('2026-11-28T14:00:00.000Z'))
    expect(code).toBeDefined()
    const sent = harness.messaging.sent()[0]?.content
    expect(sent?.kind === 'text' && sent.text).toContain(code ?? '???')
    expect(JSON.stringify([...first, ...second])).not.toContain(code ?? '???')
  })
})

describe('review: authenticity verdicts', () => {
  it('names ai_declared in the flag detail instead of calling it unavailable', async () => {
    const harness = createHarness()
    const CASE = asId<CaseId>('case_auth')
    harness.deps.config.features.mediaAuthenticity = true
    harness.deps.extensions.authenticity = { check: async () => ({ verdict: 'ai_declared' }) }
    const base = createMockPerception()
    harness.deps.models.perception = {
      ...base,
      ref: base.ref,
      analyzeMedia: async () => ({ verdict: 'significant', sameRoom: null, findings: [], openPoints: [], facts: [], suspectedManipulation: true }),
    }
    const log = new Log(harness)
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, ...new Array(64).fill(7)])
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    const upload = await io.storeGuestMedia({ caseId: CASE, bytes: jpeg, declaredMime: 'image/jpeg', kind: 'photo', capturedLive: false }, log.world)
    if (!upload.ok) throw new Error('upload refused')
    const [received] = log.addAll(upload.events)
    if (received === undefined) throw new Error('missing event')
    const events = await io.perceive(received, log.world)
    expect(ofType(events, 'security.flagged')).toEqual([{ type: 'security.flagged', caseId: CASE, kind: 'media_suspicious', detail: 'model_manipulation;authenticity:ai_declared' }])
  })
})

describe('review: ticket mirror', () => {
  it('creates the ticket in the company system on a later change when the first create failed', async () => {
    const harness = createHarness({ now: AT })
    const CASE = asId<CaseId>('case_mirror')
    const TICKET = asId<TicketId>('ticket_mirror')
    const log = new Log(harness)
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    const realCreate = harness.tickets.create.bind(harness.tickets)
    harness.deps.sinks.tickets = { ...harness.tickets, name: harness.tickets.name, create: async () => Promise.reject(new Error('down')) }
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    const created = log.add(ticketCreated(TICKET, CASE))
    expect(await io.mirror([created], log.world)).toEqual([])
    harness.deps.sinks.tickets = { ...harness.tickets, name: harness.tickets.name, create: realCreate }
    const updated = log.add({ type: 'ticket.updated', ticketId: TICKET, changes: { priority: 'high' }, reason: 'facts_changed' })
    const events = await io.mirror([updated], log.world)
    expect(ofType(events, 'ticket.external_synced').map(event => event.operation)).toEqual(['create'])
    expect(harness.tickets.list()).toHaveLength(1)
  })
})

describe('review: names in outside messages', () => {
  function setup() {
    const harness = createHarness({ now: AT })
    const seen: string[] = []
    const base = createMockPerception()
    const perception: PerceptionModel = { ...base, ref: base.ref, interpretExternalMessage: async input => (seen.push(input.text), base.interpretExternalMessage(input)) }
    harness.deps.models.perception = perception
    const log = new Log(harness)
    return { harness, log, seen, io: createEngineIoWith(harness.deps, { mediaTools: harness.tools }) }
  }

  it("removes the owner's contact person after a form of address, a building manager's name and the sender's own name", async () => {
    const { log, seen, io } = setup()
    const event = log.add({
      type: 'external.message_received',
      messageId: asId<MessageId>('msg_owner'),
      party: { name: 'Lindenhof Grundbesitz GmbH', role: 'owner' },
      channel: 'email',
      text: 'Frau Weiß answers that she wants to talk about the boiler offer by phone first. Petra Brandl from the building management agrees.',
      relatesTo: { buildingId: S01.buildingId },
      mediaIds: [],
    })
    await io.perceive(event, log.world)
    expect(seen[0]).not.toContain('Weiß')
    expect(seen[0]).not.toContain('Petra Brandl')
    expect(seen[0]).toContain('boiler offer')
  })

  it("removes the sender's own name when the party is a person", async () => {
    const { log, seen, io } = setup()
    const event = log.add({
      type: 'external.message_received',
      messageId: asId<MessageId>('msg_person'),
      party: { name: 'Klaus Obermeier', role: 'other' },
      channel: 'phone',
      text: 'Klaus Obermeier called: the water in the house will be off on Monday from 9 to 12.',
      relatesTo: { buildingId: S01.buildingId },
      mediaIds: [],
    })
    await io.perceive(event, log.world)
    expect(seen[0]).not.toContain('Obermeier')
  })
})

describe('review: guest names in craftsman replies', () => {
  it('removes the guest name of the ticket\'s stay before the model reads a unit-level reply', async () => {
    const harness = createHarness({ now: AT })
    const CASE = asId<CaseId>('case_name')
    const TICKET = asId<TicketId>('ticket_name')
    const texts: string[] = []
    const base = createMockPerception()
    harness.deps.models.perception = { ...base, ref: base.ref, interpretContractorMessage: async input => (texts.push(input.text), base.interpretContractorMessage(input)) }
    const log = new Log(harness)
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    log.add(ticketCreated(TICKET, CASE))
    log.add({ type: 'ticket.dispatch_requested', ticketId: TICKET, contractorId: S01.kowalczyk, effectId: asId<EffectId>('effect_n') })
    log.add({ type: 'ticket.dispatched', ticketId: TICKET, contractorId: S01.kowalczyk, channelMessageId: 'wamid-n' })
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    await io.intakeContractorMessages([{ providerMessageId: 'in-name', fromE164: S01.kowalczykPhone, at: AT, text: 'Frau Zielińska war nicht da, komme morgen um 9 Uhr.' }], log.world)
    expect(texts[0]).toBeDefined()
    expect(texts[0]).not.toContain('Zielińska')
  })
})

describe('review: the done button of an accepted job card', () => {
  it('reports the work done without a model, and a second tap changes nothing', async () => {
    const harness = createHarness({ now: AT })
    const CASE = asId<CaseId>('case_done')
    const TICKET = asId<TicketId>('ticket_done')
    let interpreted = 0
    const base = createMockPerception()
    harness.deps.models.perception = { ...base, ref: base.ref, interpretContractorMessage: async input => (interpreted++, base.interpretContractorMessage(input)) }
    const log = new Log(harness)
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    log.add(ticketCreated(TICKET, CASE))
    log.add({ type: 'ticket.dispatch_requested', ticketId: TICKET, contractorId: S01.kowalczyk, effectId: asId<EffectId>('effect_d') })
    log.add({ type: 'ticket.dispatched', ticketId: TICKET, contractorId: S01.kowalczyk, channelMessageId: 'wamid-d' })
    log.add({ type: 'ticket.accepted', ticketId: TICKET, contractorId: S01.kowalczyk })
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    const tap = (id: string): InboundChannelMessage => ({ providerMessageId: id, fromE164: S01.kowalczykPhone, at: AT, quickReplyId: `done:${TICKET}`, text: 'Erledigt' })
    const first = await io.intakeContractorMessages([tap('in-done-1')], log.world)
    expect(interpreted).toBe(0)
    expect(ofType(first, 'ticket.work_reported')[0]).toMatchObject({ ticketId: TICKET, outcome: 'done', confidence: 1 })
    log.addAll(first)
    const second = await io.intakeContractorMessages([tap('in-done-2')], log.world)
    expect(ofType(second, 'ticket.work_reported')).toEqual([])
    expect(ofType(second, 'contractor.message_received')).toHaveLength(1)
  })
})

describe('review: the summary of an imported conversation (S01)', () => {
  it('holds what the guest said, never the booking confirmation of the automatic replies', async () => {
    const harness = createHarness({ now: AT })
    const CASE = asId<CaseId>('case_hist')
    const log = new Log(harness)
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    const history = seedReference.history[S01.reservationId] ?? []
    const event = log.add({
      type: 'case.history_imported',
      caseId: CASE,
      source: 'channel_manager',
      messages: history.map(entry => ({ at: entry.at, from: entry.from, text: entry.text, attachments: entry.attachments })),
    })
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    const facts = ofType(await io.perceive(event, log.world), 'facts.asserted')[0]
    for (const line of facts?.guestSummary ?? []) {
      expect(line).not.toMatch(/^(Automatic reply|Colleague|Guest) \(/)
      expect(line).not.toContain('thank you for booking')
    }
    expect(historySummary(['Guest (2026-11-28 06:48 UTC): No heating since the night.', 'Colleague (2026-11-28 08:04 UTC): A technician is organised.', 'The boiler shows F.28.'])).toEqual([
      'No heating since the night.',
      'The boiler shows F.28.',
    ])
  })
})

describe('review: a visit window that is already over', () => {
  it('goes to a person instead of scheduling the ticket in the past', async () => {
    const harness = createHarness({ now: AT })
    const CASE = asId<CaseId>('case_past')
    const TICKET = asId<TicketId>('ticket_past')
    const base = createMockPerception()
    harness.deps.models.perception = {
      ...base,
      ref: base.ref,
      interpretContractorMessage: async () => ({
        intent: 'schedule',
        details: {},
        window: { from: asId<IsoTime>('2026-11-26T08:00:00.000Z'), to: asId<IsoTime>('2026-11-26T10:00:00.000Z') },
        confidence: 0.9,
        suspectedInjection: false,
      }),
    }
    const log = new Log(harness)
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    log.add(ticketCreated(TICKET, CASE))
    log.add({ type: 'ticket.dispatch_requested', ticketId: TICKET, contractorId: S01.kowalczyk, effectId: asId<EffectId>('effect_p') })
    log.add({ type: 'ticket.dispatched', ticketId: TICKET, contractorId: S01.kowalczyk, channelMessageId: 'wamid-p' })
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    const events = await io.intakeContractorMessages([{ providerMessageId: 'in-past', fromE164: S01.kowalczykPhone, at: AT, text: 'Komme Donnerstag um 9.' }], log.world)
    expect(ofType(events, 'ticket.scheduled')).toEqual([])
    expect(ofType(events, 'question.asked')).toHaveLength(1)
  })
})

describe('review: craftsman texts about a ticket', () => {
  it('carry no guest phone number, also as plain text', async () => {
    const harness = createHarness({ now: AT })
    const CASE = asId<CaseId>('case_txt')
    const TICKET = asId<TicketId>('ticket_txt')
    const log = new Log(harness)
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    log.add(ticketCreated(TICKET, CASE))
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    const request = log.add({
      type: 'outbound.requested',
      effectId: asId<EffectId>('effect_txt'),
      to: { kind: 'contractor', contractorId: S01.kowalczyk },
      channel: 'whatsapp',
      content: { kind: 'text', text: `Gast erreichbar unter ${S01.guestPhone}` },
      relatesTo: { ticketId: TICKET },
    })
    await io.perform(request, log.world)
    const sent = harness.messaging.sent()[0]?.content
    expect(sent?.kind === 'text' && sent.text).not.toContain(S01.guestPhone)
  })
})

describe('review: which secrets a guest can receive', () => {
  it('never sends the backup code, nor a wifi template carrying a door code', async () => {
    const harness = createHarness()
    const CASE = asId<CaseId>('case_backup')
    const log = new Log(harness)
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    const ask = (effect: string, name: 'backup_code' | 'door_code', template: 'access_code' | 'wifi') =>
      log.add({
        type: 'outbound.requested',
        effectId: asId<EffectId>(effect),
        to: { kind: 'guest', reservationId: S01.reservationId },
        channel: 'whatsapp',
        content: { kind: 'secret', secret: { unitId: S01.unitId, name, reservationId: S01.reservationId }, template },
        relatesTo: { caseId: CASE },
      })
    expect(ofType(await io.perform(ask('effect_b1', 'backup_code', 'access_code'), log.world), 'outbound.failed')[0]?.reason).toBe('secret_not_for_recipient')
    expect(ofType(await io.perform(ask('effect_b2', 'door_code', 'wifi'), log.world), 'outbound.failed')[0]?.reason).toBe('secret_not_for_recipient')
    expect(harness.messaging.sent()).toEqual([])
  })
})

describe('review: typed answers are never dropped', () => {
  const CASE = asId<CaseId>('case_typed')

  /** The real decision module lists no case.problem among its global specs (unlike the test stub). */
  function setup(playbookId?: string) {
    const harness = createHarness({ now: AT })
    const realGlobal = GLOBAL_SPECS.filter(spec => spec.key !== 'case.problem')
    harness.deps.core = { ...harness.deps.core, decision: { ...harness.deps.core.decision, globalFactSpecs: () => realGlobal } }
    const log = new Log(harness)
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    if (playbookId !== undefined) log.add({ type: 'case.classified', caseId: CASE, playbookId, category: playbookId, confidence: 0.9, model: { provider: 'mock', model: 'x' } })
    return { harness, log, io: createEngineIoWith(harness.deps, { mediaTools: harness.tools }) }
  }

  function typed(factKey: string, value: string): EventPayload {
    return { type: 'guest.message_received', caseId: CASE, messageId: asId<MessageId>('msg_typed'), text: value, via: 'chat', mediaIds: [], structured: { factKey, value } }
  }

  it('keeps the answer to "What is wrong?" as the guest said it and classifies the case by it', async () => {
    const { log, io } = setup()
    const text = 'There is no heating and the boiler display shows F.28.'
    const events = await io.perceive(log.add(typed('case.problem', text)), log.world)
    expect(ofType(events, 'security.flagged')).toEqual([])
    const confirmed = ofType(events, 'facts.asserted').find(facts => facts.source === 'guest_answer')
    expect(confirmed?.assertions).toMatchObject([{ key: 'case.problem', value: text, provenance: 'guest_confirmed' }])
    expect(ofType(events, 'case.classified')[0]).toMatchObject({ playbookId: 'heating' })
    const read = ofType(events, 'facts.asserted').find(facts => facts.source === 'perception')
    expect(read?.assertions.find(assertion => assertion.key === 'heating.error_code')?.value).toBe('F.28')
  })

  it('reads an "Other answer" typed against a list of options like a message instead of flagging it', async () => {
    const { log, io } = setup('heating')
    const events = await io.perceive(log.add(typed('heating.boiler_display', 'The display shows F.28 and blinks red')), log.world)
    expect(ofType(events, 'security.flagged')).toEqual([])
    const read = ofType(events, 'facts.asserted')[0]
    expect(read?.source).toBe('perception')
    expect(read?.assertions.find(assertion => assertion.key === 'heating.error_code')?.value).toBe('F.28')
    expect(read?.assertions.every(assertion => assertion.provenance === 'inferred')).toBe(true)
  })

  it('still refuses an answer for a fact no guest may give', async () => {
    const { log, io } = setup('late_checkout')
    const events = await io.perceive(log.add(typed('late_checkout.cleaning_ok', 'true')), log.world)
    expect(ofType(events, 'facts.asserted')).toEqual([])
    expect(ofType(events, 'security.flagged')[0]?.detail).toBe('structured_answer_invalid')
  })
})

describe('review: access codes are not sent weeks before arrival', () => {
  const CASE = asId<CaseId>('case_early_code')
  const stay = { reservationId: asId<ReservationId>('rsv-198d6c3f0eda'), unitId: asId<UnitId>('unt-04d1cfc2733a'), buildingId: asId<BuildingId>('bld-c4dd6b9eba2c') }

  async function resend(now: string) {
    const harness = createHarness({ now })
    const log = new Log(harness)
    log.add(opened(CASE, stay.reservationId, stay.unitId, stay.buildingId))
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    const events = await io.perform(
      log.add({ type: 'system_action.requested', caseId: CASE, action: 'resend_access_code', ruleId: 'resend_access_code', effectId: asId<EffectId>('effect_early'), policy: ALLOW }),
      log.world,
    )
    return ofType(events, 'system_action.completed')[0]
  }

  it('gives the code two days before check-in, as the check-in guide does, and not earlier', async () => {
    // Check-in 2026-11-28 15:00 Berlin.
    expect(await resend('2026-11-26T15:00:00.000Z')).toMatchObject({ ok: true, detail: 'delivery_requested' })
    expect(await resend('2026-11-25T09:00:00.000Z')).toMatchObject({ ok: false, detail: 'no_secret' })
  })
})

describe('review: guests only ever get plain text', () => {
  it('refuses a job card addressed to a guest, on every channel', async () => {
    const harness = createHarness({ now: AT })
    const CASE = asId<CaseId>('case_card_to_guest')
    const TICKET = asId<TicketId>('ticket_card_to_guest')
    const log = new Log(harness)
    log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
    log.add(ticketCreated(TICKET, CASE))
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    for (const channel of ['whatsapp', 'web'] as const) {
      const request = log.add({
        type: 'outbound.requested',
        effectId: asId<EffectId>(`effect_card_${channel}`),
        to: { kind: 'guest', reservationId: S01.reservationId },
        channel,
        content: { kind: 'job_card', ticketId: TICKET, text: 'Gastherme F.28, Zugang: Gast ist da', mediaIds: [], quickReplies: [] },
        relatesTo: { ticketId: TICKET },
      })
      expect(ofType(await io.perform(request, log.world), 'outbound.failed')).toMatchObject([{ reason: 'content_not_for_recipient', retryable: false }])
    }
    expect(harness.messaging.sent()).toEqual([])
  })
})

describe('review: the summary of an imported conversation (S06)', () => {
  it('holds no sentence taken out of the automatic booking message', async () => {
    const harness = createHarness({ now: '2026-11-28T09:00:00.000Z' })
    const CASE = asId<CaseId>('case_hoffmann_history')
    const log = new Log(harness)
    log.add(opened(CASE, asId<ReservationId>('rsv-20f03ee86992'), asId<UnitId>('unt-7c8c5824772c'), asId<BuildingId>('bld-9582c4544209'), 'de'))
    const history = seedReference.history[asId<ReservationId>('rsv-20f03ee86992')] ?? []
    expect(history.length).toBeGreaterThan(3)
    const event = log.add({ type: 'case.history_imported', caseId: CASE, source: 'channel_manager', messages: history.map(entry => ({ at: entry.at, from: entry.from, text: entry.text, attachments: entry.attachments })) })
    const io = createEngineIoWith(harness.deps, { mediaTools: harness.tools })
    const facts = ofType(await io.perceive(event, log.world), 'facts.asserted')[0]
    expect(facts?.assertions.find(assertion => assertion.key === 'smoke_detector.sound')).toBeDefined()
    for (const line of facts?.guestSummary ?? []) expect(line).not.toContain('check-in details')
    expect(historySummary(['We will send you all check-in details two days before arrival.', 'Smoke detector beeps in the kids room.'], ['Hi [GUEST_NAME], thank you for booking! We will send you all check-in details two days before arrival.'])).toEqual([
      'Smoke detector beeps in the kids room.',
    ])
  })
})
