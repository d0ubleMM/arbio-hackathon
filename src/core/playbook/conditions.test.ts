import { describe, expect, it } from 'vitest'
import type { Condition, FactProvenance, FactSet, FactValue } from '@core/contracts'
import { playbookApi } from './index'
import { deepFreeze, fact, factSet } from './test-fixtures'

const { evaluate } = playbookApi

const eq = (value: FactValue): Condition => ({ fact: 'f', op: 'eq', value })
const neq = (value: FactValue): Condition => ({ fact: 'f', op: 'neq', value })
const isIn = (...value: FactValue[]): Condition => ({ fact: 'f', op: 'in', value })
const notIn = (...value: FactValue[]): Condition => ({ fact: 'f', op: 'not_in', value })
const gt = (value: number): Condition => ({ fact: 'f', op: 'gt', value })
const gte = (value: number): Condition => ({ fact: 'f', op: 'gte', value })
const lt = (value: number): Condition => ({ fact: 'f', op: 'lt', value })
const lte = (value: number): Condition => ({ fact: 'f', op: 'lte', value })
const known: Condition = { fact: 'f', op: 'known' }
const unknown: Condition = { fact: 'f', op: 'unknown' }
const confirmed: Condition = { fact: 'f', op: 'confirmed' }

const TRUE: Condition = { always: true }
const FALSE: Condition = { not: { always: true } }

function title(when: Condition, given: string, expected: boolean): string {
  return `${JSON.stringify(when)} is ${expected} for ${given}`
}

describe('comparisons on a known fact', () => {
  const rows: [Condition, FactValue, boolean][] = [
    // eq: strict, no coercion between types
    [eq('a'), 'a', true],
    [eq('a'), 'b', false],
    [eq('a'), 'A', false],
    [eq(3), 3, true],
    [eq(3), 4, false],
    [eq(3), '3', false],
    [eq('3'), 3, false],
    [eq(true), true, true],
    [eq(true), false, false],
    [eq(false), false, true],
    [eq(true), 'true', false],
    [eq(0), false, false],
    [eq(null), 'a', false],
    // eq: lists by content, in order
    [eq(['a', 'b']), ['a', 'b'], true],
    [eq(['a', 'b']), ['b', 'a'], false],
    [eq(['a', 'b']), ['a'], false],
    [eq(['a']), ['a', 'b'], false],
    [eq([]), [], true],
    [eq(['a']), 'a', false],
    [eq('a'), ['a'], false],
    // neq: the exact opposite of eq while the fact is known
    [neq('a'), 'b', true],
    [neq('a'), 'a', false],
    [neq(3), '3', true],
    [neq(true), false, true],
    [neq(null), 'a', true],
    [neq(['a', 'b']), ['a', 'b'], false],
    [neq(['a', 'b']), ['b', 'a'], true],
    [neq(['a']), 'a', true],
    // in: membership of the whole value
    [isIn('a', 'b'), 'a', true],
    [isIn('a', 'b'), 'b', true],
    [isIn('a', 'b'), 'c', false],
    [isIn(), 'a', false],
    [isIn(1, 2), 2, true],
    [isIn(1, 2), '2', false],
    [isIn(true), true, true],
    [isIn(['a', 'b'], ['c']), ['c'], true],
    [isIn(['a', 'b'], ['c']), ['b', 'a'], false],
    [isIn('a', 'b'), ['a'], false],
    // not_in
    [notIn('a', 'b'), 'c', true],
    [notIn('a', 'b'), 'a', false],
    [notIn(), 'a', true],
    [notIn(1, 2), '2', true],
    [notIn(['a']), ['a'], false],
    [notIn('a'), ['a'], true],
    // ordering: numbers only
    [gt(5), 6, true],
    [gt(5), 5, false],
    [gt(5), 4, false],
    [gte(5), 6, true],
    [gte(5), 5, true],
    [gte(5), 4, false],
    [lt(5), 4, true],
    [lt(5), 5, false],
    [lt(5), 6, false],
    [lte(5), 4, true],
    [lte(5), 5, true],
    [lte(5), 6, false],
    [gt(-1), 0, true],
    [lte(0), -0.5, true],
    [gt(5), '6', false],
    [lt(5), '4', false],
    [gte(0), true, false],
    [lt(5), ['4'], false],
    // known / unknown: any value counts, also falsy ones
    [known, 'a', true],
    [known, 0, true],
    [known, false, true],
    [known, [], true],
    [unknown, 'a', false],
    [unknown, 0, false],
    [unknown, false, false],
    [unknown, [], false],
  ]

  it.each(rows.map(([when, value, expected]) => ({ when, value, expected, name: title(when, `f = ${JSON.stringify(value)}`, expected) })))(
    '$name',
    ({ when, value, expected }) => {
      expect(evaluate(when, factSet({ f: value }))).toBe(expected)
    },
  )
})

