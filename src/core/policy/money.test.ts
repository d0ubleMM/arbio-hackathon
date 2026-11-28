import { describe, expect, it } from 'vitest'
import { asId, type CaseId, type CaseState, type CompensationState, type Money, type PolicyRules, type PolicyVerdict, type RuleEffect } from '@core/contracts'
import { policyApi } from './index'
import {
  OTHER_RESERVATION_ID,
  caseFixture,
  compensationEntry,
  deepFreeze,
  eur,
  inputFixture,
  reservationFixture,
  rulesFixture,
  worldFixture,
  type InputOptions,
} from './policy.fixtures'

/*
 * Fixture limits: reservation total 1,000.00 EUR, hard cap 30 % = 300.00 EUR, 50.00 EUR per case
 * (cleanliness 80.00, wifi 20.00), 150.00 EUR per reservation. The cases under test are "hot_water".
 */

interface RequestOptions extends InputOptions {
  category?: string
}

/** A request in the category of its case: the case gets the category of the request unless one is given. */
function request(amount: Money, options: RequestOptions = {}): PolicyVerdict {
  const category = options.category ?? 'hot_water'
  const subject = { kind: 'compensation' as const, ruleId: 'requested_rule', amount, category }
  return policyApi.evaluate(inputFixture(subject, { ...options, case: options.case ?? caseFixture({ category }) }))
}

function outcomeFor(amountMinor: number, options: RequestOptions = {}): PolicyVerdict['outcome'] {
  return request(eur(amountMinor), options).outcome
}

/** Another case of the same reservation with compensation already granted. */
function siblingCase(id: string, ...compensation: CompensationState[]): CaseState {
  return caseFixture({ id: asId<CaseId>(id), compensation })
}

function rulesWithMoney(change: Partial<PolicyRules['money']>): PolicyRules {
  const rules = rulesFixture()
  rules.money = { ...rules.money, ...change }
  return rules
}

/** Auto limits and approval levels far above the hard cap, so that only the hard cap decides. */
const onlyHardCap = (): PolicyRules =>
  rulesWithMoney({
    autoApproveMaxPerCase: eur(10_000_000),
    autoApproveMaxPerReservation: eur(10_000_000),
    staffSecondFactorAbove: eur(10_000_000),
    seniorApprovalAbove: eur(10_000_000),
  })

function approvedLimit(category: string, max: number): RuleEffect {
  return { kind: 'auto_approve_compensation', category, max: eur(max) }
}

describe('compensation: auto limit per case', () => {
  it('allows an amount up to the limit and nothing above it', () => {
    expect(request(eur(1))).toMatchObject({ outcome: 'allow', ruleIds: [] })
    expect(outcomeFor(4999)).toBe('allow')
    expect(outcomeFor(5000)).toBe('allow')
    expect(request(eur(5001))).toMatchObject({ outcome: 'needs_staff_approval', ruleIds: ['money.auto_limit_case'] })
  })

  it('allows an amount of zero', () => {
    expect(outcomeFor(0)).toBe('allow')
  })

  it('uses the per-category limit where one exists, whether higher or lower', () => {
    expect(outcomeFor(8000, { category: 'cleanliness' })).toBe('allow')
    expect(outcomeFor(8001, { category: 'cleanliness' })).toBe('needs_staff_approval')
    expect(outcomeFor(2000, { category: 'wifi' })).toBe('allow')
    expect(request(eur(2001), { category: 'wifi' })).toMatchObject({ outcome: 'needs_staff_approval', ruleIds: ['money.auto_limit_case'] })
  })

  it('falls back to the default for a category without an entry', () => {
    expect(outcomeFor(5000, { category: 'noise' })).toBe('allow')
    expect(outcomeFor(5001, { category: 'noise' })).toBe('needs_staff_approval')
  })

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'])('treats the category "%s" like any other without an entry', (category) => {
    expect(outcomeFor(5000, { category })).toBe('allow')
    expect(outcomeFor(5001, { category })).toBe('needs_staff_approval')
  })

  it('grants nothing alone when the limit is zero', () => {
    const rules = rulesWithMoney({ autoApproveMaxPerCase: eur(0) })
    expect(outcomeFor(1, { rules })).toBe('needs_staff_approval')
    expect(outcomeFor(0, { rules })).toBe('allow')
  })

  it('counts what was already granted in the same case', () => {
    const withGrant = caseFixture({ compensation: [compensationEntry(3000, 'accepted', 'first_rule')] })
    expect(outcomeFor(2000, { case: withGrant })).toBe('allow')
    expect(request(eur(2001), { case: withGrant })).toMatchObject({ outcome: 'needs_staff_approval', ruleIds: ['money.auto_limit_case'] })
  })

  it('leaves nothing once the limit is used up', () => {
    const usedUp = caseFixture({ compensation: [compensationEntry(2000, 'approved', 'a'), compensationEntry(3000, 'offered', 'b')] })
    expect(outcomeFor(1, { case: usedUp })).toBe('needs_staff_approval')
  })

  const COUNTED: [CompensationState['status'], boolean][] = [
    ['proposed', false],
    ['approved', true],
    ['rejected', false],
    ['offered', true],
    ['accepted', true],
    ['declined', false],
  ]

  it.each(COUNTED)('compensation with status %s counts as granted: %s', (status, counts) => {
    const earlier = caseFixture({ compensation: [compensationEntry(5000, status, 'earlier_rule')] })
    expect(outcomeFor(1, { case: earlier })).toBe(counts ? 'needs_staff_approval' : 'allow')
  })

  it('counts the decided amount, and the requested one while no amount is recorded', () => {
    const clippedEarlier: CompensationState = { ...compensationEntry(1000, 'accepted'), requested: eur(9000) }
    const undecided: CompensationState = { ruleId: 'r', kind: 'refund', requested: eur(4000), status: 'approved', at: compensationEntry(0).at }
    expect(outcomeFor(4000, { case: caseFixture({ compensation: [clippedEarlier] }) })).toBe('allow')
    expect(outcomeFor(4001, { case: caseFixture({ compensation: [clippedEarlier] }) })).toBe('needs_staff_approval')
    expect(outcomeFor(1000, { case: caseFixture({ compensation: [undecided] }) })).toBe('allow')
    expect(outcomeFor(1001, { case: caseFixture({ compensation: [undecided] }) })).toBe('needs_staff_approval')
  })
})

