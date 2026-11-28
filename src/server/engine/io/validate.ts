import { asId, CASE_CATEGORIES, isConfirmed } from '@core/contracts'
import type { CaseCategory, FactSet, FactSpec, FactValue, IsoTime, Money, NormalizedBox, Team, TimeWindow } from '@core/contracts'

/**
 * Everything a model returns is untrusted: these checks hold it against closed schemas before it becomes an
 * event. Rejections are reported by closed reason, never with the offending content.
 */

export type RejectReason = 'fact_key_unknown' | 'fact_value_invalid' | 'fact_already_confirmed'

export interface CheckedFact {
  key: string
  value: Exclude<FactValue, null>
  confidence: number
}

const MAX_TEXT_FACT = 500
const MAX_LINE = 300

export function clamp01(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(1, Math.max(0, value))
}

/**
 * The redactor marks a number it knows as a code of the flat differently ([SECRET]) from a number that merely
 * looks like one ([CODE], [NUMBER]). A model repeats these marks in what it writes, and some of that is shown
 * back to the guest ("understood: ..."): a guest who lists candidate numbers could read off which of them is a
 * real code. In everything taken over from a model the three marks therefore become one.
 */
const NUMBER_MARKS = /\[(?:SECRET|CODE|NUMBER)\]/g
export const NEUTRAL_MARK = '[…]'

export function cleanText(value: unknown, max = MAX_LINE): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.replace(NUMBER_MARKS, NEUTRAL_MARK).replace(/\s+/g, ' ').trim()
  if (text.length === 0) return undefined
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

export function cleanLines(value: unknown, maxLines = 8, maxLength = MAX_LINE): string[] {
  if (!Array.isArray(value)) return []
  return value.map(line => cleanText(line, maxLength)).filter((line): line is string => line !== undefined).slice(0, maxLines)
}

function checkValue(spec: FactSpec, value: unknown): Exclude<FactValue, null> | undefined {
  switch (spec.type) {
    case 'enum':
      return typeof value === 'string' && (spec.options ?? []).includes(value) ? value : undefined
    case 'boolean':
      return typeof value === 'boolean' ? value : undefined
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined
    case 'text':
      return cleanText(value, MAX_TEXT_FACT)
  }
}

/**
 * Keeps facts whose key is in the specs and whose value fits the spec. Nulls ("could not tell") are dropped
 * silently: they would erase what is known. A fact that is already confirmed is never overwritten by a guess.
 * Per key, the most confident reading wins.
 */
export function checkFacts(
  raw: unknown,
  specs: readonly FactSpec[],
  known: FactSet,
): { facts: CheckedFact[]; rejected: RejectReason[] } {
  const byKey = new Map(specs.map(spec => [spec.key, spec]))
  const kept = new Map<string, CheckedFact>()
  const rejected = new Set<RejectReason>()
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (typeof entry !== 'object' || entry === null) continue
    const key: unknown = Reflect.get(entry, 'key')
    const value: unknown = Reflect.get(entry, 'value')
    if (value === null || value === undefined) continue
    const spec = typeof key === 'string' ? byKey.get(key) : undefined
    if (spec === undefined) {
      rejected.add('fact_key_unknown')
      continue
    }
    const checked = checkValue(spec, value)
    if (checked === undefined) {
      rejected.add('fact_value_invalid')
      continue
    }
    if (isConfirmed(known[spec.key])) {
      if (!sameValue(known[spec.key]?.value, checked)) rejected.add('fact_already_confirmed')
      continue
    }
    const confidence = clamp01(Reflect.get(entry, 'confidence'), 0.5)
    const previous = kept.get(spec.key)
    if (previous === undefined || previous.confidence < confidence) kept.set(spec.key, { key: spec.key, value: checked, confidence })
  }
  return { facts: [...kept.values()], rejected: [...rejected] }
}

export function sameValue(a: FactValue | undefined, b: FactValue | undefined): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, index) => item === b[index])
  return a === b
}

/** Drops facts that would assert exactly what the case already holds with the same provenance. */
export function onlyNews(facts: CheckedFact[], known: FactSet): CheckedFact[] {
  return facts.filter(fact => {
    const current = known[fact.key]
    return current === undefined || current.provenance !== 'inferred' || !sameValue(current.value, fact.value)
  })
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/

export function checkIso(value: unknown): IsoTime | undefined {
  if (typeof value !== 'string' || !ISO.test(value)) return undefined
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? undefined : asId<IsoTime>(new Date(ms).toISOString())
}

export function checkWindow(value: unknown): TimeWindow | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const from = checkIso(Reflect.get(value, 'from'))
  const to = checkIso(Reflect.get(value, 'to'))
  if (from === undefined || to === undefined || to < from) return undefined
  return { from, to }
}

const MAX_MONEY_MINOR = 100_000_000

export function checkMoney(value: unknown): Money | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const amount: unknown = Reflect.get(value, 'amountMinor')
  if (Reflect.get(value, 'currency') !== 'EUR' || typeof amount !== 'number' || !Number.isInteger(amount)) return undefined
  return amount >= 0 && amount <= MAX_MONEY_MINOR ? { amountMinor: amount, currency: 'EUR' } : undefined
}

export function checkBox(value: unknown): NormalizedBox | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const parts = ['x', 'y', 'w', 'h'].map(name => Reflect.get(value, name))
  if (!parts.every(part => typeof part === 'number' && Number.isFinite(part) && part >= 0 && part <= 1)) return undefined
  const [x, y, w, h] = parts as number[]
  return { x, y, w, h }
}

const TEAMS: readonly Team[] = ['maintenance', 'cleaning', 'local_ops', 'guest_comms', 'guest_experience', 'central_ops', 'finance']

export function checkTeam(value: unknown): Team | undefined {
  return TEAMS.find(team => team === value)
}

export function checkCategory(value: unknown): CaseCategory | undefined {
  return CASE_CATEGORIES.find(category => category === value)
}

export function oneOf<T extends string>(value: unknown, options: readonly T[]): T | undefined {
  return options.find(option => option === value)
}
