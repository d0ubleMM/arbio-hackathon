import { describe, expect, it } from 'vitest'
import { CONFIRMED_PROVENANCES, RESERVED_FACTS, isConfirmed, type CompensationRule, type FactProvenance, type FactSet, type FactValue, type Money, type Reservation } from '@core/contracts'
import { computeCompensation } from './compensation'
import { policyApi } from './index'
import { T0, deepFreeze, eur, reservationFixture } from './policy.fixtures'

const NIGHTS = RESERVED_FACTS.nightsAffected

function percentRule(percent: number, nightsFact?: string): CompensationRule {
  return { id: 'comp_percent', when: { always: true }, kind: 'refund', basis: { type: 'percent_of_nightly_rate', percent, nightsFact }, offer: 'proactive' }
}

function fixedRule(amountMinor: number): CompensationRule {
  return { id: 'comp_fixed', when: { always: true }, kind: 'voucher', basis: { type: 'fixed', amount: eur(amountMinor) }, offer: 'on_request' }
}

function nightsStated(value: FactValue): FactSet {
  return { [NIGHTS]: { key: NIGHTS, value, provenance: 'guest_confirmed', at: T0 } }
}

/** Reservation with the given total in minor units and number of nights. */
function stay(totalMinor: number, nights: number) {
  return reservationFixture({ totalPrice: eur(totalMinor), nights })
}

function compensation(rule: CompensationRule, totalMinor: number, nights: number, facts: FactSet = {}): number {
  const result = policyApi.computeCompensation(rule, stay(totalMinor, nights), facts)
  expect(result.currency).toBe('EUR')
  return result.amountMinor
}

describe('computeCompensation: fixed', () => {
  it('returns the amount of the rule', () => {
    expect(policyApi.computeCompensation(fixedRule(2500), stay(100_000, 3), {})).toEqual(eur(2500))
    expect(compensation(fixedRule(0), 100_000, 3)).toBe(0)
  })

  it('ignores the reservation and the facts', () => {
    expect(compensation(fixedRule(2500), 0, 0, nightsStated(5))).toBe(2500)
  })

  it('returns a new object, so that a caller cannot change the playbook through the result', () => {
    const rule = fixedRule(2500)
    const result = policyApi.computeCompensation(rule, stay(100_000, 3), {})
    expect(rule.basis.type === 'fixed' && result !== rule.basis.amount).toBe(true)
  })

  it.each([-1, 12.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])('yields nothing for a fixed amount of %s, which is not an amount', (amountMinor) => {
    expect(compensation(fixedRule(amountMinor), 100_000, 3)).toBe(0)
  })
})