describe('compensation: rules approved by staff', () => {
  it('raise the auto limit of their category to their maximum', () => {
    const approvedRules = [approvedLimit('hot_water', 9000)]
    expect(request(eur(9000), { approvedRules })).toMatchObject({ outcome: 'allow', ruleIds: ['money.approved_rule'] })
    expect(request(eur(9001), { approvedRules })).toMatchObject({ outcome: 'needs_staff_approval', ruleIds: ['money.auto_limit_case'] })
  })

  it('are named in the verdict only where they decide', () => {
    const approvedRules = [approvedLimit('hot_water', 9000)]
    // Within the ordinary limit the rule is not needed; above its own maximum it does not help.
    expect(request(eur(5000), { approvedRules })).toMatchObject({ outcome: 'allow', ruleIds: [] })
    expect(request(eur(5001), { approvedRules })).toMatchObject({ outcome: 'allow', ruleIds: ['money.approved_rule'] })
    expect(request(eur(9001), { approvedRules }).ruleIds).not.toContain('money.approved_rule')
    // With 30.00 EUR already granted, the ordinary limit leaves 20.00 EUR: from there on the rule decides.
    const withGrant = caseFixture({ compensation: [compensationEntry(3000)] })
    expect(request(eur(2000), { approvedRules, case: withGrant })).toMatchObject({ outcome: 'allow', ruleIds: [] })
    expect(request(eur(2001), { approvedRules, case: withGrant })).toMatchObject({ outcome: 'allow', ruleIds: ['money.approved_rule'] })
  })

  it('do not apply to other categories', () => {
    const approvedRules = [approvedLimit('cleanliness', 12_000)]
    expect(outcomeFor(5001, { approvedRules })).toBe('needs_staff_approval')
    expect(outcomeFor(12_000, { approvedRules, category: 'cleanliness' })).toBe('allow')
    expect(outcomeFor(12_001, { approvedRules, category: 'cleanliness' })).toBe('needs_staff_approval')
  })

  it('never lower a limit', () => {
    const approvedRules = [approvedLimit('hot_water', 1000), approvedLimit('cleanliness', 100)]
    expect(request(eur(5000), { approvedRules })).toMatchObject({ outcome: 'allow', ruleIds: [] })
    expect(outcomeFor(5001, { approvedRules })).toBe('needs_staff_approval')
    expect(outcomeFor(8000, { approvedRules, category: 'cleanliness' })).toBe('allow')
  })

  it('take the highest maximum when several exist for one category', () => {
    const approvedRules = [approvedLimit('hot_water', 7000), approvedLimit('hot_water', 9000), approvedLimit('hot_water', 6000)]
    expect(outcomeFor(9000, { approvedRules })).toBe('allow')
    expect(outcomeFor(9001, { approvedRules })).toBe('needs_staff_approval')
  })

  it('raise the limit of the case but not the limit of the reservation', () => {
    const approvedRules = [approvedLimit('hot_water', 20_000)]
    expect(outcomeFor(15_000, { approvedRules })).toBe('allow')
    expect(request(eur(15_001), { approvedRules })).toMatchObject({
      outcome: 'needs_staff_approval',
      ruleIds: ['money.approved_rule', 'money.auto_limit_reservation'],
    })
  })

  it('still count what was already granted in the case', () => {
    const withGrant = caseFixture({ compensation: [compensationEntry(3000)] })
    const approvedRules = [approvedLimit('hot_water', 9000)]
    expect(outcomeFor(6000, { case: withGrant, approvedRules })).toBe('allow')
    expect(outcomeFor(6001, { case: withGrant, approvedRules })).toBe('needs_staff_approval')
  })

  it('are ignored when their amount is not an amount or they are of another kind', () => {
    const broken = [-1, 9000.5, Number.NaN, Number.POSITIVE_INFINITY].map((max) => approvedLimit('hot_water', max))
    const otherKind: RuleEffect = { kind: 'auto_answer', key: 'hot_water', value: 99_999, scope: { level: 'global' } }
    const wrongCurrency = { kind: 'auto_approve_compensation', category: 'hot_water', max: { amountMinor: 9000, currency: 'USD' } } as unknown as RuleEffect
    const approvedRules = [...broken, otherKind, wrongCurrency]
    expect(request(eur(5000), { approvedRules })).toMatchObject({ outcome: 'allow', ruleIds: [] })
    expect(outcomeFor(5001, { approvedRules })).toBe('needs_staff_approval')
  })
})

