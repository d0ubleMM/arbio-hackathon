import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, DecisionId, EffectId, Money } from '@core/contracts'
import { Harness, S01, S02, S06, fact, messagesOf, ofType, openCase } from './test-support'

const DANIEL = asId<CaseId>('case_s02')
const MARKUS = asId<CaseId>('case_s06')
const ANNA = asId<CaseId>('case_s01')
const eur = (whole: number): Money => ({ amountMinor: whole * 100, currency: 'EUR' })

/** S02: Daniel stands in the staircase of Studio 11, the agent wanted to resend his code and asked for the one-time code first. */
function s02AwaitingCode(): Harness {
  return new Harness()
    .at('2026-11-28T22:50:00.000Z')
    .given(
      ...openCase({ caseId: DANIEL, ...S02, language: 'en', playbookId: 'access' }, [
        fact('access.status', 'code_not_working'),
        fact('access.layer', 'apartment_door'),
      ]),
      {
        type: 'decision.recorded',
        caseId: DANIEL,
        decisionId: asId<DecisionId>('decision_s02'),
        allowed: [],
        chosen: { type: 'run_system_action', ruleId: 'resend_personal_code' },
        confidence: 0.9,
        rationale: 'code does not work',
        model: { provider: 'mock', model: 'rules' },
        policy: { outcome: 'needs_guest_verification', verification: 'reveal_access_secret', ruleIds: ['system.verification'], reasons: [] },
        executed: false,
        fallback: 'policy',
      },
      { type: 'verification.requested', caseId: DANIEL, purpose: 'reveal_access_secret', channel: 'sms', effectId: asId<EffectId>('effect_code') },
    )
}

describe('verification.completed', () => {
  it('S02: a passed code requests the waiting system action (resend the personal code), once', () => {
    const h = s02AwaitingCode()
    const produced = h.submit({ type: 'verification.completed', caseId: DANIEL, purpose: 'reveal_access_secret', ok: true, attempts: 1 })
    expect(ofType(produced, 'system_action.requested')).toMatchObject([
      { action: 'resend_access_code', ruleId: 'resend_personal_code', policy: { outcome: 'allow' } },
    ])
    // The code value never appears in an event: only the effect resolves it.
    expect(JSON.stringify(produced)).not.toMatch(/\b\d{4,8}\b/)
    expect(h.submit({ type: 'verification.completed', caseId: DANIEL, purpose: 'reveal_access_secret', ok: true, attempts: 1 })).toEqual([])
  })

  it('S02: a failed code offers a person instead of the code', () => {
    const h = s02AwaitingCode()
    const produced = h.submit({ type: 'verification.completed', caseId: DANIEL, purpose: 'reveal_access_secret', ok: false, attempts: 3 })
    expect(ofType(produced, 'system_action.requested')).toEqual([])
    expect(messagesOf(produced)).toMatchObject([{ kind: 'offer', text: expect.stringMatching(/could not confirm the code/) }])
    expect(ofType(produced, 'human.offered')).toHaveLength(1)
  })
})

describe('system_action.completed', () => {
  function s06(): Harness {
    return new Harness().given(
      ...openCase({ caseId: MARKUS, reservationId: S06.lateReservationId, unitId: S06.unitId, buildingId: S06.buildingId, language: 'de', playbookId: 'late_checkout' }),
    )
  }

  it('S06: a granted late check-out is confirmed in German with the playbook text', () => {
    const produced = s06().submit({ type: 'system_action.completed', caseId: MARKUS, action: 'grant_late_checkout', ruleId: 'grant_late_checkout', ok: true })
    expect(messagesOf(produced)).toMatchObject([{ kind: 'info', text: expect.stringMatching(/^Gute Nachricht: Du kannst bis zur gewünschten Uhrzeit bleiben/) }])
  })

  it('S06: a failed precondition gets the playbook refusal, a technical failure an offer of a person', () => {
    const refused = s06().submit({
      type: 'system_action.completed',
      caseId: MARKUS,
      action: 'grant_late_checkout',
      ruleId: 'grant_late_checkout',
      ok: false,
      detail: 'precondition_failed',
    })
    expect(messagesOf(refused)[0]?.text).toMatch(/^Es tut mir leid, ein späterer Check-out klappt diesmal nicht/)

    const failed = s06().submit({ type: 'system_action.completed', caseId: MARKUS, action: 'grant_late_checkout', ruleId: 'grant_late_checkout', ok: false, detail: 'delivery_failed' })
    expect(messagesOf(failed)[0]?.text).toMatch(/^Das hat eben nicht automatisch geklappt/)
    expect(ofType(failed, 'human.offered')).toHaveLength(1)
  })
})

describe('compensation.answered', () => {
  function s01Offered(): Harness {
    return new Harness().given(
      ...openCase({ caseId: ANNA, ...S01, language: 'en', playbookId: 'heating' }),
      { type: 'guest.message_received', caseId: ANNA, messageId: asId('message_claim'), via: 'chat', text: 'I would like a refund for last night.', mediaIds: [] },
      {
        type: 'compensation.proposed',
        caseId: ANNA,
        ruleId: 'comp_heating_per_night',
        kind: 'refund',
        requested: eur(35),
        policy: { outcome: 'allow', ruleIds: [], reasons: [] },
      },
      { type: 'compensation.decided', caseId: ANNA, ruleId: 'comp_heating_per_night', approved: true, amount: eur(35), by: 'policy' },
      { type: 'compensation.offered', caseId: ANNA, ruleId: 'comp_heating_per_night', amount: eur(35) },
    )
  }

  it('S01: accepting money without a valid one-time code asks for one', () => {
    const h = s01Offered()
    const produced = h.submit({ type: 'compensation.answered', caseId: ANNA, ruleId: 'comp_heating_per_night', accepted: true })
    expect(ofType(produced, 'verification.requested')).toMatchObject([{ purpose: 'accept_compensation' }])
    // Already pending: not asked twice.
    expect(h.submit({ type: 'compensation.answered', caseId: ANNA, ruleId: 'comp_heating_per_night', accepted: true })).toEqual([])
  })

  it('S01: with a valid code, or when the guest declines, nothing is asked', () => {
    const verified = s01Offered().given(
      { type: 'verification.requested', caseId: ANNA, purpose: 'accept_compensation', channel: 'sms', effectId: asId<EffectId>('effect_comp') },
      { type: 'verification.completed', caseId: ANNA, purpose: 'accept_compensation', ok: true, attempts: 1 },
    )
    expect(verified.submit({ type: 'compensation.answered', caseId: ANNA, ruleId: 'comp_heating_per_night', accepted: true })).toEqual([])
    expect(s01Offered().submit({ type: 'compensation.answered', caseId: ANNA, ruleId: 'comp_heating_per_night', accepted: false })).toEqual([])
  })
})