describe('computeCompensation: percent of the nightly rate', () => {
  it('takes the percentage of one night by default', () => {
    // 300.00 EUR over 3 nights = 100.00 EUR per night; 20 % = 20.00 EUR.
    expect(compensation(percentRule(20), 30_000, 3)).toBe(2000)
    expect(compensation(percentRule(20, NIGHTS), 30_000, 3)).toBe(2000)
  })

  it('multiplies by the affected nights stated in the fact', () => {
    expect(compensation(percentRule(20, NIGHTS), 30_000, 3, nightsStated(1))).toBe(2000)
    expect(compensation(percentRule(20, NIGHTS), 30_000, 3, nightsStated(2))).toBe(4000)
    expect(compensation(percentRule(20, NIGHTS), 30_000, 3, nightsStated(3))).toBe(6000)
  })

  it('never counts more nights than the reservation has', () => {
    expect(compensation(percentRule(20, NIGHTS), 30_000, 3, nightsStated(4))).toBe(6000)
    expect(compensation(percentRule(20, NIGHTS), 30_000, 3, nightsStated(365))).toBe(6000)
    expect(compensation(percentRule(20, NIGHTS), 30_000, 1, nightsStated(2))).toBe(6000)
  })

  it('counts at least one night', () => {
    expect(compensation(percentRule(20, NIGHTS), 30_000, 3, nightsStated(0))).toBe(2000)
    expect(compensation(percentRule(20, NIGHTS), 30_000, 3, nightsStated(-2))).toBe(2000)
    expect(compensation(percentRule(20, NIGHTS), 30_000, 3, nightsStated(0.9))).toBe(2000)
  })

  it('counts whole nights only', () => {
    expect(compensation(percentRule(20, NIGHTS), 30_000, 3, nightsStated(2.99))).toBe(4000)
  })

  const NOT_A_NUMBER: [string, FactValue][] = [
    ['a numeric string', '3'],
    ['true', true],
    ['null', null],
    ['a list', ['3']],
    ['NaN', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
  ]

  it.each(NOT_A_NUMBER)('falls back to one night when the fact is %s', (_label, value) => {
    expect(compensation(percentRule(20, NIGHTS), 30_000, 3, nightsStated(value))).toBe(2000)
  })

  it('falls back to one night when the named fact is not set', () => {
    expect(compensation(percentRule(20, NIGHTS), 30_000, 3, {})).toBe(2000)
    expect(compensation(percentRule(20, 'some.other_fact'), 30_000, 3, nightsStated(3))).toBe(2000)
  })

  it('reads only facts of the case, never something inherited by the fact table', () => {
    for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(compensation(percentRule(20, key), 30_000, 3, nightsStated(3))).toBe(2000)
    }
  })

  it('is not misled by something another library put on the object prototype', () => {
    Object.defineProperty(Object.prototype, 'polluted.nights', { value: { value: 3 }, configurable: true })
    try {
      expect(compensation(percentRule(20, 'polluted.nights'), 30_000, 3)).toBe(2000)
    } finally {
      Reflect.deleteProperty(Object.prototype, 'polluted.nights')
    }
  })

  it('ignores the nights fact when the rule does not name one', () => {
    expect(compensation(percentRule(20), 30_000, 3, nightsStated(3))).toBe(2000)
  })

  it('handles the boundaries of the percentage', () => {
    expect(compensation(percentRule(0), 30_000, 3)).toBe(0)
    expect(compensation(percentRule(100), 30_000, 3)).toBe(10_000)
    expect(compensation(percentRule(150), 30_000, 3)).toBe(15_000)
  })

  it('accepts fractional percentages', () => {
    expect(compensation(percentRule(12.5), 10_000, 2)).toBe(625)
    // 99.99 EUR at 33.33 % = 3332.6667 cents.
    expect(compensation(percentRule(33.33), 9999, 1)).toBe(3333)
    expect(compensation(percentRule(0.5), 10_000, 1)).toBe(50)
  })
})

describe('computeCompensation: nights nobody has confirmed', () => {
  const rule = percentRule(20, NIGHTS)
  const stated = (provenance: FactProvenance): FactSet => ({ [NIGHTS]: { key: NIGHTS, value: 3, provenance, confidence: 0.9, at: T0 } })

  it('count by default, so that an amount can be shown with the plan', () => {
    expect(policyApi.computeCompensation(rule, stay(30_000, 3), stated('inferred'))).toEqual(eur(6000))
    expect(computeCompensation(rule, stay(30_000, 3), stated('inferred'), {})).toEqual(eur(6000))
    expect(computeCompensation(rule, stay(30_000, 3), stated('inferred'), { confirmedOnly: false })).toEqual(eur(6000))
  })

  it('count as one night when only confirmed facts are asked for', () => {
    expect(computeCompensation(rule, stay(30_000, 3), stated('inferred'), { confirmedOnly: true })).toEqual(eur(2000))
  })

  it.each(CONFIRMED_PROVENANCES)('are counted in full once they are %s', (provenance) => {
    expect(computeCompensation(rule, stay(30_000, 3), stated(provenance), { confirmedOnly: true })).toEqual(eur(6000))
  })

  it('do not count under a provenance this code does not know', () => {
    const unknownProvenance = stated('rumour' as FactProvenance)
    expect(computeCompensation(rule, stay(30_000, 3), unknownProvenance, { confirmedOnly: true })).toEqual(eur(2000))
  })

  it('give the same amount as passing only the confirmed facts', () => {
    const facts = stated('inferred')
    const confirmedFacts = Object.fromEntries(Object.entries(facts).filter(([, assertion]) => isConfirmed(assertion)))
    expect(policyApi.computeCompensation(rule, stay(30_000, 3), confirmedFacts)).toEqual(computeCompensation(rule, stay(30_000, 3), facts, { confirmedOnly: true }))
  })
})