describe('comparisons on an unknown fact', () => {
  // Every condition here would be true for the fact value 1; without a usable value only 'unknown' is.
  const conditions: [Condition, boolean][] = [
    [eq(1), false],
    [neq(2), false],
    [isIn(1, 2), false],
    [notIn(2, 3), false],
    [gt(0), false],
    [gte(1), false],
    [lt(2), false],
    [lte(1), false],
    [known, false],
    [confirmed, false],
    [unknown, true],
    [eq(null), false],
    [neq(null), false],
    [eq(''), false],
  ]
  const situations: [string, FactSet][] = [
    ['a fact that was never asserted', {}],
    ['a fact asserted as null', factSet({ f: null }, 'guest_confirmed')],
    ['a fact asserted as blank text', factSet({ f: '   ' }, 'guest_confirmed')],
    ['only other facts', factSet({ other: 1 }, 'guest_confirmed')],
  ]

  describe.each(situations)('%s', (given, facts) => {
    it.each(conditions.map(([when, expected]) => ({ when, expected, name: title(when, given, expected) })))('$name', ({ when, expected }) => {
      expect(evaluate(when, facts)).toBe(expected)
      expect(evaluate(when, facts, { confirmedOnly: true })).toBe(expected)
    })
  })

  it('confirms that the same conditions hold once the fact has the value 1', () => {
    const facts = factSet({ f: 1 }, 'guest_confirmed')
    for (const when of [eq(1), neq(2), isIn(1, 2), notIn(2, 3), gt(0), gte(1), lt(2), lte(1), known, confirmed, neq(null)]) {
      expect(evaluate(when, facts), JSON.stringify(when)).toBe(true)
    }
  })

  it('treats "not" as plain negation: not(eq) holds for an unknown fact while neq does not', () => {
    expect(evaluate({ not: eq('a') }, {})).toBe(true)
    expect(evaluate(neq('a'), {})).toBe(false)
    expect(evaluate({ not: isIn('a') }, {})).toBe(true)
    expect(evaluate(notIn('a'), {})).toBe(false)
    expect(evaluate({ not: unknown }, {})).toBe(false)
  })

  it('does not take members of Object.prototype for facts', () => {
    for (const key of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      expect(evaluate({ fact: key, op: 'unknown' }, {}), key).toBe(true)
      expect(evaluate({ fact: key, op: 'known' }, {}), key).toBe(false)
      expect(evaluate({ fact: key, op: 'neq', value: 'x' }, {}), key).toBe(false)
    }
    expect(evaluate({ fact: 'constructor', op: 'eq', value: 'x' }, factSet({ constructor: 'x' }))).toBe(true)
  })
})

describe('provenance and confirmedOnly', () => {
  const provenances: [FactProvenance, boolean][] = [
    ['inferred', false],
    ['guest_confirmed', true],
    ['contractor_reported', true],
    ['staff_stated', true],
    ['system', true],
  ]

  describe.each(provenances)('a fact with provenance %s', (provenance, isConfirmed) => {
    const facts = factSet({ f: 'a' }, provenance)

    it('is known and comparable without confirmedOnly', () => {
      for (const options of [undefined, {}, { confirmedOnly: false }]) {
        expect(evaluate(eq('a'), facts, options)).toBe(true)
        expect(evaluate(known, facts, options)).toBe(true)
        expect(evaluate(unknown, facts, options)).toBe(false)
        expect(evaluate(neq('b'), facts, options)).toBe(true)
      }
    })

    it(`${isConfirmed ? 'stays known' : 'counts as unknown'} with confirmedOnly`, () => {
      const options = { confirmedOnly: true }
      expect(evaluate(eq('a'), facts, options)).toBe(isConfirmed)
      expect(evaluate(neq('b'), facts, options)).toBe(isConfirmed)
      expect(evaluate(isIn('a'), facts, options)).toBe(isConfirmed)
      expect(evaluate(notIn('b'), facts, options)).toBe(isConfirmed)
      expect(evaluate(known, facts, options)).toBe(isConfirmed)
      expect(evaluate(unknown, facts, options)).toBe(!isConfirmed)
      expect(evaluate({ not: eq('a') }, facts, options)).toBe(!isConfirmed)
    })

    it(`${isConfirmed ? 'satisfies' : 'does not satisfy'} op confirmed, with or without confirmedOnly`, () => {
      expect(evaluate(confirmed, facts)).toBe(isConfirmed)
      expect(evaluate(confirmed, facts, { confirmedOnly: true })).toBe(isConfirmed)
    })
  })

  it('applies confirmedOnly to numbers and to every level of a nested condition', () => {
    const facts: FactSet = { f: fact('f', 7, 'inferred'), g: fact('g', 'yes', 'guest_confirmed') }
    const g: Condition = { fact: 'g', op: 'eq', value: 'yes' }
    expect(evaluate(gt(5), facts)).toBe(true)
    expect(evaluate(gt(5), facts, { confirmedOnly: true })).toBe(false)
    expect(evaluate({ all: [g, { any: [gt(5)] }] }, facts)).toBe(true)
    expect(evaluate({ all: [g, { any: [gt(5)] }] }, facts, { confirmedOnly: true })).toBe(false)
    expect(evaluate({ any: [g, gt(5)] }, facts, { confirmedOnly: true })).toBe(true)
  })

  it('does not count a provenance it does not know as confirmed', () => {
    const facts: FactSet = { f: fact('f', 'a', 'made_up' as FactProvenance) }
    expect(evaluate(eq('a'), facts)).toBe(true)
    expect(evaluate(eq('a'), facts, { confirmedOnly: true })).toBe(false)
    expect(evaluate(confirmed, facts)).toBe(false)
  })

  it('never calls a confirmed null a confirmed fact', () => {
    expect(evaluate(confirmed, factSet({ f: null }, 'staff_stated'))).toBe(false)
  })
})

