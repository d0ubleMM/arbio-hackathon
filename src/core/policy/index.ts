import type { PolicyApi } from '@core/contracts'
import { computeCompensation } from './compensation'
import { evaluate } from './evaluate'
import { parseRules } from './rules'
import { verificationValid } from './verification'

/**
 * The policy: every action that costs money, reveals a secret, lets someone into an apartment or changes a
 * reservation is decided here, in code, against rules that are data. Pure functions only; nothing in this
 * module reads a clock, a model output or a message.
 *
 * What a caller has to know:
 * - A verdict holds for the world it was given. Grant one compensation at a time and fold its events before
 *   asking about the next one; two requests judged against the same world can each fit the same limit.
 * - The policy keeps no memory of approvals. After staff approved something, act on that approval; asking
 *   again returns needs_staff_approval again.
 * - An agent_action verdict is a pre-check of the move. The amount of a compensation and a system action
 *   still have to pass under their own subjects.
 */
export const policyApi: PolicyApi = {
  parseRules,
  evaluate,
  computeCompensation,
  verificationValid,
}

export { PolicyRulesError } from './rules'
export { POLICY_RULE, POLICY_RULE_LABELS, describePolicyRule, isPolicyRuleId } from './rule-ids'
export type { PolicyRuleId } from './rule-ids'
