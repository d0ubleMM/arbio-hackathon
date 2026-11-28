import { guestRequestedCompensation } from '../compensation-request'
import type { AgentAction, AgentActionType, PolicyInput, PolicyVerdict } from '@core/contracts'
import { alwaysHumanFinding, isAlwaysHuman } from './categories'
import { fixFirstFinding } from './fix-first'
import { POLICY_RULE } from './rule-ids'
import { allow, deny, denyFor } from './verdict'

/**
 * Which moves are closed to the agent in a category that a person always handles. Listing every action type
 * makes a new one a compile error here until someone has decided on which side it belongs.
 */
const CLOSED_IN_ALWAYS_HUMAN: Record<AgentActionType, boolean> = {
  ask_guest: false,
  request_media: false,
  offer_live_session: false,
  instruct_guest: true,
  run_system_action: true,
  propose_plan: true,
  check_resolution: false,
  ask_backoffice: false,
  propose_compensation: true,
  offer_human: false,
  handover: false,
  resolve: true,
  wait: false,
}

/** What the pre-check of an action leaves to a second check under the action's own subject. */
const CHECKED_AGAIN: Partial<Record<AgentActionType, string>> = {
  propose_compensation: 'pre-check only: the amount is checked again as a compensation subject',
  run_system_action: 'pre-check only: the action is checked again as a system_action subject',
}

/** A pre-check of the agent's move. Money and system actions still have to pass under their own subjects. */
export function evaluateAgentAction(input: PolicyInput, action: AgentAction): PolicyVerdict {
  const type: string = action.type
  if (!Object.hasOwn(CLOSED_IN_ALWAYS_HUMAN, type)) {
    return deny(POLICY_RULE.actionUnknown, 'the action is not one of the moves the agent has; nothing is allowed')
  }
  const category = input.case.category
  if (category !== null && isAlwaysHuman(input.rules, category) && CLOSED_IN_ALWAYS_HUMAN[action.type]) {
    return denyFor(alwaysHumanFinding(category, `${action.type} is closed to the agent`))
  }
  if (action.type === 'propose_compensation') {
    if (!guestRequestedCompensation(input.case)) return deny(POLICY_RULE.moneyGuestRequest, 'the guest has not requested compensation for this case')
    const blocked = fixFirstFinding(input)
    if (blocked !== undefined) return denyFor(blocked)
  }
  return allow(CHECKED_AGAIN[action.type] ?? `${action.type} is open to the agent in this case`)
}
