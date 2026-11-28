import type { PolicyInput, PolicySubject, PolicyVerdict } from '@core/contracts'
import { evaluateAgentAction } from './agent-action'
import { evaluateGuestConsent } from './consent'
import { evaluateContractorCost, evaluateDispatch } from './contractor'
import { unreachable } from './minor'
import { evaluateCompensation } from './money'
import { POLICY_RULE } from './rule-ids'
import { evaluateSystemAction } from './system-action'
import { deny } from './verdict'

type SubjectKind = PolicySubject['kind']

const SUBJECT_KINDS: Record<SubjectKind, true> = {
  agent_action: true,
  compensation: true,
  system_action: true,
  dispatch: true,
  contractor_cost: true,
  guest_consent: true,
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
    case 'guest_consent':
      return evaluateGuestConsent(input, subject.purpose)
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