describe('compensation: auto limit per reservation, across cases', () => {
  it('adds up what all cases of the reservation were granted', () => {
    // 60.00 + 50.00 granted elsewhere: 40.00 EUR of the 150.00 EUR are left.
    const otherCases = [siblingCase('case_a', compensationEntry(6000, 'accepted')), siblingCase('case_b', compensationEntry(5000, 'offered'))]
    expect(outcomeFor(4000, { otherCases })).toBe('allow')
    expect(request(eur(4001), { otherCases })).toMatchObject({ outcome: 'needs_staff_approval', ruleIds: ['money.auto_limit_reservation'] })
  })

  it('adds the grants of the case itself to those of the other cases', () => {
    const own = caseFixture({ compensation: [compensationEntry(1000, 'approved')] })
    const otherCases = [siblingCase('case_a', compensationEntry(11_000, 'accepted'))]
    expect(outcomeFor(3000, { case: own, otherCases })).toBe('allow')
    expect(request(eur(3001), { case: own, otherCases })).toMatchObject({ outcome: 'needs_staff_approval', ruleIds: ['money.auto_limit_reservation'] })
  })

  it('names both limits when both are exceeded', () => {
    const otherCases = [siblingCase('case_a', compensationEntry(12_000, 'accepted'))]
    expect(request(eur(5001), { otherCases })).toMatchObject({
      outcome: 'needs_staff_approval',
      ruleIds: ['money.auto_limit_case', 'money.auto_limit_reservation'],
    })
  })

  it('leaves nothing once the reservation limit is used up', () => {
    const otherCases = [
      siblingCase('case_a', compensationEntry(5000)),
      siblingCase('case_b', compensationEntry(5000)),
      siblingCase('case_c', compensationEntry(5000)),
    ]
    expect(request(eur(1), { otherCases })).toMatchObject({ outcome: 'needs_staff_approval', ruleIds: ['money.auto_limit_reservation'] })
  })

  it('does not count cases of other reservations', () => {
    const foreign = caseFixture({ id: asId<CaseId>('case_x'), reservationId: OTHER_RESERVATION_ID, compensation: [compensationEntry(999_999)] })
    expect(outcomeFor(5000, { otherCases: [foreign] })).toBe('allow')
  })

  it('does not count compensation that was only proposed, rejected or declined in other cases', () => {
    const otherCases = [
      siblingCase('case_a', compensationEntry(14_000, 'proposed'), compensationEntry(14_000, 'rejected'), compensationEntry(14_000, 'declined')),
    ]
    expect(outcomeFor(5000, { otherCases })).toBe('allow')
  })

  it('applies a reservation limit below the case limit', () => {
    const rules = rulesWithMoney({ autoApproveMaxPerReservation: eur(3000) })
    expect(outcomeFor(3000, { rules })).toBe('allow')
    expect(request(eur(3001), { rules })).toMatchObject({ outcome: 'needs_staff_approval', ruleIds: ['money.auto_limit_reservation'] })
  })
})

