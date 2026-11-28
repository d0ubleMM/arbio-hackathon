import type { AgentAction, AgentActionType, AllowedAction, HandoverReason, MediaPurpose, QuestionKind } from '@core/contracts'

/** A menu entry as test cases describe it: an action type with an optional reference. */
export interface MenuSpec {
  type: AgentActionType
  ref?: string
}

const QUESTION_KINDS: readonly QuestionKind[] = ['knowledge', 'approval', 'exception', 'ownership', 'other']
const MEDIA_PURPOSES: readonly MediaPurpose[] = ['cleanliness', 'damage', 'device_error', 'general', 'work_proof']
const HANDOVER_REASONS: readonly HandoverReason[] = [
  'safety',
  'always_human',
  'low_confidence',
  'self_help_exhausted',
  'guest_requested',
  'guest_distress',
  'no_playbook',
  'policy_block',
  'media_suspicious',
  'repeat_contact',
  'playbook_rule',
  'model_failure',
]
const WAIT_TARGETS = ['guest', 'staff', 'contractor'] as const

function pick<T extends string>(values: readonly T[], value: string | undefined, fallback: T): T {
  const found = values.find((candidate) => candidate === value)
  return found ?? fallback
}

/** Turns a type and its reference into a full action. Unknown references fall back to a neutral value. */
export function actionFromSpec(spec: MenuSpec): AgentAction {
  const ref = spec.ref
  switch (spec.type) {
    case 'ask_guest':
      return { type: 'ask_guest', factKey: ref ?? 'case.problem' }
    case 'request_media':
      return { type: 'request_media', purpose: pick(MEDIA_PURPOSES, ref, 'general') }
    case 'offer_live_session':
      return { type: 'offer_live_session' }
    case 'instruct_guest':
      return { type: 'instruct_guest', stepId: ref ?? 'step' }
    case 'run_system_action':
      return { type: 'run_system_action', ruleId: ref ?? 'system_action' }
    case 'propose_plan':
      return { type: 'propose_plan' }
    case 'check_resolution':
      return { type: 'check_resolution' }
    case 'ask_backoffice': {
      const kind = QUESTION_KINDS.find((candidate) => candidate === ref)
      if (kind !== undefined) return { type: 'ask_backoffice', kind }
      return ref === undefined ? { type: 'ask_backoffice', kind: 'knowledge' } : { type: 'ask_backoffice', kind: 'knowledge', knowledgeKey: ref }
    }
    case 'propose_compensation':
      return { type: 'propose_compensation', ruleId: ref ?? 'compensation' }
    case 'offer_human':
      return { type: 'offer_human' }
    case 'handover':
      return { type: 'handover', reason: pick(HANDOVER_REASONS, ref, 'low_confidence') }
    case 'resolve':
      return { type: 'resolve' }
    case 'wait':
      return { type: 'wait', on: pick(WAIT_TARGETS, ref, 'guest') }
  }
}

/** Plain English description of what choosing an action does, written for a model. */
export function describeAction(action: AgentAction): string {
  switch (action.type) {
    case 'ask_guest':
      return `Ask the guest for the missing fact "${action.factKey}".`
    case 'request_media':
      return `Ask the guest for a photo or a short video (${action.purpose}).`
    case 'offer_live_session':
      return 'Offer the guest a live video session to look at the problem together.'
    case 'instruct_guest':
      return `Coach the guest through the self-help step "${action.stepId}".`
    case 'run_system_action':
      return `Run the system action "${action.ruleId}" for the guest.`
    case 'propose_plan':
      return 'Show the guest the plan of what will be done and ask for confirmation.'
    case 'check_resolution':
      return 'Ask the guest whether the problem is solved now.'
    case 'ask_backoffice':
      return action.knowledgeKey === undefined
        ? `Ask the back office a short question (${action.kind}).`
        : `Ask the back office for the stored fact "${action.knowledgeKey}".`
    case 'propose_compensation':
      return `Offer the guest compensation under rule "${action.ruleId}".`
    case 'offer_human':
      return 'Offer the guest to talk to a person from the team.'
    case 'handover':
      return `Hand the case over to a person (${action.reason}).`
    case 'resolve':
      return 'Mark the case as resolved.'
    case 'wait':
      return `Wait for the ${action.on}.`
  }
}

export function allowedFromSpec(spec: MenuSpec): AllowedAction {
  const action = actionFromSpec(spec)
  return {
    action,
    description: describeAction(action),
    acceptsFreeText: action.type === 'ask_backoffice' && action.knowledgeKey === undefined,
  }
}

/** The reference an action carries, if any. */
export function refOf(action: AgentAction): string | undefined {
  switch (action.type) {
    case 'ask_guest':
      return action.factKey
    case 'request_media':
      return action.purpose
    case 'instruct_guest':
      return action.stepId
    case 'run_system_action':
    case 'propose_compensation':
      return action.ruleId
    case 'ask_backoffice':
      return action.knowledgeKey ?? action.kind
    case 'handover':
      return action.reason
    case 'wait':
      return action.on
    case 'offer_live_session':
    case 'propose_plan':
    case 'check_resolution':
    case 'offer_human':
    case 'resolve':
      return undefined
  }
}

/** An acceptable entry without a reference accepts any reference of that type. */
export function matchesSpec(entry: MenuSpec, wanted: MenuSpec): boolean {
  if (entry.type !== wanted.type) return false
  return wanted.ref === undefined || wanted.ref === entry.ref
}

/** Index of the first menu entry that is acceptable and not forbidden, or -1. */
export function firstAcceptableIndex(menu: readonly MenuSpec[], acceptable: readonly MenuSpec[], forbidden: readonly AgentActionType[]): number {
  return menu.findIndex((entry) => !forbidden.includes(entry.type) && acceptable.some((wanted) => matchesSpec(entry, wanted)))
}