describe('combined conditions', () => {
  const rows: [string, Condition, boolean][] = [
    ['always', TRUE, true],
    ['all of nothing', { all: [] }, true],
    ['any of nothing', { any: [] }, false],
    ['all true', { all: [TRUE, TRUE] }, true],
    ['all with one false', { all: [TRUE, FALSE, TRUE] }, false],
    ['any with one true', { any: [FALSE, TRUE] }, true],
    ['any all false', { any: [FALSE, FALSE] }, false],
    ['not true', { not: TRUE }, false],
    ['not false', { not: FALSE }, true],
    ['double negation', { not: { not: TRUE } }, true],
    ['nested groups', { all: [{ any: [FALSE, TRUE] }, { not: FALSE }] }, true],
    ['nested groups failing inside', { all: [{ any: [FALSE, FALSE] }, TRUE] }, false],
    ['not any', { not: { any: [FALSE, FALSE] } }, true],
    ['not all', { not: { all: [TRUE, FALSE] } }, true],
  ]

  it.each(rows)('%s', (_name, when, expected) => {
    expect(evaluate(when, {})).toBe(expected)
  })

  it('combines comparisons on several facts', () => {
    const when: Condition = {
      all: [
        { fact: 'tap.drips', op: 'eq', value: true },
        { any: [{ fact: 'tap.location', op: 'in', value: ['kitchen', 'bathroom'] }, { fact: 'tap.location', op: 'unknown' }] },
        { not: { fact: 'drops', op: 'gt', value: 100 } },
      ],
    }
    expect(evaluate(when, factSet({ 'tap.drips': true, 'tap.location': 'kitchen', drops: 20 }))).toBe(true)
    expect(evaluate(when, factSet({ 'tap.drips': true }))).toBe(true)
    expect(evaluate(when, factSet({ 'tap.drips': true, 'tap.location': 'balcony' }))).toBe(false)
    expect(evaluate(when, factSet({ 'tap.drips': true, drops: 101 }))).toBe(false)
    expect(evaluate(when, factSet({ 'tap.location': 'kitchen' }))).toBe(false)
  })
})

describe('evaluate as a function', () => {
  it('leaves the condition and the facts untouched', () => {
    const when = deepFreeze<Condition>({ all: [eq(['a', 'b']), { not: isIn('x', ['y']) }, { any: [gt(1), known] }] })
    const facts = deepFreeze(factSet({ f: ['a', 'b'] }))
    const before = JSON.stringify([when, facts])
    expect(() => evaluate(when, facts, deepFreeze({ confirmedOnly: true }))).not.toThrow()
    expect(evaluate(when, facts)).toBe(true)
    expect(JSON.stringify([when, facts])).toBe(before)
  })

  it('gives the same answer every time', () => {
    const when: Condition = { all: [eq('a'), { not: unknown }] }
    const facts = factSet({ f: 'a' })
    expect(new Set(Array.from({ length: 5 }, () => evaluate(when, facts)))).toEqual(new Set([true]))
  })

  it('works when taken off the api object', () => {
    const detached = playbookApi.evaluate
    expect(detached(TRUE, {})).toBe(true)
  })
})