describe('compensation: hard cap', () => {
  it('is the share of the reservation total, rounded down', () => {
    const rules = onlyHardCap()
    expect(outcomeFor(30_000, { rules })).toBe('allow')
    expect(request(eur(30_001), { rules })).toEqual({
      outcome: 'allow_clipped',
      clippedTo: eur(30_000),
      ruleIds: ['money.hard_cap'],
      reasons: expect.any(Array),
    })
    // 999.99 EUR x 0.3 = 299.997 EUR: the cap is 299.99 EUR.
    const reservation = reservationFixture({ totalPrice: eur(99_999) })
    expect(outcomeFor(29_999, { rules, reservation })).toBe('allow')
    expect(request(eur(30_000), { rules, reservation })).toMatchObject({ outcome: 'allow_clipped', clippedTo: eur(29_999) })
  })

  it('clips any larger amount to the cap', () => {
    const rules = onlyHardCap()
    expect(request(eur(100_000), { rules })).toMatchObject({ outcome: 'allow_clipped', clippedTo: eur(30_000) })
    expect(request(eur(Number.MAX_SAFE_INTEGER), { rules })).toMatchObject({ outcome: 'allow_clipped', clippedTo: eur(30_000) })
  })

  it('shrinks by what the reservation was already granted, in any of its cases', () => {
    const rules = onlyHardCap()
    const otherCases = [siblingCase('case_a', compensationEntry(10_000))]
    const own = caseFixture({ compensation: [compensationEntry(5000, 'offered')] })
    expect(outcomeFor(15_000, { rules, otherCases, case: own })).toBe('allow')
    expect(request(eur(15_001), { rules, otherCases, case: own })).toMatchObject({ outcome: 'allow_clipped', clippedTo: eur(15_000) })
  })

  it('denies when nothing of it is left', () => {
    const rules = onlyHardCap()
    const exactlyUsed = [siblingCase('case_a', compensationEntry(30_000))]
    const overUsed = [siblingCase('case_a', compensationEntry(20_000)), siblingCase('case_b', compensationEntry(20_000))]
    expect(request(eur(1), { rules, otherCases: exactlyUsed })).toMatchObject({ outcome: 'deny', ruleIds: ['money.hard_cap'] })
    expect(outcomeFor(1, { rules, otherCases: overUsed })).toBe('deny')
    expect(outcomeFor(0, { rules, otherCases: exactlyUsed })).toBe('deny')
    expect(outcomeFor(1, { rules, otherCases: [siblingCase('case_a', compensationEntry(29_999))] })).toBe('allow')
  })

  it('denies when the reservation has no price or the share is zero', () => {
    expect(outcomeFor(1, { reservation: reservationFixture({ totalPrice: eur(0) }) })).toBe('deny')
    expect(outcomeFor(1, { rules: rulesWithMoney({ maxShareOfReservationTotal: 0 }) })).toBe('deny')
    // 3 cents x 0.3 = 0.9 cents: rounded down, nothing is left.
    expect(outcomeFor(1, { reservation: reservationFixture({ totalPrice: eur(3) }) })).toBe('deny')
    expect(outcomeFor(1, { reservation: reservationFixture({ totalPrice: eur(4) }) })).toBe('allow')
  })

  it('covers the whole price with a share of 1 and never more', () => {
    const rules = { ...onlyHardCap(), money: { ...onlyHardCap().money, maxShareOfReservationTotal: 1 } }
    expect(outcomeFor(100_000, { rules })).toBe('allow')
    expect(request(eur(100_001), { rules })).toMatchObject({ outcome: 'allow_clipped', clippedTo: eur(100_000) })
  })

  it('needs a person, with the clipped amount, when the clipped amount is above an auto limit', () => {
    expect(request(eur(40_000))).toEqual({
      outcome: 'needs_staff_approval',
      approverTeam: 'guest_experience',
      clippedTo: eur(30_000),
      ruleIds: ['money.hard_cap', 'money.auto_limit_case', 'money.auto_limit_reservation'],
      reasons: expect.any(Array),
    })
  })

  it('is computed from the share as written, not from its floating point product', () => {
    // 0.29, 0.57 and 0.58 times 100 cents land just below a whole cent in floating point.
    for (const [share, cap] of [[0.29, 29], [0.57, 57], [0.58, 58], [0.07, 7]] as const) {
      const rules = rulesWithMoney({ ...onlyHardCap().money, maxShareOfReservationTotal: share })
      const reservation = reservationFixture({ totalPrice: eur(100) })
      expect(request(eur(cap), { rules, reservation })).toMatchObject({ outcome: 'allow', ruleIds: [] })
      expect(request(eur(cap + 1), { rules, reservation })).toMatchObject({ outcome: 'allow_clipped', clippedTo: eur(cap) })
    }
  })

  it('still rounds a fraction of a cent down', () => {
    // 0.299 x 100 cents = 29.9 cents; a third of 100 cents = 33.3 cents; 1e-7 x 1,000,000.00 EUR = 10 cents.
    const verdictFor = (share: number, total: number): PolicyVerdict =>
      request(eur(total), { rules: rulesWithMoney({ ...onlyHardCap().money, maxShareOfReservationTotal: share }), reservation: reservationFixture({ totalPrice: eur(total) }) })
    expect(verdictFor(0.299, 100).clippedTo).toEqual(eur(29))
    expect(verdictFor(1 / 3, 100).clippedTo).toEqual(eur(33))
    expect(verdictFor(1e-7, 100_000_000).clippedTo).toEqual(eur(10))
    // Two thirds of one cent is no whole cent: nothing is left to grant.
    expect(verdictFor(2 / 3, 1)).toMatchObject({ outcome: 'deny', ruleIds: ['money.hard_cap'] })
  })
})

describe('compensation: staff approval above the second-factor level', () => {
  const expensive = reservationFixture({ totalPrice: eur(1_000_000) })

  it('is marked from one cent above the level', () => {
    expect(request(eur(50_000), { reservation: expensive }).ruleIds).not.toContain('money.staff_second_factor')
    expect(request(eur(50_001), { reservation: expensive })).toMatchObject({
      outcome: 'needs_staff_approval',
      ruleIds: ['money.auto_limit_case', 'money.auto_limit_reservation', 'money.staff_second_factor'],
    })
  })

  it('looks at the clipped amount', () => {
    // Cap 3,000.00 EUR: a request far above is clipped, and the clipped amount is what staff would approve.
    const rules = rulesWithMoney({ staffSecondFactorAbove: eur(300_000) })
    expect(request(eur(900_000), { reservation: expensive, rules }).ruleIds).not.toContain('money.staff_second_factor')
  })
})

