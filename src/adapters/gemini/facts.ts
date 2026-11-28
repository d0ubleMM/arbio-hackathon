import type { FactSpec, FactValue } from '@core/contracts'
import type { JsonSchema } from './client'
import { clamp01, cleanLine, referenceLine } from './text'

/**
 * Facts are asked for as one typed output field per fact spec, so the schema itself carries the closed
 * sets: the fields are exactly the given fact keys and an enum fact can only take one of its options.
 * Output fields are named f0, f1, ... because fact keys contain dots and can be long; the plan maps them
 * back. Every field is required and "not stated" has an explicit value, which the structured-output
 * documentation recommends over optional fields.
 */

/** What an enum fact answers when the content does not say. Never a real option (see planFacts). */
export const UNKNOWN_OPTION = '__unknown__'

const MAX_FACT_SPECS = 40
const MAX_TEXT_FACT_CHARS = 400
/** The longest fact description of the seed playbooks has about 400 characters; a cut one loses the definition of its last options. */
const MAX_DESCRIPTION_CHARS = 500
const MAX_OPTION_CHARS = 80

export interface PlannedFact {
  /** Name of the output field. */
  field: string
  spec: FactSpec
  /** Allowed values of an enum fact; empty for other types. */
  options: string[]
}

export interface FactPlan {
  facts: PlannedFact[]
}

export interface ExtractedFact {
  key: string
  value: FactValue
  confidence: number
}

/** Keeps the specs a model can fill: first occurrence per key, enum facts only with usable options. */
export function planFacts(specs: FactSpec[]): FactPlan {
  const seen = new Set<string>()
  const facts: PlannedFact[] = []
  for (const spec of specs) {
    if (facts.length >= MAX_FACT_SPECS || seen.has(spec.key)) continue
    const options = spec.type === 'enum' ? usableOptions(spec.options) : []
    if (spec.type === 'enum' && options.length === 0) continue
    seen.add(spec.key)
    facts.push({ field: `f${facts.length}`, spec, options })
  }
  return { facts }
}

function usableOptions(options: string[] | undefined): string[] {
  const unique = new Set((options ?? []).filter((option) => option !== '' && option !== UNKNOWN_OPTION))
  return [...unique]
}

export function factsSchema(plan: FactPlan): JsonSchema {
  const properties: Record<string, JsonSchema> = {}
  for (const fact of plan.facts) properties[fact.field] = factSchema(fact)
  return { type: 'object', properties, required: plan.facts.map((fact) => fact.field), additionalProperties: false }
}

function factSchema(fact: PlannedFact): JsonSchema {
  return {
    type: 'object',
    description: `${referenceLine(fact.spec.key, 120)}: ${referenceLine(fact.spec.description, MAX_DESCRIPTION_CHARS)}`,
    properties: { v: valueSchema(fact), c: { type: 'number', description: 'Probability between 0 and 1 that v is right.' } },
    required: ['v', 'c'],
    additionalProperties: false,
  }
}

function valueSchema(fact: PlannedFact): JsonSchema {
  switch (fact.spec.type) {
    case 'enum':
      return { type: 'string', enum: [...fact.options, UNKNOWN_OPTION] }
    case 'boolean':
      return { type: ['boolean', 'null'] }
    case 'number':
      return { type: ['number', 'null'] }
    case 'text':
      return { type: ['string', 'null'] }
  }
}

/** The fact list as prompt lines. Reference data from our own playbooks, nothing else. */
export function factsReference(plan: FactPlan): string[] {
  return plan.facts.map((fact) => {
    const type = fact.spec.type === 'enum' ? `enum: ${fact.options.map((option) => referenceLine(option, MAX_OPTION_CHARS)).join(' | ')}` : fact.spec.type
    return `${fact.field} = ${referenceLine(fact.spec.key, 120)} | ${type} | ${referenceLine(fact.spec.description, MAX_DESCRIPTION_CHARS)}`
  })
}

/**
 * Reads the facts object of an answer. Anything that is not a planned field with a value of the right
 * type is dropped; "not stated" is skipped silently. Returns how many entries had to be dropped.
 */
export function readFacts(raw: unknown, plan: FactPlan): { facts: ExtractedFact[]; dropped: number } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { facts: [], dropped: 0 }
  const answer: Record<string, unknown> = { ...raw }
  const facts: ExtractedFact[] = []
  let dropped = Object.keys(answer).filter((field) => !plan.facts.some((fact) => fact.field === field)).length
  for (const planned of plan.facts) {
    const read = readFact(answer[planned.field], planned)
    if (read === 'invalid') dropped += 1
    else if (read !== 'unknown') facts.push(read)
  }
  return { facts, dropped }
}

function readFact(entry: unknown, planned: PlannedFact): ExtractedFact | 'unknown' | 'invalid' {
  if (entry === undefined) return 'unknown'
  if (typeof entry !== 'object' || entry === null) return 'invalid'
  const { v, c } = entry as { v?: unknown; c?: unknown }
  if (v === null || v === undefined || v === UNKNOWN_OPTION) return 'unknown'
  const value = readValue(v, planned)
  if (value === undefined || typeof c !== 'number' || !Number.isFinite(c)) return 'invalid'
  return { key: planned.spec.key, value, confidence: clamp01(c) }
}

function readValue(value: unknown, planned: PlannedFact): FactValue | undefined {
  switch (planned.spec.type) {
    case 'enum':
      return typeof value === 'string' && planned.options.includes(value) ? value : undefined
    case 'boolean':
      return typeof value === 'boolean' ? value : undefined
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined
    case 'text':
      return typeof value === 'string' ? nonEmpty(cleanLine(value, MAX_TEXT_FACT_CHARS)) : undefined
  }
}

function nonEmpty(text: string): string | undefined {
  return text === '' ? undefined : text
}
