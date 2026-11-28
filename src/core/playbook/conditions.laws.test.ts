import { describe, expect, it } from 'vitest'
import { isConfirmed } from '@core/contracts'
import type { Condition, FactProvenance, FactSet, FactSpec, FactValue } from '@core/contracts'
import { playbookApi } from './index'
import { fact, wifiPlaybook } from './test-fixtures'

/**
 * Laws that must hold for every condition and every fact set, checked on a few thousand generated cases.
 * The generator is seeded, so a failure can be reproduced; it prints the case that broke the law.
 */

const { evaluate } = playbookApi

/** mulberry32: a small deterministic random number generator. */
function generator(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const KEYS = ['a', 'b', 'c', 'd']
const VALUES: FactValue[] = ['x', 'y', '', ' ', 0, 1, 2, true, false, null, [], ['x'], ['x', 'y'], ['y', 'x']]
const PROVENANCES: FactProvenance[] = ['inferred', 'guest_confirmed', 'contractor_reported', 'staff_stated', 'system']

function build(random: () => number) {
  const pick = <T>(items: readonly T[]): T => {
    const item = items[Math.floor(random() * items.length)]
    if (item === undefined) throw new Error('empty pool')
    return item
  }
  const some = <T>(make: () => T, most: number): T[] => Array.from({ length: Math.floor(random() * (most + 1)) }, make)

  const leaf = (): Condition => {
    const key = pick(KEYS)
    switch (pick(['eq', 'neq', 'in', 'not_in', 'gt', 'gte', 'lt', 'lte', 'known', 'unknown', 'confirmed'] as const)) {
      case 'eq':
        return { fact: key, op: 'eq', value: pick(VALUES) }
      case 'neq':
        return { fact: key, op: 'neq', value: pick(VALUES) }
      case 'in':
        return { fact: key, op: 'in', value: some(() => pick(VALUES), 3) }
      case 'not_in':
        return { fact: key, op: 'not_in', value: some(() => pick(VALUES), 3) }
      case 'gt':
        return { fact: key, op: 'gt', value: pick([0, 1, 2]) }
      case 'gte':
        return { fact: key, op: 'gte', value: pick([0, 1, 2]) }
      case 'lt':
        return { fact: key, op: 'lt', value: pick([0, 1, 2]) }
      case 'lte':
        return { fact: key, op: 'lte', value: pick([0, 1, 2]) }
      case 'known':
        return { fact: key, op: 'known' }
      case 'unknown':
        return { fact: key, op: 'unknown' }
      case 'confirmed':
        return { fact: key, op: 'confirmed' }
    }
  }

  const condition = (depth: number): Condition => {
    if (depth <= 1) return leaf()
    switch (pick(['leaf', 'leaf', 'all', 'any', 'not', 'always'] as const)) {
      case 'leaf':
        return leaf()
      case 'all':
        return { all: some(() => condition(depth - 1), 3) }
      case 'any':
        return { any: some(() => condition(depth - 1), 3) }
      case 'not':
        return { not: condition(depth - 1) }
      case 'always':
        return { always: true }
    }
  }

  const facts = (): FactSet =>
    Object.fromEntries(KEYS.filter(() => random() < 0.75).map(key => [key, fact(key, pick(VALUES), pick(PROVENANCES))]))

  return { condition, facts }
}

interface Case {
  when: Condition
  other: Condition
  facts: FactSet
}

function cases(count: number, seed: number): Case[] {
  const make = build(generator(seed))
  return Array.from({ length: count }, () => ({ when: make.condition(4), other: make.condition(3), facts: make.facts() }))
}

/** Runs a law over all cases and reports the first case that breaks it. */
function holdsForAll(all: Case[], law: (item: Case, options: { confirmedOnly?: boolean }) => boolean): void {
  for (const item of all) {
    for (const options of [{}, { confirmedOnly: true }, { confirmedOnly: false }]) {
      if (!law(item, options)) throw new Error(`law broken for ${JSON.stringify({ ...item, options })}`)
    }
  }
}

const usable = (value: FactValue): boolean => value !== null && !(typeof value === 'string' && value.trim() === '')

describe('laws of condition evaluation', () => {
  const all = cases(3000, 20261128)

  it('generates a varied sample', () => {
    const results = all.map(item => evaluate(item.when, item.facts))
    expect(results.filter(Boolean).length).toBeGreaterThan(500)
    expect(results.filter(result => !result).length).toBeGreaterThan(500)
  })

  it('not is plain negation', () => {
    holdsForAll(all, ({ when, facts }, options) => evaluate({ not: when }, facts, options) === !evaluate(when, facts, options))
  })

  it('all is "and", any is "or"', () => {
    holdsForAll(all, ({ when, other, facts }, options) => {
      const a = evaluate(when, facts, options)
      const b = evaluate(other, facts, options)
      return evaluate({ all: [when, other] }, facts, options) === (a && b) && evaluate({ any: [when, other] }, facts, options) === (a || b)
    })
  })

  it('De Morgan holds', () => {
    holdsForAll(all, ({ when, other, facts }, options) => {
      const left = evaluate({ not: { all: [when, other] } }, facts, options) === evaluate({ any: [{ not: when }, { not: other }] }, facts, options)
      const right = evaluate({ not: { any: [when, other] } }, facts, options) === evaluate({ all: [{ not: when }, { not: other }] }, facts, options)
      return left && right
    })
  })

  it('a group of one is the condition itself', () => {
    holdsForAll(all, ({ when, facts }, options) => {
      const plain = evaluate(when, facts, options)
      return evaluate({ all: [when] }, facts, options) === plain && evaluate({ any: [when] }, facts, options) === plain
    })
  })

  it('confirmedOnly is the same as evaluating without the unconfirmed facts', () => {
    holdsForAll(all, ({ when, facts }) => {
      const confirmedFacts = Object.fromEntries(Object.entries(facts).filter(([, assertion]) => isConfirmed(assertion)))
      return evaluate(when, facts, { confirmedOnly: true }) === evaluate(when, confirmedFacts)
    })
  })

  it('a null or blank fact is the same as no fact', () => {
    holdsForAll(all, ({ when, facts }, options) => {
      const withValues = Object.fromEntries(Object.entries(facts).filter(([, assertion]) => usable(assertion.value)))
      return evaluate(when, facts, options) === evaluate(when, withValues, options)
    })
  })

  it('for one fact: exactly one of known and unknown holds, and comparisons need a known fact', () => {
    const make = build(generator(7))
    for (let i = 0; i < 2000; i += 1) {
      const facts = make.facts()
      for (const options of [{}, { confirmedOnly: true }]) {
        for (const key of KEYS) {
          const value = VALUES[i % VALUES.length] ?? null
          const known = evaluate({ fact: key, op: 'known' }, facts, options)
          const eq = evaluate({ fact: key, op: 'eq', value }, facts, options)
          const isIn = evaluate({ fact: key, op: 'in', value: [value, 'other'] }, facts, options)
          const context = JSON.stringify({ facts, key, value, options })
          expect(evaluate({ fact: key, op: 'unknown' }, facts, options), context).toBe(!known)
          expect(evaluate({ fact: key, op: 'neq', value }, facts, options), context).toBe(known && !eq)
          expect(evaluate({ fact: key, op: 'not_in', value: [value, 'other'] }, facts, options), context).toBe(known && !isIn)
          expect(evaluate({ fact: key, op: 'in', value: [value] }, facts, options), context).toBe(eq)
          expect(evaluate({ fact: key, op: 'confirmed' }, facts, options), context).toBe(evaluate({ fact: key, op: 'known' }, facts, { confirmedOnly: true }))
          if (!known) expect(eq || isIn, context).toBe(false)
          for (const limit of [0, 1, 2]) {
            const gt = evaluate({ fact: key, op: 'gt', value: limit }, facts, options)
            const lte = evaluate({ fact: key, op: 'lte', value: limit }, facts, options)
            const numeric = known && typeof facts[key]?.value === 'number'
            expect(gt !== lte, context).toBe(numeric)
            expect(evaluate({ fact: key, op: 'gte', value: limit }, facts, options), context).toBe(gt || (numeric && eqNumber(facts, key, limit)))
            expect(evaluate({ fact: key, op: 'lt', value: limit }, facts, options), context).toBe(lte && !eqNumber(facts, key, limit))
          }
        }
      }
    }
  })

  it('every generated condition is a valid playbook condition and survives parse unchanged', () => {
    const specs: FactSpec[] = KEYS.map(key => ({ key, type: 'text', description: 'generated', source: 'guest', requiredFor: [] }))
    const raw = { ...wifiPlaybook(), facts: specs, handoverWhen: all.slice(0, 500).map(item => item.when) }
    const [parsed] = playbookApi.parse([raw]).all
    expect(parsed?.handoverWhen).toEqual(raw.handoverWhen)
  })

  it('agrees with shouldHandOver, which is "any" over the handover conditions', () => {
    const playbook = wifiPlaybook()
    for (const { when, other, facts } of all.slice(0, 500)) {
      playbook.handoverWhen = [when, other]
      expect(playbookApi.shouldHandOver(playbook, facts)).toBe(evaluate({ any: [when, other] }, facts))
    }
  })
})

function eqNumber(facts: FactSet, key: string, limit: number): boolean {
  return facts[key]?.value === limit
}