describe('compensation: input that is not what it claims to be', () => {
  const NOT_AN_AMOUNT: [string, unknown][] = [
    ['negative', eur(-1)],
    ['fractional', eur(0.5)],
    ['NaN', eur(Number.NaN)],
    ['infinite', eur(Number.POSITIVE_INFINITY)],
    ['beyond the safe integer range', eur(2 ** 53)],
    ['a string', { amountMinor: '100', currency: 'EUR' }],
    ['in another currency', { amountMinor: 100, currency: 'USD' }],
    ['a bare number', 100],
    ['missing', undefined],
    ['null', null],
  ]

  it.each(NOT_AN_AMOUNT)('denies an amount that is %s', (_label, amount) => {
    expect(request(amount as Money)).toMatchObject({ outcome: 'deny', ruleIds: ['money.invalid_amount'] })
  })

  it('denies when the case belongs to another reservation than the one whose price is used', () => {
    const foreign = caseFixture({ reservationId: OTHER_RESERVATION_ID })
    expect(request(eur(100), { case: foreign })).toMatchObject({ outcome: 'deny', ruleIds: ['money.reservation_mismatch'] })
  })

  it('denies when a granted amount in the state cannot be read', () => {
    const damaged = caseFixture({ compensation: [{ ...compensationEntry(100), amount: eur(Number.NaN) }] })
    expect(outcomeFor(1, { case: damaged })).toBe('deny')
    expect(outcomeFor(1, { otherCases: [siblingCase('case_a', { ...compensationEntry(100), amount: eur(-5) })] })).toBe('deny')
  })

  it('denies when the price of the reservation cannot be read', () => {
    for (const total of [Number.NaN, -100, 1000.5, Number.POSITIVE_INFINITY]) {
      expect(outcomeFor(1, { reservation: reservationFixture({ totalPrice: eur(total) }) })).toBe('deny')
    }
  })

  it('treats limits it cannot read as zero and a share above 1 as 1', () => {
    expect(outcomeFor(1, { rules: rulesWithMoney({ autoApproveMaxPerCase: eur(Number.NaN) }) })).toBe('needs_staff_approval')
    expect(outcomeFor(1, { rules: rulesWithMoney({ autoApproveMaxPerReservation: eur(-1) }) })).toBe('needs_staff_approval')
    expect(outcomeFor(1, { rules: rulesWithMoney({ maxShareOfReservationTotal: Number.NaN }) })).toBe('deny')
    expect(outcomeFor(1, { rules: rulesWithMoney({ maxShareOfReservationTotal: -0.5 }) })).toBe('deny')
    const generous = { ...onlyHardCap(), money: { ...onlyHardCap().money, maxShareOfReservationTotal: 7 } }
    expect(request(eur(100_001), { rules: generous })).toMatchObject({ outcome: 'allow_clipped', clippedTo: eur(100_000) })
  })

  it('uses the larger sum when the case passed in and its copy in the world disagree', () => {
    const subject = { kind: 'compensation' as const, ruleId: 'requested_rule', amount: eur(1), category: 'hot_water' }
    const clean = caseFixture()
    const withGrant = caseFixture({ compensation: [compensationEntry(5000)] })
    const base = inputFixture(subject)
    expect(policyApi.evaluate({ ...base, case: clean, world: worldFixture([withGrant]) }).outcome).toBe('needs_staff_approval')
    expect(policyApi.evaluate({ ...base, case: withGrant, world: worldFixture([clean]) }).outcome).toBe('needs_staff_approval')
    expect(policyApi.evaluate({ ...base, case: withGrant, world: worldFixture([]) }).outcome).toBe('needs_staff_approval')
    expect(policyApi.evaluate({ ...base, case: clean, world: worldFixture([clean]) }).outcome).toBe('allow')
  })
})

describe('compensation: verdicts', () => {
  it('carry clippedTo only when the amount was clipped and never an undefined key', () => {
    const verdicts = [request(eur(100)), request(eur(5001)), request(eur(40_000)), request(eur(30_001), { rules: onlyHardCap() }), request(eur(-1))]
    for (const verdict of verdicts) {
      expect(Object.values(verdict)).not.toContain(undefined)
      expect('verification' in verdict).toBe(false)
      expect('clippedTo' in verdict).toBe(verdict.reasons.some((reason) => reason.includes('clipped')))
    }
  })

  it('always give at least one internal reason', () => {
    for (const amount of [0, 100, 5001, 15_001, 30_001, 40_000]) {
      const verdict = request(eur(amount))
      expect(verdict.reasons.length).toBeGreaterThan(0)
      expect(verdict.reasons.every((reason) => typeof reason === 'string' && reason.length > 0)).toBe(true)
    }
  })

  it('do not mutate the input and are the same for the same input', () => {
    const subject = { kind: 'compensation' as const, ruleId: 'requested_rule', amount: eur(40_000), category: 'hot_water' }
    const options = {
      case: caseFixture({ compensation: [compensationEntry(1000)] }),
      otherCases: [siblingCase('case_a', compensationEntry(2000))],
      approvedRules: [approvedLimit('hot_water', 9000)],
    }
    const frozen = deepFreeze(inputFixture(subject, options))
    const first = policyApi.evaluate(frozen)
    expect(policyApi.evaluate(frozen)).toEqual(first)
    expect(first).toMatchObject({ outcome: 'needs_staff_approval', clippedTo: eur(27_000) })
  })
})

// ---------------------------------------------------------------------------------------------------
// Many situations, many amounts: allow and allow_clipped never exceed a limit
// ---------------------------------------------------------------------------------------------------

/** Deterministic pseudo-random numbers (mulberry32), so that a failure can be reproduced. */
function randomSource(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = state
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

const STATUSES: CompensationState['status'][] = ['proposed', 'approved', 'rejected', 'offered', 'accepted', 'declined']
const GRANTED_STATUSES: CompensationState['status'][] = ['approved', 'offered', 'accepted']

interface Situation {
  total: number
  share: number
  perCase: number
  perReservation: number
  categoryLimit?: number
  approvedForCategory?: number
  secondFactorAbove: number
  seniorAbove: number
  alwaysHuman: boolean
  own: CompensationState[]
  siblings: CompensationState[][]
}

function drawSituation(random: () => number): Situation {
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]
  const grants = (max: number): CompensationState[] =>
    Array.from({ length: Math.floor(random() * (max + 1)) }, (_, index) => compensationEntry(pick([0, 500, 2000, 6000, 14_000]), pick(STATUSES), `rule_${index}`))
  return {
    total: pick([0, 1, 999, 20_000, 100_000, 123_457, 500_000]),
    share: pick([0, 0.1, 0.25, 0.29, 0.3, 0.5, 1]),
    perCase: pick([0, 1000, 5000, 20_000]),
    perReservation: pick([0, 4000, 15_000, 60_000]),
    categoryLimit: random() < 0.4 ? pick([0, 2500, 12_000]) : undefined,
    approvedForCategory: random() < 0.4 ? pick([3000, 9000, 70_000]) : undefined,
    secondFactorAbove: pick([10_000, 50_000, 10_000_000]),
    seniorAbove: pick([20_000, 100_000, 10_000_000]),
    alwaysHuman: random() < 0.15,
    own: grants(2),
    siblings: Array.from({ length: Math.floor(random() * 3) }, () => grants(2)),
  }
}

