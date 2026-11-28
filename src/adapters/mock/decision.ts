import type { DecisionContext, DecisionModel, ModelDecision, ModelRef } from '@core/contracts'

export const RULE_DECISION_REF: ModelRef = { provider: 'rules', model: 'first-allowed-1' }
export const SCRIPTED_DECISION_REF: ModelRef = { provider: 'mock', model: 'scripted-1' }

/** The engine orders the menu by preference, so the first entry is the deterministic baseline. */
function firstEntry(context: DecisionContext): ModelDecision {
  const first = context.allowed[0]
  const rationale = first === undefined ? 'Rule baseline: the menu is empty.' : `Rule baseline: first allowed action (${first.action.type}).`
  return { choice: 0, confidence: 1, rationale }
}

export function createRuleBasedDecisionModel(): DecisionModel {
  return {
    ref: RULE_DECISION_REF,
    async decide(context) {
      return firstEntry(context)
    },
  }
}

/** Replays the given decisions in order, then falls back to the rule baseline. The script is copied, never mutated. */
export function createScriptedDecisionModel(script: ModelDecision[]): DecisionModel {
  const queue = script.map(decision => ({ ...decision }))
  let next = 0
  return {
    ref: SCRIPTED_DECISION_REF,
    async decide(context) {
      const scripted = queue[next]
      if (scripted === undefined) return firstEntry(context)
      next += 1
      return { ...scripted }
    },
  }
}
