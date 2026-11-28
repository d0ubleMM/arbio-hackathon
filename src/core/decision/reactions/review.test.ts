import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, ContractorId, DecisionId, EffectId, MessageId, Money, QuestionId, StaffId, TicketCreated, TicketId } from '@core/contracts'
import { interpretExternalText } from '@adapters/mock/external'
import { Harness, S01, S02, S09, fact, messagesOf, ofType, openCase, win } from './test-support'

/** Second-review findings: each test reproduces a defect of the first version on Arbio's situations. */

const ANNA = asId<CaseId>('case_s01')
const DANIEL = asId<CaseId>('case_s02')
const HENRIK = asId<CaseId>('case_s09')
const BOILER = asId<TicketId>('ticket_boiler')
const KOWALCZYK = asId<ContractorId>('ctr-kowalczyk')
const LENA = asId<StaffId>('80204b2637f39f058f9823c3')
const Q = asId<QuestionId>('question_comp')
const eur = (whole: number): Money => ({ amountMinor: whole * 100, currency: 'EUR' })

function boilerTicket(): TicketCreated {
  return {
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
}

describe('review: the pending system action after a one-time code', () => {
  it('S02: the decision module records run_system_action as executed when it asked for the code; the passed code still resends it', () => {
    const h = new Harness().at('2026-11-28T22:50:00.000Z').given(
      ...openCase({ caseId: DANIEL, ...S02, language: 'en', playbookId: 'access' }, [
        fact('access.status', 'code_not_working', 'guest_confirmed'),
        fact('access.layer', 'apartment_door', 'guest_confirmed'),
      ]),
      // What decision.step records: the policy did not deny, so there is no fallback and executed is true.
      {
        type: 'decision.recorded',
        caseId: DANIEL,
        decisionId: asId<DecisionId>('decision_s02'),
        allowed: [{ type: 'run_system_action', ruleId: 'resend_personal_code' }],
        chosen: { type: 'run_system_action', ruleId: 'resend_personal_code' },
        confidence: 0.9,
        rationale: 'code does not work',
        model: { provider: 'mock', model: 'rules' },
        policy: { outcome: 'needs_guest_verification', verification: 'reveal_access_secret', ruleIds: ['system.verification'], reasons: [] },
        executed: true,
      },
      { type: 'verification.requested', caseId: DANIEL, purpose: 'reveal_access_secret', channel: 'sms', effectId: asId<EffectId>('effect_code') },
    )
    const produced = h.submit({ type: 'verification.completed', caseId: DANIEL, purpose: 'reveal_access_secret', ok: true, attempts: 1 })
    expect(ofType(produced, 'system_action.requested')).toMatchObject([{ action: 'resend_access_code', ruleId: 'resend_personal_code' }])
    expect(h.submit({ type: 'verification.completed', caseId: DANIEL, purpose: 'reveal_access_secret', ok: true, attempts: 1 })).toEqual([])
  })
})

describe('review: a staff approval never lifts the money limits of the policy', () => {
  function s01AwaitingApproval(requested: Money): Harness {
    return new Harness().at('2026-11-28T16:30:00.000Z').given(
      ...openCase({ caseId: ANNA, ...S01, language: 'en', playbookId: 'heating' }),
      { type: 'guest.message_received', caseId: ANNA, messageId: asId('message_claim'), via: 'chat', text: 'I would like a refund for last night.', mediaIds: [] },
      boilerTicket(),
      { type: 'ticket.dispatched', ticketId: BOILER, contractorId: KOWALCZYK, channelMessageId: 'wa-1' },
      {
        type: 'compensation.proposed',
        caseId: ANNA,
        ruleId: 'comp_heating_per_night',
        kind: 'refund',
        requested,
        policy: { outcome: 'needs_staff_approval', approverTeam: 'guest_experience', ruleIds: ['money.auto_limit_case'], reasons: [] },
      },
      {
        type: 'question.asked',
        questionId: Q,
        caseIds: [ANNA],
        kind: 'approval',
        subject: { kind: 'compensation', ruleId: 'comp_heating_per_night' },
        team: 'guest_experience',
        urgency: 'now',
        text: 'Approve?',
        why: 'above the limit',
        bundleKey: 'bundle',
        amount: requested,
        scopeHint: { level: 'global' },
      },
    )
  }

  const approve = (amount?: Money) => ({
    type: 'question.answered' as const,
    questionId: Q,
    staffId: LENA,
    via: 'tap' as const,
    answerText: 'ok',
    understoodAs: 'Approve',
    decision: 'approve' as const,
    ...(amount === undefined ? {} : { amount }),
    store: { as: 'none' as const, scope: { level: 'case' as const } },
  })

  it('S01: Guest Experience typing 400 EUR offers no more than the hard cap of the booking (209.77 EUR)', () => {
    const produced = s01AwaitingApproval(eur(80)).submit(approve(eur(400)))
    expect(ofType(produced, 'compensation.decided')).toMatchObject([{ approved: true, amount: { amountMinor: 20977 }, by: LENA }])
    expect(ofType(produced, 'compensation.offered')).toMatchObject([{ amount: { amountMinor: 20977 } }])
    expect(messagesOf(produced).map((m) => m.text).join(' ')).not.toMatch(/400/)
  })

  it('S01: a tap on approve without an amount grants the asked amount when it fits the cap', () => {
    const produced = s01AwaitingApproval(eur(80)).submit(approve())
    expect(ofType(produced, 'compensation.offered')).toMatchObject([{ amount: eur(80) }])
  })

  it('S01: without a dispatched fix (fix first) a staff approval offers nothing', () => {
    const h = new Harness().given(
      ...openCase({ caseId: ANNA, ...S01, language: 'en', playbookId: 'heating' }),
      { type: 'guest.message_received', caseId: ANNA, messageId: asId('message_claim'), via: 'chat', text: 'I would like a refund for last night.', mediaIds: [] },
      {
        type: 'compensation.proposed',
        caseId: ANNA,
        ruleId: 'comp_heating_per_night',
        kind: 'refund',
        requested: eur(80),
        policy: { outcome: 'needs_staff_approval', ruleIds: [], reasons: [] },
      },
      {
        type: 'question.asked',
        questionId: Q,
        caseIds: [ANNA],
        kind: 'approval',
        subject: { kind: 'compensation', ruleId: 'comp_heating_per_night' },
        team: 'guest_experience',
        urgency: 'now',
        text: 'Approve?',
        why: 'x',
        bundleKey: 'b',
        amount: eur(80),
        scopeHint: { level: 'global' },
      },
    )
    const produced = h.submit(approve())
    expect(ofType(produced, 'compensation.offered')).toEqual([])
    expect(ofType(produced, 'compensation.decided')).toEqual([])
  })
})

describe('review: ticket times', () => {
  function s01Scheduled(): Harness {
    return new Harness().given(
      ...openCase({ caseId: ANNA, ...S01, language: 'en', playbookId: 'heating' }, [fact('heating.status', 'all_cold')]),
      boilerTicket(),
      { type: 'ticket.dispatched', ticketId: BOILER, contractorId: KOWALCZYK, channelMessageId: 'wa-1' },
      { type: 'ticket.accepted', ticketId: BOILER, contractorId: KOWALCZYK },
      { type: 'ticket.scheduled', ticketId: BOILER, window: win('2026-11-28T15:00:00.000Z', '2026-11-28T17:00:00.000Z'), source: 'contractor' },
    )
  }

  it('S01: a technician who came early and found nobody home does not make the old window the "new visit"', () => {
    const h = s01Scheduled().at('2026-11-28T14:50:00.000Z')
    const produced = h.submit({
      type: 'ticket.work_reported',
      ticketId: BOILER,
      contractorId: KOWALCZYK,
      outcome: 'no_access',
      details: {},
      sourceMessageId: asId<MessageId>('wa-in-1'),
      confidence: 0.9,
    })
    const [message] = messagesOf(produced)
    expect(message?.text).not.toMatch(/16:00/)
    expect(message?.text).toMatch(/at the latest/)
  })

  it('S01: the part arrives Monday: the follow-up window the report names is the next visit', () => {
    const h = s01Scheduled().at('2026-11-28T15:45:00.000Z')
    const produced = h.submit({
      type: 'ticket.work_reported',
      ticketId: BOILER,
      contractorId: KOWALCZYK,
      outcome: 'needs_part',
      details: { partNeeded: 'ignition electrode', followUpWindow: win('2026-11-30T07:00:00.000Z', '2026-11-30T09:00:00.000Z') },
      sourceMessageId: asId<MessageId>('wa-in-2'),
      confidence: 0.9,
    })
    expect(messagesOf(produced)[0]?.text).toMatch(/next visit is on Monday 30 November between 08:00 and 10:00/)
  })

  it('S09: a merge across flats still says until when the guest hears from us', () => {
    const LOFT_CASE = asId<CaseId>('case_loft')
    const T1 = asId<TicketId>('ticket_router_12')
    const T2 = asId<TicketId>('ticket_router_loft')
    const wifiTicket = (ticketId: TicketId, caseId: CaseId, unitId: TicketCreated['scope']): TicketCreated => ({
      ...boilerTicket(),
      ticketId,
      caseIds: [caseId],
      scope: unitId,
      category: 'wifi',
      priority: 'high',
      needsAccess: false,
      derivedFrom: { playbookId: 'wifi', playbookVersion: 1, workRuleId: 'repair_wifi' },
      dedupeKey: `${ticketId}`,
    })
    const h = new Harness().given(
      ...openCase({ caseId: HENRIK, ...S09, language: 'en', playbookId: 'wifi' }),
      ...openCase({ caseId: LOFT_CASE, reservationId: asId('rsv-844fbcc19919'), unitId: asId('unt-01c572fed84c'), buildingId: S09.buildingId, language: 'de', playbookId: 'wifi' }),
      wifiTicket(T1, HENRIK, { level: 'unit', unitId: S09.unitId, buildingId: S09.buildingId }),
      wifiTicket(T2, LOFT_CASE, { level: 'unit', unitId: asId('unt-01c572fed84c'), buildingId: S09.buildingId }),
    )
    const produced = h.submit({ type: 'ticket.merged', survivorTicketId: T1, mergedTicketIds: [T2], scope: { level: 'building', buildingId: S09.buildingId }, reason: 'same outage' })
    const texts = messagesOf(produced).map((m) => m.text)
    expect(texts).toHaveLength(2)
    for (const text of texts) expect(text).toMatch(/\d{2}:\d{2}/)
    // A third flat joining later is told; the two that know already are not told again.
    expect(h.at('2026-11-28T10:00:00.000Z').submit({ type: 'ticket.merged', survivorTicketId: T1, mergedTicketIds: [T2], scope: { level: 'building', buildingId: S09.buildingId }, reason: 'again' })).toEqual([])
  })
})

describe('review: holding times at the end of the shift', () => {
  it('S01: suspicious media at 22:55 Berlin is not promised a review at 23:10, when the office is closed', () => {
    const h = new Harness().at('2026-11-28T21:55:00.000Z').given(...openCase({ caseId: ANNA, ...S01, language: 'en', playbookId: 'heating' }))
    const produced = h.submit({
      type: 'media.analyzed',
      caseId: ANNA,
      mediaId: asId('media_1'),
      purpose: 'device_error',
      verdict: 'suspicious',
      sameRoom: false,
      findings: [],
      comparedWith: [],
      openPoints: [],
      model: { provider: 'mock', model: 'rules' },
    })
    const [message] = messagesOf(produced)
    expect(message?.text).toMatch(/07:15 tomorrow/)
  })
})

describe('review: S09 end to end with the mock interpreter', () => {
  it('S09: the status page at 10:50 tells the open wifi case of Kanalblick 1.2 about the area outage and the fix within 3 hours', () => {
    const h = new Harness().at('2026-11-28T09:50:00.000Z').given(
      ...openCase({ caseId: HENRIK, ...S09, language: 'en', playbookId: 'wifi' }, [fact('wifi.status', 'no_internet')]),
      {
        type: 'external.message_received',
        messageId: asId<MessageId>('sim-s09-status'),
        party: { name: 'Status page', role: 'system' },
        channel: 'web',
        text: "The provider's status page shows a fiber outage in 12047 Berlin Neukölln, expected fix 13:00.",
        relatesTo: { unitId: S09.unitId, buildingId: S09.buildingId },
        mediaIds: [],
      },
    )
    const read = interpretExternalText({
      text: "The provider's status page shows a fiber outage in 12047 Berlin Neukölln, expected fix 13:00.",
      partyRole: 'system',
      nowLocal: '2026-11-28T10:50:00',
      timezone: 'Europe/Berlin',
      openCategories: ['wifi'],
    })
    const produced = h.submit({
      type: 'external.message_interpreted',
      messageId: asId<MessageId>('sim-s09-status'),
      intent: read.intent,
      ...(read.category === undefined ? {} : { category: read.category }),
      summary: read.summary,
      options: read.options,
      requiresDecision: read.requiresDecision,
      confidence: read.confidence,
    })
    expect(ofType(produced, 'facts.asserted')).toMatchObject([
      {
        caseId: HENRIK,
        assertions: [
          { key: 'wifi.area_outage', value: true, provenance: 'system' },
          { key: 'repair.expected_fix', value: 'within_3_hours', provenance: 'system' },
        ],
      },
    ])
    expect(h.world.cases[HENRIK]?.facts['wifi.area_outage']?.value).toBe(true)
  })
})

describe('review: a guest who asks for a person after the case was closed', () => {
  it('S01: human.requested on a resolved case still reaches a person', () => {
    const h = new Harness().given(
      ...openCase({ caseId: ANNA, ...S01, language: 'en', playbookId: 'heating' }),
      { type: 'case.resolved', caseId: ANNA, confirmedBy: 'timeout' },
    )
    const produced = h.submit({ type: 'human.requested', caseId: ANNA })
    expect(ofType(produced, 'case.handed_over')).toMatchObject([{ reason: 'guest_requested' }])
    expect(messagesOf(produced)).toMatchObject([{ kind: 'holding' }])
  })
})