function sumGranted(entries: CompensationState[]): number {
  return entries.filter((entry) => GRANTED_STATUSES.includes(entry.status)).reduce((sum, entry) => sum + entry.requested.amountMinor, 0)
}

/** The limits of a situation, computed here independently of the implementation (share x total with exact decimals). */
function limitsOf(situation: Situation) {
  const grantedInCase = sumGranted(situation.own)
  const grantedOnReservation = grantedInCase + situation.siblings.reduce((sum, entries) => sum + sumGranted(entries), 0)
  const baseLimit = situation.categoryLimit ?? situation.perCase
  const caseLimit = Math.max(baseLimit, situation.approvedForCategory ?? 0)
  const shareInThousandths = Math.round(situation.share * 1000)
  return {
    grantedOnReservation,
    hardCapLeft: Math.max(0, Math.floor((situation.total * shareInThousandths) / 1000) - grantedOnReservation),
    caseLeft: Math.max(0, caseLimit - grantedInCase),
    reservationLeft: Math.max(0, situation.perReservation - grantedOnReservation),
  }
}

/** What a person has to decide for an amount, computed independently: the levels apply to the reservation's total. */
function expectedApproval(situation: Situation, limits: ReturnType<typeof limitsOf>, amount: number) {
  const total = limits.grantedOnReservation + amount
  const aboveAutoLimits = amount > limits.caseLeft || amount > limits.reservationLeft
  const senior = total > situation.seniorAbove
  const secondFactor = total > situation.secondFactorAbove
  const needed = aboveAutoLimits || senior || secondFactor || situation.alwaysHuman
  const team = senior ? 'finance' : aboveAutoLimits || secondFactor ? 'guest_experience' : 'guest_comms'
  return { needed, team, secondFactor }
}

function evaluateSituation(situation: Situation, amountMinor: number): PolicyVerdict {
  const rules = rulesWithMoney({
    autoApproveMaxPerCase: eur(situation.perCase),
    autoApproveMaxPerReservation: eur(situation.perReservation),
    maxShareOfReservationTotal: situation.share,
    perCategory: situation.categoryLimit === undefined ? {} : { hot_water: { autoApproveMax: eur(situation.categoryLimit) } },
    staffSecondFactorAbove: eur(situation.secondFactorAbove),
    seniorApprovalAbove: eur(situation.seniorAbove),
  })
  if (situation.alwaysHuman) rules.alwaysHumanCategories = ['gas_or_fire', 'hot_water']
  const foreign = caseFixture({ id: asId<CaseId>('case_foreign'), reservationId: OTHER_RESERVATION_ID, compensation: [compensationEntry(50_000)] })
  return request(eur(amountMinor), {
    rules,
    reservation: reservationFixture({ totalPrice: eur(situation.total) }),
    case: caseFixture({ compensation: situation.own }),
    otherCases: [...situation.siblings.map((compensation, index) => siblingCase(`case_sibling_${index}`, ...compensation)), foreign],
    approvedRules: [
      approvedLimit('cleanliness', 1_000_000),
      ...(situation.approvedForCategory === undefined ? [] : [approvedLimit('hot_water', situation.approvedForCategory)]),
    ],
  })
}

const AMOUNTS = [0, 1, 99, 100, 499, 500, 999, 1000, 1001, 2499, 2500, 2501, 3000, 3001, 4000, 5000, 5001, 9000, 9001, 12_000, 15_000, 15_001, 20_000, 30_000, 30_001, 50_000, 100_000, 250_000]

