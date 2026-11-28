import type { SelfHelpStep, UnitAttributeValue } from '@core/contracts'
import type { CaseView } from './case-view'
import { lookupAttribute } from './facts'

const UNIT_PLACEHOLDER = /\{\{\s*unit\.([^{}]+)\}\}/g

/** Attribute keys a step needs: the ones it declares and the ones its texts refer to. */
export function attributesOfStep(step: SelfHelpStep): string[] {
  const keys = [...step.requiresAttributes]
  for (const text of Object.values(step.instruction)) {
    if (text === undefined) continue
    for (const match of text.matchAll(UNIT_PLACEHOLDER)) {
      const key = (match[1] ?? '').trim()
      if (key !== '' && !keys.includes(key)) keys.push(key)
    }
  }
  return keys
}

/** The attributes a step needs, looked up, and the ones nobody knows yet. */
export function stepAttributes(view: CaseView, step: SelfHelpStep): { attributes: Record<string, UnitAttributeValue>; missing: string[] } {
  const attributes: Record<string, UnitAttributeValue> = {}
  const missing: string[] = []
  for (const key of attributesOfStep(step)) {
    const value = lookupAttribute(view, key)
    if (value === undefined) missing.push(key)
    else attributes[key] = value
  }
  return { attributes, missing }
}

export function selfHelpAttempts(view: CaseView): number {
  return view.case.selfHelp.length
}
