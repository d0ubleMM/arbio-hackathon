import { isConfirmed } from '@core/contracts'
import type { Condition, FactAssertion, FactSet, FactValue } from '@core/contracts'

export interface EvaluateOptions {
  /** Facts nobody has confirmed yet (provenance 'inferred') count as unknown. */
  confirmedOnly?: boolean
}

type Comparison = Extract<Condition, { fact: string }>
type Ordering = 'gt' | 'gte' | 'lt' | 'lte'

/** null and blank text mean "could not tell". No rule may build on that, so they count as unknown. */
function hasValue(value: FactValue | undefined): boolean {
  if (value === null || value === undefined) return false
  return typeof value !== 'string' || value.trim() !== ''
}

/** The assertion a condition may build on, or undefined when the fact counts as unknown. */
export function usableFact(facts: FactSet, key: string, options: EvaluateOptions = {}): FactAssertion | undefined {
  const assertion = Object.hasOwn(facts, key) ? facts[key] : undefined
  if (assertion === undefined || !hasValue(assertion.value)) return undefined
  // isConfirmed rather than "not inferred": a provenance this code does not know must not unlock tickets.
  if (options.confirmedOnly === true && !isConfirmed(assertion)) return undefined
  return assertion
}

/** Strict equality without type coercion; lists are equal when they hold the same items in the same order. */
export function sameValue(a: FactValue, b: FactValue): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return a === b
  return a.length === b.length && a.every((item, index) => item === b[index])
}

function ordered(op: Ordering, actual: FactValue, limit: number): boolean {
  if (typeof actual !== 'number') return false
  switch (op) {
    case 'gt':
      return actual > limit
    case 'gte':
      return actual >= limit
    case 'lt':
      return actual < limit
    case 'lte':
      return actual <= limit
  }
}

function holds(condition: Comparison, fact: FactAssertion | undefined): boolean {
  switch (condition.op) {
    case 'unknown':
      return fact === undefined
    case 'known':
      return fact !== undefined
    case 'confirmed':
      return isConfirmed(fact)
    case 'eq':
      return fact !== undefined && sameValue(fact.value, condition.value)
    case 'neq':
      return fact !== undefined && !sameValue(fact.value, condition.value)
    case 'in':
      return fact !== undefined && condition.value.some(candidate => sameValue(fact.value, candidate))
    case 'not_in':
      return fact !== undefined && !condition.value.some(candidate => sameValue(fact.value, candidate))
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return fact !== undefined && ordered(condition.op, fact.value, condition.value)
    default:
      return false
  }
}

/**
 * Two-valued logic: every comparison on an unknown fact is false (also neq and not_in), only op 'unknown'
 * is true for it, and 'not' is plain negation. So { not: { op: 'eq' } } holds for an unknown fact while
 * { op: 'neq' } does not; a playbook picks the one it means.
 *
 * in and not_in compare the whole value with each listed value. Nothing is looked up inside a fact whose
 * value is a list: such a fact is a member only if the list of candidates holds an equal list.
 */
export function evaluate(condition: Condition, facts: FactSet, options: EvaluateOptions = {}): boolean {
  if ('all' in condition) return condition.all.every(part => evaluate(part, facts, options))
  if ('any' in condition) return condition.any.some(part => evaluate(part, facts, options))
  if ('not' in condition) return !evaluate(condition.not, facts, options)
  if ('always' in condition) return condition.always === true
  return holds(condition, usableFact(facts, condition.fact, options))
}