describe('computeCompensation: integer rounding', () => {
  it('rounds the nightly amount to whole cents', () => {
    // 10.00 EUR over 3 nights at 10 % = 33.33 cents; at 50 % = 166.67 cents.
    expect(compensation(percentRule(10), 1000, 3)).toBe(33)
    expect(compensation(percentRule(50), 1000, 3)).toBe(167)
    expect(compensation(percentRule(20), 1000, 3)).toBe(67)
  })

  it('rounds exactly half a cent up', () => {
    expect(compensation(percentRule(50), 1005, 1)).toBe(503)
    expect(compensation(percentRule(50), 1003, 1)).toBe(502)
    expect(compensation(percentRule(50), 1004, 1)).toBe(502)
    expect(compensation(percentRule(50), 1, 1)).toBe(1)
    expect(compensation(percentRule(49), 1, 1)).toBe(0)
  })

  it('rounds per night first and multiplies afterwards', () => {
    // 166.67 cents per night: 3 nights are 3 x 167 = 501, not round(500.0).
    expect(compensation(percentRule(50, NIGHTS), 1000, 3, nightsStated(3))).toBe(501)
    expect(compensation(percentRule(10, NIGHTS), 1000, 3, nightsStated(3))).toBe(99)
  })

  it('is exact where floating point is not', () => {
    // 7.90 EUR over 3 nights at 15 % is exactly 39.5 cents. In floating point the same formula gives
    // 39.49999999999999 and would round down.
    expect(Math.round((790 / 3) * 15 / 100)).toBe(39)
    expect(compensation(percentRule(15), 790, 3)).toBe(40)
    expect(compensation(percentRule(15), 6470, 3)).toBe(324)
    expect(compensation(percentRule(15, NIGHTS), 790, 3, nightsStated(3))).toBe(120)
  })

  it('matches exact integer division with remainder for many prices, stays and percentages', () => {
    let checked = 0
    for (let total = 0; total <= 250_000; total += 1373) {
      for (const nights of [1, 2, 3, 5, 7, 14, 30]) {
        for (const percent of [1, 5, 10, 15, 20, 25, 33, 50, 75, 100]) {
          const denominator = nights * 100
          const numerator = total * percent
          const remainder = numerator % denominator
          const perNight = (numerator - remainder) / denominator + (2 * remainder >= denominator ? 1 : 0)
          for (const affected of [1, nights]) {
            const result = policyApi.computeCompensation(percentRule(percent, NIGHTS), stay(total, nights), nightsStated(affected)).amountMinor
            if (result !== perNight * affected || !Number.isSafeInteger(result)) {
              expect.fail(`total ${total}, nights ${nights}, percent ${percent}, affected ${affected}: got ${result}, expected ${perNight * affected}`)
            }
            checked += 1
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(20_000)
  })

  it('always returns a whole, non-negative number of cents', () => {
    for (const percent of [0.1, 1 / 3, 7.777777, 12.5, 33.333333, 99.999]) {
      for (const total of [1, 99, 12_345, 99_999, 1_000_001]) {
        for (const nights of [1, 3, 6, 11]) {
          const result = compensation(percentRule(percent, NIGHTS), total, nights, nightsStated(nights))
          expect(Number.isSafeInteger(result) && result >= 0).toBe(true)
        }
      }
    }
  })
})

describe('computeCompensation: data that cannot be an amount', () => {
  it.each([0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY])('yields nothing for a reservation of %s nights', (nights) => {
    expect(compensation(percentRule(20), 30_000, nights)).toBe(0)
  })

  it.each([-100, 10.5, Number.NaN, Number.POSITIVE_INFINITY])('yields nothing for a total price of %s', (total) => {
    expect(compensation(percentRule(20), total, 3)).toBe(0)
  })

  it.each([-5, Number.NaN, Number.POSITIVE_INFINITY])('yields nothing for a percentage of %s', (percent) => {
    expect(compensation(percentRule(percent), 30_000, 3)).toBe(0)
  })

  it('stays within the safe integer range for an absurd percentage', () => {
    const result = compensation(percentRule(1e300), 30_000, 3)
    expect(Number.isSafeInteger(result)).toBe(true)
  })

  it('yields nothing for a kind of rule it does not know', () => {
    const unknown = { id: 'comp', when: { always: true }, kind: 'refund', basis: { type: 'whole_stay' }, offer: 'proactive' } as unknown as CompensationRule
    expect(policyApi.computeCompensation(unknown, stay(30_000, 3), {})).toEqual(eur(0))
  })
})

describe('computeCompensation: purity', () => {
  it('does not mutate the rule, the reservation or the facts', () => {
    const rule = deepFreeze(percentRule(20, NIGHTS))
    const reservation = deepFreeze(stay(30_000, 3))
    const facts = deepFreeze(nightsStated(2))
    expect(policyApi.computeCompensation(rule, reservation, facts)).toEqual(eur(4000))
    expect(policyApi.computeCompensation(deepFreeze(fixedRule(700)), reservation, facts)).toEqual(eur(700))
  })

  it('gives the same answer every time', () => {
    const first = policyApi.computeCompensation(percentRule(15, NIGHTS), stay(790, 3), nightsStated(2))
    const second = policyApi.computeCompensation(percentRule(15, NIGHTS), stay(790, 3), nightsStated(2))
    expect(second).toEqual(first)
  })
})

describe('computeCompensation: the nightly rate of the reservation', () => {
  // Arbio: 809.94 EUR for 3 nights at 239.00 EUR, plus 70.00 EUR cleaning fee and 22.94 EUR tax.
  const arbio = (overrides: Partial<Reservation> = {}) => reservationFixture({ totalPrice: eur(80_994), nights: 3, nightlyRate: eur(23_900), ...overrides })

  it('is used where the reservation has one, for one night and for the affected nights', () => {
    expect(policyApi.computeCompensation(percentRule(25), arbio(), {})).toEqual(eur(5975))
    expect(policyApi.computeCompensation(percentRule(25, NIGHTS), arbio(), nightsStated(2))).toEqual(eur(11_950))
    expect(policyApi.computeCompensation(percentRule(25, NIGHTS), arbio(), nightsStated(9))).toEqual(eur(17_925))
  })

  it('rounds the share of one night to whole cents, half a cent up', () => {
    expect(policyApi.computeCompensation(percentRule(15), arbio({ nightlyRate: eur(12_345) }), {})).toEqual(eur(1852))
    expect(policyApi.computeCompensation(percentRule(50), arbio({ nightlyRate: eur(1001) }), {})).toEqual(eur(501))
  })

  it('falls back to the total price over the nights where the reservation has no rate', () => {
    expect(policyApi.computeCompensation(percentRule(25), arbio({ nightlyRate: undefined }), {})).toEqual(eur(6750))
  })

  it.each([
    ['negative', eur(-1)],
    ['fractional', eur(100.5)],
    ['in another currency', { amountMinor: 23_900, currency: 'CHF' }],
    ['a bare number', 23_900],
  ])('yields nothing for a nightly rate that is %s, instead of guessing from the total', (_label, nightlyRate) => {
    expect(policyApi.computeCompensation(percentRule(25), arbio({ nightlyRate: nightlyRate as Money }), {})).toEqual(eur(0))
  })

  it('yields nothing for a total price in another currency when there is no nightly rate', () => {
    const inFrancs = reservationFixture({ totalPrice: { amountMinor: 30_000, currency: 'CHF' } as unknown as Money })
    expect(policyApi.computeCompensation(percentRule(20), inFrancs, {})).toEqual(eur(0))
  })

  it('still needs a usable number of nights', () => {
    expect(policyApi.computeCompensation(percentRule(25), arbio({ nights: 0 }), {})).toEqual(eur(0))
  })
})

describe('policyApi.computeCompensation: options of the contract', () => {
  const rule = percentRule(20, NIGHTS)
  const stated = (value: FactValue, provenance: FactProvenance): FactSet => ({ [NIGHTS]: { key: NIGHTS, value, provenance, at: T0 } })

  it('counts unconfirmed nights as unknown with confirmedOnly, and in full without', () => {
    expect(policyApi.computeCompensation(rule, stay(30_000, 3), stated(3, 'inferred'), { confirmedOnly: true })).toEqual(eur(2000))
    expect(policyApi.computeCompensation(rule, stay(30_000, 3), stated(3, 'inferred'), { confirmedOnly: false })).toEqual(eur(6000))
    expect(policyApi.computeCompensation(rule, stay(30_000, 3), stated(3, 'guest_confirmed'), { confirmedOnly: true })).toEqual(eur(6000))
  })

  it('counts "could not tell" as unknown, confirmed or not', () => {
    for (const value of [null, '', '   ']) {
      expect(policyApi.computeCompensation(rule, stay(30_000, 3), stated(value, 'guest_confirmed'), { confirmedOnly: true })).toEqual(eur(2000))
    }
  })
})