describe('compensation: many situations and amounts', () => {
  it('never returns allow or allow_clipped for an amount above any limit', () => {
    const random = randomSource(20261128)
    const seen: Record<PolicyVerdict['outcome'], number> = { allow: 0, allow_clipped: 0, needs_guest_verification: 0, needs_staff_approval: 0, deny: 0 }

    for (let round = 0; round < 600; round += 1) {
      const situation = drawSituation(random)
      const limits = limitsOf(situation)
      for (const requested of AMOUNTS) {
        const verdict = evaluateSituation(situation, requested)
        seen[verdict.outcome] += 1
        if (verdict.outcome !== 'allow' && verdict.outcome !== 'allow_clipped') continue

        const granted = verdict.outcome === 'allow' ? requested : (verdict.clippedTo?.amountMinor ?? Number.NaN)
        const total = limits.grantedOnReservation + granted
        const withinEveryLimit =
          granted <= limits.hardCapLeft &&
          granted <= limits.caseLeft &&
          granted <= limits.reservationLeft &&
          granted <= requested &&
          total <= situation.secondFactorAbove &&
          total <= situation.seniorAbove &&
          !situation.alwaysHuman
        if (!Number.isSafeInteger(granted) || !withinEveryLimit) {
          expect.fail(`granted ${granted} of ${requested} above a limit: ${JSON.stringify({ situation, limits, verdict })}`)
        }
      }
    }

    // The loop is only worth something if it reached every kind of answer.
    expect(seen.allow).toBeGreaterThan(500)
    expect(seen.allow_clipped).toBeGreaterThan(100)
    expect(seen.needs_staff_approval).toBeGreaterThan(500)
    expect(seen.deny).toBeGreaterThan(500)
    expect(seen.needs_guest_verification).toBe(0)
  })

  it('gives exactly the answer the limits call for', () => {
    const random = randomSource(7)
    for (let round = 0; round < 600; round += 1) {
      const situation = drawSituation(random)
      const limits = limitsOf(situation)
      for (const requested of AMOUNTS) {
        const clipped = requested > limits.hardCapLeft
        const amount = Math.min(requested, limits.hardCapLeft)
        const approval = expectedApproval(situation, limits, amount)
        const denied = limits.hardCapLeft === 0
        const expected = {
          outcome: denied ? 'deny' : approval.needed ? 'needs_staff_approval' : clipped ? 'allow_clipped' : 'allow',
          clippedTo: !denied && clipped ? amount : undefined,
          approverTeam: !denied && approval.needed ? approval.team : undefined,
          secondFactor: !denied && approval.needed && approval.secondFactor ? true : undefined,
        }
        const verdict = evaluateSituation(situation, requested)
        const actual = { outcome: verdict.outcome, clippedTo: verdict.clippedTo?.amountMinor, approverTeam: verdict.approverTeam, secondFactor: verdict.secondFactor }
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          expect.fail(`requested ${requested}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)} in ${JSON.stringify({ situation, limits })}`)
        }
      }
    }
  })

  it('is monotone: if an amount needs a person or is denied, no larger amount is allowed unclipped', () => {
    const random = randomSource(99)
    for (let round = 0; round < 300; round += 1) {
      const situation = drawSituation(random)
      let allowedSoFar = true
      for (const requested of AMOUNTS) {
        const outcome = evaluateSituation(situation, requested).outcome
        if (outcome === 'allow' && !allowedSoFar) expect.fail(`allow for ${requested} after a smaller amount was not allowed: ${JSON.stringify(situation)}`)
        if (outcome !== 'allow') allowedSoFar = false
      }
    }
  })
})

// ---------------------------------------------------------------------------------------------------
// Who approves: the approval team, senior people, Guest Communication
// ---------------------------------------------------------------------------------------------------

describe('compensation: who has to approve', () => {
  // Reservation of 10,000.00 EUR: cap 3,000.00 EUR, so the levels (500.00 and 1,000.00 EUR) can be reached.
  const expensive = reservationFixture({ totalPrice: eur(1_000_000) })

  it('sends an amount above the auto limits to the approval team', () => {
    expect(request(eur(5001), { reservation: expensive })).toMatchObject({ outcome: 'needs_staff_approval', approverTeam: 'guest_experience' })
  })

  it('follows the teams named in the rules', () => {
    const rules = rulesWithMoney({ approvalTeam: 'guest_comms', seniorApprovalTeam: 'guest_experience' })
    expect(request(eur(5001), { reservation: expensive, rules }).approverTeam).toBe('guest_comms')
    expect(request(eur(100_001), { reservation: expensive, rules }).approverTeam).toBe('guest_experience')
  })

  it('sends an amount above the senior level to senior people and Finance, from one cent above it', () => {
    expect(request(eur(100_000), { reservation: expensive })).toMatchObject({ approverTeam: 'guest_experience' })
    expect(request(eur(100_000), { reservation: expensive }).ruleIds).not.toContain('money.senior_approval')
    expect(request(eur(100_001), { reservation: expensive })).toMatchObject({
      outcome: 'needs_staff_approval',
      approverTeam: 'finance',
      secondFactor: true,
      ruleIds: ['money.auto_limit_case', 'money.auto_limit_reservation', 'money.senior_approval', 'money.staff_second_factor'],
    })
  })

  it('measures the senior level on everything the reservation was granted, across its cases', () => {
    // 900.00 EUR approved in two other cases: 100.00 EUR more stays at the level, 100.01 EUR goes above it.
    const otherCases = [siblingCase('case_a', compensationEntry(60_000, 'approved')), siblingCase('case_b', compensationEntry(30_000, 'accepted'))]
    expect(request(eur(10_000), { reservation: expensive, otherCases }).approverTeam).toBe('guest_experience')
    expect(request(eur(10_001), { reservation: expensive, otherCases })).toMatchObject({ approverTeam: 'finance' })
    expect(request(eur(10_001), { reservation: expensive, otherCases }).ruleIds).toContain('money.senior_approval')
  })

  it('measures the senior level on the clipped amount', () => {
    const rules = rulesWithMoney({ seniorApprovalAbove: eur(300_000), staffSecondFactorAbove: eur(300_000) })
    expect(request(eur(900_000), { reservation: expensive, rules })).toMatchObject({ clippedTo: eur(300_000), approverTeam: 'guest_experience' })
  })

  it('marks the second factor only above its level, and never as false or undefined', () => {
    const below = request(eur(50_000), { reservation: expensive })
    expect(below).toMatchObject({ outcome: 'needs_staff_approval', approverTeam: 'guest_experience' })
    expect('secondFactor' in below).toBe(false)
    expect(request(eur(50_001), { reservation: expensive })).toMatchObject({ secondFactor: true, approverTeam: 'guest_experience' })
  })

  it('does not let an approved rule lift the agent above the senior level', () => {
    const rules = rulesWithMoney({ autoApproveMaxPerReservation: eur(500_000), staffSecondFactorAbove: eur(500_000) })
    const approvedRules = [approvedLimit('hot_water', 200_000)]
    expect(request(eur(100_000), { reservation: expensive, rules, approvedRules })).toMatchObject({ outcome: 'allow', ruleIds: ['money.approved_rule'] })
    expect(request(eur(100_001), { reservation: expensive, rules, approvedRules })).toMatchObject({
      outcome: 'needs_staff_approval',
      approverTeam: 'finance',
      ruleIds: ['money.approved_rule', 'money.senior_approval'],
    })
  })

  it('treats a level it cannot read as reached', () => {
    const unreadableSenior = rulesWithMoney({ seniorApprovalAbove: eur(Number.NaN) })
    const unreadableSecondFactor = rulesWithMoney({ staffSecondFactorAbove: { amountMinor: 50_000, currency: 'USD' } as unknown as Money })
    expect(request(eur(100), { rules: unreadableSenior })).toMatchObject({ outcome: 'needs_staff_approval', approverTeam: 'finance' })
    expect(request(eur(100), { rules: unreadableSecondFactor })).toMatchObject({ outcome: 'needs_staff_approval', secondFactor: true })
  })

  it('denies instead of asking a team the rules do not know', () => {
    const rules = rulesWithMoney({ approvalTeam: 'accounting' as PolicyRules['money']['approvalTeam'] })
    expect(request(eur(5001), { rules })).toMatchObject({ outcome: 'deny', ruleIds: ['policy.evaluation_failed'] })
    expect(request(eur(100), { rules }).outcome).toBe('allow')
  })
})

