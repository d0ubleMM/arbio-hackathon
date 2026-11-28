import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, ContractorId, Money, QuestionAsked, QuestionId, StaffId, TicketId } from '@core/contracts'
import { Harness, S01, S06, messagesOf, ofType, openCase } from './test-support'

const ANNA = asId<CaseId>('case_s01')
const MARKUS = asId<CaseId>('case_s06')
const LENA = asId<StaffId>('80204b2637f39f058f9823c3')
const Q = asId<QuestionId>('question_s01')
const eur = (whole: number): Money => ({ amountMinor: whole * 100, currency: 'EUR' })

function asked(over: Partial<QuestionAsked>): QuestionAsked {
  return {
    type: 'question.asked',
    questionId: Q,
    caseIds: [ANNA],
    kind: 'approval',
    subject: { kind: 'free' },
    team: 'guest_experience',
    urgency: 'now',
    text: 'Approve?',
    why: 'above the limit',
    bundleKey: 'bundle',
    scopeHint: { level: 'global' },
    ...over,
  }
}

const BOILER = asId<TicketId>('ticket_boiler')

/**
 * S01, Saturday afternoon: two nights without heating, the refund is above what the agent may grant alone.
 * The boiler ticket went to the technician (fix first: only then is compensation on the table).
 */
function s01AwaitingApproval(): Harness {
  return new Harness().given(
    ...openCase({ caseId: ANNA, ...S01, language: 'en', playbookId: 'heating' }),
    { type: 'guest.message_received', caseId: ANNA, messageId: asId('message_claim'), via: 'chat', text: 'I would like a refund for last night.', mediaIds: [] },
    {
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
    },
    { type: 'ticket.dispatched', ticketId: BOILER, contractorId: asId<ContractorId>('ctr-kowalczyk'), channelMessageId: 'wa-1' },
    {
      type: 'compensation.proposed',
      caseId: ANNA,
      ruleId: 'comp_heating_per_night',
      kind: 'refund',
      requested: eur(70),
      policy: { outcome: 'needs_staff_approval', approverTeam: 'guest_experience', ruleIds: ['money.auto_limit_case'], reasons: [] },
    },
    asked({ subject: { kind: 'compensation', ruleId: 'comp_heating_per_night' }, amount: eur(70) }),
  )
}

