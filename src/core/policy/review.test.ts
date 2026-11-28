import { describe, expect, it } from 'vitest'
import { asId, type CaseId, type CompensationRule, type Money, type PolicyRules, type PolicyVerdict } from '@core/contracts'
import { policyApi } from './index'
import {
  T0,
  caseFixture,
  compensationEntry,
  eur,
  inputFixture,
  millisAfter,
  minutesAfter,
  reservationFixture,
  rulesFixture,
  verificationEntry,
  type InputOptions,
} from './policy.fixtures'

/*
 * Defects found when reviewing the first version of the module. Each test failed against that version
 * (commit 17e7e75) and describes the behaviour that is right instead.
 */

function rulesWithMoney(change: Partial<PolicyRules['money']>): PolicyRules {
  const rules = rulesFixture()
  rules.money = { ...rules.money, ...change }
  return rules
}

function compensate(amount: Money, options: InputOptions & { category?: string } = {}): PolicyVerdict {
  const category = options.category ?? 'hot_water'
  const subject = { kind: 'compensation' as const, ruleId: 'comp_rule', amount, category }
  return policyApi.evaluate(inputFixture(subject, { ...options, case: options.case ?? caseFixture({ category }) }))
}

describe('review: the hard cap is floor(total x share) in exact arithmetic', () => {
  // 0.29 * 100_000 is 28999.999999999996 in floating point; the first version capped at 289.99 EUR.
  const rules = rulesWithMoney({ maxShareOfReservationTotal: 0.29, autoApproveMaxPerCase: eur(1_000_000), autoApproveMaxPerReservation: eur(1_000_000) })

  it('lets 29 % of 1,000.00 EUR through in full', () => {
    expect(compensate(eur(29_000), { rules })).toMatchObject({ outcome: 'allow', ruleIds: [] })
    expect(compensate(eur(29_001), { rules })).toMatchObject({ outcome: 'allow_clipped', clippedTo: eur(29_000) })
  })

  it('reads a reservation price only in EUR', () => {
    const inFrancs = reservationFixture({ totalPrice: { amountMinor: 100_000, currency: 'CHF' } as unknown as Money })
    expect(compensate(eur(100), { reservation: inFrancs }).outcome).toBe('deny')
  })
})

describe('review: the second-factor level applies to what the reservation is granted in total', () => {
  const expensive = reservationFixture({ totalPrice: eur(1_000_000) })

  it('is reached by a second, smaller compensation once the reservation is above it', () => {
    // 400.00 EUR approved in another case; 200.00 EUR more makes 600.00 EUR, above the level of 500.00 EUR.
    const sibling = caseFixture({ id: asId<CaseId>('case_2'), compensation: [compensationEntry(40_000, 'approved')] })
    const verdict = compensate(eur(20_000), { reservation: expensive, otherCases: [sibling] })
    expect(verdict.outcome).toBe('needs_staff_approval')
    expect(verdict.ruleIds).toContain('money.staff_second_factor')
  })

  it('bounds what the agent grants alone even where the auto limits are set above it', () => {
    const rules = rulesWithMoney({ autoApproveMaxPerCase: eur(80_000), autoApproveMaxPerReservation: eur(80_000) })
    const verdict = compensate(eur(60_000), { reservation: expensive, rules })
    expect(verdict.outcome).toBe('needs_staff_approval')
    expect(verdict.ruleIds).toContain('money.staff_second_factor')
  })
})

describe('review: a verification pass is not valid long before it happened', () => {
  it('rejects a pass dated far after now, while tolerating a clock reading taken just before it', () => {
    const passedTomorrow = caseFixture({ verifications: [verificationEntry('reveal_access_secret', 'passed', minutesAfter(T0, 24 * 60))] })
    expect(policyApi.verificationValid(passedTomorrow, 'reveal_access_secret', rulesFixture(), T0)).toBe(false)
    const passedJustAfter = caseFixture({ verifications: [verificationEntry('reveal_access_secret', 'passed', millisAfter(T0, 500))] })
    expect(policyApi.verificationValid(passedJustAfter, 'reveal_access_secret', rulesFixture(), T0)).toBe(true)
  })
})

describe('review: a compensation is judged by the category of its case', () => {
  it('does not apply the higher limit of another category named in the request', () => {
    // hot_water allows 50.00 EUR alone, cleanliness 80.00 EUR: a hot water case must not get 70.00 EUR alone.
    const hotWater = caseFixture({ category: 'hot_water' })
    const verdict = compensate(eur(7_000), { case: hotWater, category: 'cleanliness' })
    expect(verdict).toMatchObject({ outcome: 'deny', ruleIds: ['money.category_mismatch'] })
  })
})

describe('review: percent_of_nightly_rate is a share of the nightly rate', () => {
  it('uses the nightly rate of the reservation, which leaves out cleaning fee and tax', () => {
    // Arbio: total 809.94 EUR for 3 nights at 239.00 EUR, plus 70.00 EUR cleaning and 22.94 EUR tax.
    const rule: CompensationRule = { id: 'comp', when: { always: true }, kind: 'refund', basis: { type: 'percent_of_nightly_rate', percent: 25 }, offer: 'proactive' }
    const reservation = reservationFixture({ totalPrice: eur(80_994), nights: 3, nightlyRate: eur(23_900) })
    expect(policyApi.computeCompensation(rule, reservation, {})).toEqual(eur(5_975))
  })
})

describe('review: requiredFor makes a one-time code mandatory', () => {
  it('requires the code before the door code is sent again, even when the action rule forgot to name it', () => {
    const rules = rulesFixture()
    rules.systemActions.resend_access_code = { staffApproval: false }
    const verdict = policyApi.evaluate(inputFixture({ kind: 'system_action', action: 'resend_access_code' }, { rules }))
    expect(verdict).toMatchObject({ outcome: 'needs_guest_verification', verification: 'reveal_access_secret' })
  })
})

describe('review: a rule granted in a case is not granted a second time', () => {
  // The state fold lets a new compensation.proposed for a rule replace the granted entry, so a second grant
  // under the same rule would make the case record forget the first one and free its limits again.
  it('refuses a second request under a rule the case was already granted', () => {
    const granted = caseFixture({ compensation: [compensationEntry(1000, 'accepted', 'heating_comp')] })
    const subject = { kind: 'compensation' as const, ruleId: 'heating_comp', amount: eur(1000), category: 'hot_water' }
    expect(policyApi.evaluate(inputFixture(subject, { case: granted }))).toMatchObject({ outcome: 'deny', ruleIds: ['money.already_granted'] })
  })

  it('still judges another rule of the same case by the limits', () => {
    const granted = caseFixture({ compensation: [compensationEntry(1000, 'accepted', 'heating_comp')] })
    const subject = { kind: 'compensation' as const, ruleId: 'heating_voucher', amount: eur(1000), category: 'hot_water' }
    expect(policyApi.evaluate(inputFixture(subject, { case: granted })).outcome).toBe('allow')
  })
})
