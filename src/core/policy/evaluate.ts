import type {
  AgentAction,
  AgentActionType,
  PolicyInput,
  PolicyRules,
  PolicySubject,
  PolicyVerdict,
  SystemActionType,
  VerificationPurpose,
} from '@core/contracts'
import { evaluateCompensation } from './money'
import { formatMinor, isMoney, unreachable } from './minor'
import { POLICY_RULE } from './rule-ids'
import { allow, deny, needsStaffApproval } from './verdict'
import { checkVerification } from './verification'

type SubjectKind = PolicySubject['kind']
type DispatchSubject = Extract<PolicySubject, { kind: 'dispatch' }>
type ContractorCostSubject = Extract<PolicySubject, { kind: 'contractor_cost' }>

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

const SUBJECT_KINDS: Record<SubjectKind, true> = {
  agent_action: true,
  compensation: true,
  system_action: true,
  dispatch: true,
  contractor_cost: true,
}

function evaluateAgentAction(input: PolicyInput, action: AgentAction): PolicyVerdict {
  const type: string = action.type
  if (!Object.hasOwn(CLOSED_IN_ALWAYS_HUMAN, type)) {
    return deny(POLICY_RULE.actionUnknown, 'the action is not one of the moves the agent has; nothing is allowed')
  }
  const category = input.case.category
  const alwaysHuman = category !== null && input.rules.alwaysHumanCategories.includes(category)
  if (alwaysHuman && CLOSED_IN_ALWAYS_HUMAN[action.type]) {
    return deny(POLICY_RULE.actionAlwaysHuman, `a person always handles this category; ${action.type} is closed to the agent`)
  }
  return allow(CHECKED_AGAIN[action.type] ?? `${action.type} is open to the agent in this case`)
}

/** The one-time code a system action requires, if the guest has not passed it or it is no longer valid. */
function missingVerification(input: PolicyInput, purpose: VerificationPurpose | undefined): { purpose: VerificationPurpose; detail: string } | undefined {
  if (purpose === undefined) return undefined
  const check = checkVerification(input.case, purpose, input.rules, input.now)
  return check.valid ? undefined : { purpose, detail: check.detail }
}

function evaluateSystemAction(input: PolicyInput, action: SystemActionType): PolicyVerdict {
  const configured = input.rules.systemActions
  if (typeof action !== 'string' || !Object.hasOwn(configured, action)) {
    return deny(POLICY_RULE.systemUnknownAction, 'the policy has no rule for this system action; nothing is allowed')
  }
  const rule = configured[action]
  const missing = missingVerification(input, rule.verification)

  // Only an explicit false waives the approval.
  if (rule.staffApproval !== false) {
    const verdict = needsStaffApproval(POLICY_RULE.systemStaffApproval, `${action} needs approval by the back office`)
    if (missing !== undefined) {
      // The approval does not replace the one-time code, so the verdict names both.
      verdict.verification = missing.purpose
      verdict.ruleIds.push(POLICY_RULE.systemVerification)
      verdict.reasons.push(missing.detail)
    }
    return verdict
  }
  if (missing !== undefined) {
    return { outcome: 'needs_guest_verification', verification: missing.purpose, ruleIds: [POLICY_RULE.systemVerification], reasons: [missing.detail] }
  }
  return allow(
    rule.verification === undefined
      ? `${action} needs neither approval nor a one-time code`
      : `${action} needs no approval and the guest passed the one-time code for ${rule.verification}`,
  )
}

function evaluateDispatch(rules: PolicyRules, subject: DispatchSubject): PolicyVerdict {
  // Fail closed: only an explicit false counts as "not external" or as "no approval needed".
  if (subject.external !== false && rules.contractor.externalNeedsApproval !== false) {
    const urgency = subject.actFirst === true ? ', also when the work is urgent' : ''
    return needsStaffApproval(POLICY_RULE.dispatchExternalApproval, `engaging an external firm needs approval by the back office${urgency}`)
  }
  return allow(subject.external === false ? 'the work goes to a contractor of the company' : 'external firms may be engaged without approval')
}

function evaluateContractorCost(rules: PolicyRules, subject: ContractorCostSubject): PolicyVerdict {
  const limit = rules.contractor.costApprovalAbove
  // The estimate was read from a craftsman's message by a model: anything that is not an amount goes to a person.
  if (!isMoney(subject.amount) || !isMoney(limit)) {
    return needsStaffApproval(POLICY_RULE.contractorCostLimit, 'the cost estimate or the approval limit is not a readable amount; a person decides')
  }
  const cost = formatMinor(subject.amount.amountMinor)
  const allowed = formatMinor(limit.amountMinor)
  if (subject.amount.amountMinor > limit.amountMinor) {
    return needsStaffApproval(POLICY_RULE.contractorCostLimit, `the cost estimate of ${cost} is above the approval limit of ${allowed}`)
  }
  return allow(`the cost estimate of ${cost} is within the approval limit of ${allowed}`)
}

function evaluateSubject(input: PolicyInput): PolicyVerdict {
  const subject = input.subject
  switch (subject.kind) {
    case 'agent_action':
      return evaluateAgentAction(input, subject.action)
    case 'compensation':
      return evaluateCompensation(input, subject)
    case 'system_action':
      return evaluateSystemAction(input, subject.action)
    case 'dispatch':
      return evaluateDispatch(input.rules, subject)
    case 'contractor_cost':
      return evaluateContractorCost(input.rules, subject)
    default:
      unreachable(subject)
      return deny(POLICY_RULE.unknownSubject, 'the policy does not know this kind of request; nothing is allowed')
  }
}

/** Names the subject in a failure reason without echoing a value the policy does not know. */
function subjectKindOf(input: unknown): string {
  if (typeof input !== 'object' || input === null || !('subject' in input)) return 'unknown'
  const subject = input.subject
  if (typeof subject !== 'object' || subject === null || !('kind' in subject)) return 'unknown'
  const kind = subject.kind
  return typeof kind === 'string' && Object.hasOwn(SUBJECT_KINDS, kind) ? kind : 'unknown'
}

/**
 * The single gate for everything that costs money, reveals a secret, lets someone in or changes a
 * reservation. It never throws and never lets an error pass as permission: if the input is so damaged that
 * a rule cannot be evaluated, the answer is deny.
 */
export function evaluate(input: PolicyInput): PolicyVerdict {
  try {
    return evaluateSubject(input)
  } catch (error) {
    // Only the error class is recorded: verdicts are stored in the event log, messages could quote input.
    const errorClass = error instanceof Error ? error.name : 'non-error value'
    return deny(
      POLICY_RULE.evaluationFailed,
      `the policy could not be evaluated for subject ${subjectKindOf(input)} (${errorClass}); nothing is allowed`,
    )
  }
}