describe('question.answered', () => {
  it('S01: an approved compensation is decided by that staff member, offered, and the guest gets the offer', () => {
    const h = s01AwaitingApproval()
    const produced = h.submit({
      type: 'question.answered',
      questionId: Q,
      staffId: LENA,
      via: 'tap',
      answerText: 'ok',
      understoodAs: 'Approve 70 EUR',
      decision: 'approve',
      store: { as: 'none', scope: { level: 'case' } },
    })
    expect(ofType(produced, 'compensation.decided')).toEqual([
      { type: 'compensation.decided', caseId: ANNA, ruleId: 'comp_heating_per_night', approved: true, amount: eur(70), by: LENA },
    ])
    expect(ofType(produced, 'compensation.offered')).toMatchObject([{ amount: eur(70) }])
    expect(messagesOf(produced)).toMatchObject([{ kind: 'offer', text: expect.stringContaining('€70.00 as a refund') }])
    expect(h.world.cases[ANNA]?.compensation[0]?.status).toBe('offered')
    // The same answer stored twice is not a second offer.
    expect(
      h.submit({ type: 'question.answered', questionId: Q, staffId: LENA, via: 'tap', answerText: 'ok', understoodAs: 'x', decision: 'approve', store: { as: 'none', scope: { level: 'case' } } }),
    ).toEqual([])
  })

  it('S01: staff can approve a different amount', () => {
    const produced = s01AwaitingApproval().submit({
      type: 'question.answered',
      questionId: Q,
      staffId: LENA,
      via: 'voice',
      answerText: 'give her 50',
      understoodAs: 'Approve 50 EUR',
      decision: 'approve',
      amount: eur(50),
      store: { as: 'precedent', scope: { level: 'global' } },
    })
    expect(ofType(produced, 'compensation.offered')).toMatchObject([{ amount: eur(50) }])
  })

  it('S01: a rejection is recorded and the waiting guest hears that we go on, without the amount', () => {
    const produced = s01AwaitingApproval().submit({
      type: 'question.answered',
      questionId: Q,
      staffId: LENA,
      via: 'tap',
      answerText: 'no',
      understoodAs: 'Reject',
      decision: 'reject',
      store: { as: 'none', scope: { level: 'case' } },
    })
    expect(ofType(produced, 'compensation.decided')).toMatchObject([{ approved: false, by: LENA }])
    expect(ofType(produced, 'compensation.offered')).toEqual([])
    const [status] = messagesOf(produced)
    expect(status?.text).toMatch(/^Thank you for waiting/)
    expect(status?.text).not.toMatch(/70|€|refund/)
  })

  it('S06: an approved late check-out is requested with the approval on record; a rejection gets the playbook refusal', () => {
    const base = (): Harness =>
      new Harness().given(
        ...openCase({ caseId: MARKUS, reservationId: S06.lateReservationId, unitId: S06.unitId, buildingId: S06.buildingId, language: 'de', playbookId: 'late_checkout' }),
        asked({ caseIds: [MARKUS], kind: 'approval', subject: { kind: 'system_action', ruleId: 'grant_late_checkout' }, team: 'guest_comms' }),
      )
    const approved = base().submit({
      type: 'question.answered',
      questionId: Q,
      staffId: LENA,
      via: 'tap',
      answerText: 'ja',
      understoodAs: 'Approve',
      decision: 'approve',
      store: { as: 'none', scope: { level: 'case' } },
    })
    expect(ofType(approved, 'system_action.requested')).toMatchObject([{ caseId: MARKUS, action: 'grant_late_checkout', ruleId: 'grant_late_checkout', policy: { outcome: 'allow' } }])
    expect(messagesOf(approved)[0]?.text).toMatch(/^Danke fürs Warten/)

    const rejected = base().submit({
      type: 'question.answered',
      questionId: Q,
      staffId: LENA,
      via: 'tap',
      answerText: 'nein',
      understoodAs: 'Reject',
      decision: 'reject',
      store: { as: 'none', scope: { level: 'case' } },
    })
    expect(ofType(rejected, 'system_action.requested')).toEqual([])
    expect(messagesOf(rejected)).toMatchObject([{ text: expect.stringMatching(/^Es tut mir leid, ein späterer Check-out klappt diesmal nicht/) }])
  })

  it('S01: a knowledge answer tells each waiting case that we go on, but not a case that still waits for another answer', () => {
    const OTHER = asId<QuestionId>('question_other')
    const answer = {
      type: 'question.answered' as const,
      questionId: Q,
      staffId: LENA,
      via: 'text' as const,
      answerText: 'hallway cupboard',
      understoodAs: 'The heater is in the hallway cupboard',
      value: 'hallway cupboard',
      store: { as: 'fact' as const, scope: { level: 'unit' as const, unitId: S01.unitId, buildingId: S01.buildingId } },
    }
    const single = new Harness().given(
      ...openCase({ caseId: ANNA, ...S01, language: 'en', playbookId: 'heating' }),
      asked({ kind: 'knowledge', subject: { kind: 'unit_attribute', attributeKey: 'equipment.electric_heater.location', unitId: S01.unitId } }),
    )
    expect(messagesOf(single.submit(answer))).toMatchObject([{ caseId: ANNA, kind: 'status' }])

    const two = new Harness().given(
      ...openCase({ caseId: ANNA, ...S01, language: 'en', playbookId: 'heating' }),
      asked({ kind: 'knowledge', subject: { kind: 'free' } }),
      asked({ questionId: OTHER, kind: 'knowledge', subject: { kind: 'free' }, bundleKey: 'other' }),
    )
    expect(two.submit(answer)).toEqual([])
  })
})