describe('compensation: categories a person always handles', () => {
  const always = (amount: number, options: RequestOptions = {}) => request(eur(amount), { ...options, category: 'gas_or_fire' })

  it('sends even a small amount to Guest Communication instead of allowing it', () => {
    expect(always(100)).toEqual({ outcome: 'needs_staff_approval', approverTeam: 'guest_comms', ruleIds: ['action.always_human'], reasons: expect.any(Array) })
    expect(always(0).outcome).toBe('needs_staff_approval')
  })

  it('keeps the clipped amount', () => {
    expect(always(30_001, { rules: onlyHardCap() })).toMatchObject({
      outcome: 'needs_staff_approval',
      approverTeam: 'guest_comms',
      clippedTo: eur(30_000),
      ruleIds: ['money.hard_cap', 'action.always_human'],
    })
  })

  it('leaves amounts above the limits with the team that may approve them', () => {
    expect(always(5001)).toMatchObject({ approverTeam: 'guest_experience', ruleIds: ['money.auto_limit_case', 'action.always_human'] })
  })

  it('still denies what the hard cap no longer allows', () => {
    const otherCases = [siblingCase('case_a', compensationEntry(30_000))]
    expect(always(100, { otherCases })).toMatchObject({ outcome: 'deny', ruleIds: ['money.hard_cap'] })
  })
})

describe('compensation: the category of the request is the category of the case', () => {
  it('denies a request in another category than its case', () => {
    const hotWater = caseFixture({ category: 'hot_water' })
    expect(request(eur(100), { case: hotWater, category: 'wifi' })).toMatchObject({ outcome: 'deny', ruleIds: ['money.category_mismatch'] })
  })

  it('denies a request for a case without a category', () => {
    expect(request(eur(100), { case: caseFixture({ category: null }), category: 'hot_water' })).toMatchObject({ outcome: 'deny', ruleIds: ['money.category_mismatch'] })
  })

  it('does not let a request escape always-human by naming another category', () => {
    const fire = caseFixture({ category: 'gas_or_fire' })
    expect(request(eur(100), { case: fire, category: 'hot_water' }).outcome).toBe('deny')
  })
})

describe('compensation: one grant per rule and case', () => {
  const underRule = (status: CompensationState['status']) => caseFixture({ compensation: [compensationEntry(1000, status, 'requested_rule')] })

  it.each(['approved', 'offered', 'accepted'] as const)('refuses the rule again once it is %s in the case', (status) => {
    expect(request(eur(100), { case: underRule(status) })).toMatchObject({ outcome: 'deny', ruleIds: ['money.already_granted'] })
  })

  it.each(['proposed', 'rejected', 'declined'] as const)('judges the rule again by the limits while it is %s', (status) => {
    expect(request(eur(100), { case: underRule(status) }).outcome).toBe('allow')
  })

  it('looks at the copy of the case in the world as well', () => {
    const subject = { kind: 'compensation' as const, ruleId: 'requested_rule', amount: eur(100), category: 'hot_water' }
    const base = inputFixture(subject)
    expect(policyApi.evaluate({ ...base, world: worldFixture([underRule('accepted')]) }).ruleIds).toEqual(['money.already_granted'])
  })

  it('does not look at the same rule in another case of the reservation', () => {
    const otherCases = [caseFixture({ id: asId<CaseId>('case_2'), compensation: [compensationEntry(1000, 'accepted', 'requested_rule')] })]
    expect(request(eur(100), { otherCases }).outcome).toBe('allow')
  })
})
