import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, ContractorId, EventEnvelope, EventId, EventPayload, MessageId, PlanId, TicketId } from '@core/contracts'
import { react } from './index'
import { Harness, S01, fact, messagesOf, ofType, openCase, win } from './test-support'

const ANNA = asId<CaseId>('case_s01')
const BOILER = asId<TicketId>('ticket_boiler')
const KOWALCZYK = asId<ContractorId>('ctr-kowalczyk')
const PLAN = asId<PlanId>('plan_s01')

const boilerTicket: EventPayload = {
  type: 'ticket.created',
  ticketId: BOILER,
  caseIds: [ANNA],
  scope: { level: 'unit', unitId: S01.unitId, buildingId: S01.buildingId },
  team: 'maintenance',
  category: 'heating',
  title: 'Boiler F.28',
  guestLabel: 'x',
  priority: 'emergency',
  needsAccess: true,
  brief: { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [] },
  derivedFrom: { playbookId: 'heating', playbookVersion: 1, workRuleId: 'repair_boiler_urgent' },
  dedupeKey: 'unit|repair_boiler_urgent',
}

/** Opened and classified through the reactions, so that the unit and booking facts are already looked up. */
function s01(): Harness {
  const h = new Harness()
  h.submit(...openCase({ caseId: ANNA, ...S01, language: 'en', playbookId: 'heating' }, [fact('heating.status', 'all_cold')]))
  return h
}

const SILENT: EventPayload[] = [
  { type: 'guest.message_received', caseId: ANNA, messageId: asId<MessageId>('m'), text: 'Any news?', via: 'chat', mediaIds: [] },
  { type: 'agent.message_sent', caseId: ANNA, messageId: asId<MessageId>('a'), kind: 'status', text: 'We are on it.' },
  { type: 'case.classified', caseId: ANNA, playbookId: 'heating', category: 'heating', confidence: 0.9, model: { provider: 'mock', model: 'rules' } },
  boilerTicket,
  { type: 'ticket.dispatch_requested', ticketId: BOILER, contractorId: KOWALCZYK, effectId: asId('effect_x') },
  { type: 'ticket.declined', ticketId: BOILER, contractorId: KOWALCZYK },
  { type: 'human.offered', caseId: ANNA, reason: 'agent_choice' },
  { type: 'resolution.check_sent', caseId: ANNA, ticketIds: [] },
  { type: 'case.returned_to_agent', caseId: ANNA, staffId: asId('80204b2637f39f058f9823c3') },
  { type: 'stay.changed', reservationId: S01.reservationId, change: 'arrived' },
  { type: 'device.event_received', deviceId: 'sml-988bfcce9a22', kind: 'battery_low', batteryLevel: 12, unitId: S01.unitId, text: 'battery low' },
]

describe('silence', () => {
  it.each(SILENT.map((payload) => [payload.type, payload] as const))('S01: %s on an open case produces nothing', (_type, payload) => {
    expect(s01().submit(payload)).toEqual([])
  })

  it('events about a case that does not exist produce nothing', () => {
    const h = new Harness()
    const ghost = asId<CaseId>('ghost')
    for (const payload of [
      { type: 'human.requested', caseId: ghost },
      { type: 'plan.confirmed', caseId: ghost, planId: PLAN, version: 1, answers: {} },
      { type: 'verification.completed', caseId: ghost, purpose: 'reveal_access_secret', ok: true, attempts: 1 },
      { type: 'system_action.completed', caseId: ghost, action: 'send_unit_info', ruleId: 'x', ok: true },
      { type: 'ticket.scheduled', ticketId: asId<TicketId>('ghost_ticket'), window: win('2026-11-28T15:00:00.000Z', '2026-11-28T16:00:00.000Z'), source: 'agent' },
    ] satisfies EventPayload[]) {
      expect(h.submit(payload)).toEqual([])
    }
  })

  it('S01: react neither mutates the world nor the event', () => {
    const h = s01()
    h.given(boilerTicket, { type: 'ticket.dispatched', ticketId: BOILER, contractorId: KOWALCZYK, channelMessageId: 'wa' })
    const event: EventEnvelope = {
      id: asId<EventId>('event_x'),
      seq: h.world.seq + 1,
      at: h.world.cases[ANNA]?.openedAt ?? asId('2026-11-28T09:00:00.000Z'),
      actor: { kind: 'guest', reservationId: S01.reservationId },
      payload: { type: 'human.requested', caseId: ANNA },
    }
    const worldBefore = structuredClone(h.world)
    const eventBefore = structuredClone(event)
    react(Object.freeze(h.world), Object.freeze(event), h.deps)
    expect(h.world).toEqual(worldBefore)
    expect(event).toEqual(eventBefore)
  })
})

describe('S01: a whole Saturday, each reaction once', () => {
  it('plan, visit, part on order, then a person takes over and the automatic updates stop', () => {
    const h = s01().given({
      type: 'plan.proposed',
      caseId: ANNA,
      planId: PLAN,
      version: 1,
      understanding: ['No heating, F.28.'],
      steps: [],
      asks: [{ id: 'entry', kind: 'entry_consent', question: 'May the technician enter while you are out?' }],
      basedOnFacts: ['heating.status'],
      findingMediaIds: [],
    })
    const all: EventPayload[] = []
    all.push(...h.submit({ type: 'plan.confirmed', caseId: ANNA, planId: PLAN, version: 1, answers: { entry: 'guest_present' } }))
    h.given(boilerTicket, { type: 'ticket.dispatched', ticketId: BOILER, contractorId: KOWALCZYK, channelMessageId: 'wa' })
    const visit = win('2026-11-28T15:00:00.000Z', '2026-11-28T17:00:00.000Z')
    all.push(...h.submit({ type: 'ticket.scheduled', ticketId: BOILER, window: visit, source: 'contractor' }))
    all.push(...h.submit({ type: 'ticket.accepted', ticketId: BOILER, contractorId: KOWALCZYK }))
    h.at('2026-11-28T15:45:00.000Z')
    const report: EventPayload = {
      type: 'ticket.work_reported',
      ticketId: BOILER,
      contractorId: KOWALCZYK,
      outcome: 'needs_part',
      details: { followUpWindow: win('2026-11-30T07:00:00.000Z', '2026-11-30T09:00:00.000Z') },
      sourceMessageId: asId<MessageId>('wa-2'),
      confidence: 0.9,
    }
    all.push(...h.submit(report))
    h.at('2026-11-28T16:10:00.000Z')
    all.push(...h.submit({ type: 'facts.asserted', caseId: ANNA, assertions: [fact('guest.wants_to_move', true)], source: 'perception', wantsHuman: true }))
    all.push(...h.submit({ type: 'human.requested', caseId: ANNA }))
    all.push(...h.submit({ type: 'ticket.scheduled', ticketId: BOILER, window: win('2026-11-30T07:00:00.000Z', '2026-11-30T08:00:00.000Z'), source: 'staff' }))

    expect(all.map((p) => p.type)).toEqual(['facts.asserted', 'agent.message_sent', 'agent.message_sent', 'case.handed_over', 'agent.message_sent'])
    expect(ofType(all, 'case.handed_over')).toHaveLength(1)
    const texts = messagesOf(all).map((m) => m.text)
    expect(texts[0]).toMatch(/today between 16:00 and 18:00/)
    expect(texts[1]).toMatch(/a part is needed\. The next visit is on Monday 30 November between 08:00 and 10:00/)
    expect(texts[2]).toMatch(/reply here by 17:25\.$/)
  })
})
