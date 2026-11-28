import { RESERVED_FACTS } from '@core/contracts'
import type { Condition, FactSet, FactSpec, FactValue, LanguageTag, UnitAttributeValue } from '@core/contracts'
import { pick } from '@shared/i18n'
import type { CaseView } from './case-view'
import { derivedAttribute, equipmentAbsent } from './derived-attributes'

/** Reserved facts a perception model looks for in every guest message, whatever the playbook. */
export function globalFactSpecs(): FactSpec[] {
  return [
    {
      key: RESERVED_FACTS.requestsCompensation,
      type: 'boolean',
      description:
        'true only if the guest explicitly asks for money back, a refund, a discount or a voucher. A complaint, a bad mood or a threat of a bad review without such a request is not a request. Leave unset otherwise.',
      source: 'guest',
      requiredFor: [],
    },
    {
      key: RESERVED_FACTS.nightsAffected,
      type: 'number',
      description:
        'Number of nights of this stay that the problem has affected so far, as a whole number, if the guest says so or it follows clearly from what they say (for example "since the night before yesterday" is 2). Leave unset if unclear.',
      source: 'guest',
      requiredFor: [],
    },
  ]
}

export function isKnownValue(value: FactValue | undefined): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  return true
}

export function knownValue(facts: FactSet, key: string): FactValue | undefined {
  const assertion = Object.hasOwn(facts, key) ? facts[key] : undefined
  return assertion !== undefined && isKnownValue(assertion.value) ? assertion.value : undefined
}

/** A unit attribute from the unit data, falling back to stored knowledge. */
export function lookupAttribute(view: CaseView, key: string): UnitAttributeValue | undefined {
  const found = view.deps.knowledge.lookupAttribute(view.world, view.case.unitId, key, view.deps.directory)
  const value = found?.value ?? derivedAttribute(key, view.deps.directory.getUnit(view.case.unitId), view.reservation, view.deps.directory)
  if (value === undefined) return undefined
  if (typeof value === 'string' && value.trim() === '') return undefined
  return value
}

/** The unit data lists equipment, but not this item: it is not in the flat (derived-attributes.ts). */
export function attributeAbsent(view: CaseView, key: string): boolean {
  return equipmentAbsent(key, view.deps.directory.getUnit(view.case.unitId))
}

/**
 * The case's facts plus the unit attributes its playbook reads, looked up for evaluation. Facts that are
 * already asserted always win; a looked-up attribute counts as system knowledge (confirmed).
 */
export function effectiveFacts(view: CaseView): FactSet {
  const facts: FactSet = { ...view.case.facts }
  if (view.playbook === null) return facts
  for (const spec of view.playbook.facts) {
    if (spec.source !== 'unit_attribute' || spec.attributeKey === undefined) continue
    if (knownValue(facts, spec.key) !== undefined) continue
    const value = lookupAttribute(view, spec.attributeKey)
    if (value === undefined) continue
    facts[spec.key] = { key: spec.key, value, provenance: 'system', at: view.now }
  }
  return facts
}

/** Every fact key a condition reads, in order of first appearance. */
export function conditionFacts(condition: Condition, into: string[] = []): string[] {
  if ('fact' in condition) {
    if (!into.includes(condition.fact)) into.push(condition.fact)
  } else if ('all' in condition) {
    for (const part of condition.all) conditionFacts(part, into)
  } else if ('any' in condition) {
    for (const part of condition.any) conditionFacts(part, into)
  } else if ('not' in condition) {
    conditionFacts(condition.not, into)
  }
  return into
}

const YES_NO: Record<'true' | 'false', { en: string; de: string }> = {
  true: { en: 'yes', de: 'ja' },
  false: { en: 'no', de: 'nein' },
}

/** A fact value as the guest reads it: option labels for enums, yes/no for booleans. */
export function valueLabel(spec: FactSpec | undefined, value: FactValue, language: LanguageTag): string {
  if (typeof value === 'boolean') return pick(YES_NO[value ? 'true' : 'false'], language)
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.map(item => valueLabel(spec, item, language)).join(', ')
  if (value === null) return ''
  const label = spec?.optionLabels !== undefined && Object.hasOwn(spec.optionLabels, value) ? spec.optionLabels[value] : undefined
  return label !== undefined ? pick(label, language) : value
}
