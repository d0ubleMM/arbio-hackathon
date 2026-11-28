import type { PolicyRules } from '@core/contracts'
import { POLICY_RULE } from './rule-ids'
import type { Finding } from './verdict'

/** Exact match only: "Gas_or_fire" or "gas_or_fire " is not the category gas_or_fire. */
export function isAlwaysHuman(rules: PolicyRules, category: string | null): boolean {
  return category !== null && rules.alwaysHumanCategories.some((listed) => listed === category)
}

export function alwaysHumanFinding(category: string, what: string): Finding {
  return { ruleId: POLICY_RULE.actionAlwaysHuman, reason: `a person always handles ${category}; ${what}` }
}
