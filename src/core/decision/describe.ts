import { RESERVED_FACTS, assertNever } from '@core/contracts'
import type { AgentAction } from '@core/contracts'
import type { CaseView } from './case-view'
import { effectiveFacts } from './facts'
import { planBasis } from './plan-basis'

/** Plain English for the decision model: what choosing this entry does. Never contains guest data or secrets. */
export function describe(view: CaseView, action: AgentAction): string {
  const playbook = view.playbook
  switch (action.type) {
    case 'ask_guest': {
      if (action.factKey === RESERVED_FACTS.problem) return 'Ask the guest to describe the problem in their own words.'
      const spec = playbook?.facts.find(item => item.key === action.factKey)
      return `Ask the guest one question to learn ${action.factKey}: "${spec?.askGuest?.en ?? action.factKey}"`
    }
    case 'request_media':
      return `Ask the guest for a photo or a short video (${action.purpose}) so the problem can be seen.`
    case 'offer_live_session':
      return 'Offer a live video call so the guest can show the problem and receive spoken guidance.'
    case 'instruct_guest': {
      const step = playbook?.selfHelp.find(item => item.id === action.stepId)
      const check = step?.successCheck?.en
      return `Send the guest the self-help step "${action.stepId}" and ask whether it helped.${check === undefined ? '' : ` It worked if: ${check}`}`
    }
    case 'run_system_action': {
      const rule = playbook?.systemActions.find(item => item.id === action.ruleId)
      return `Let the system do "${rule?.action ?? action.ruleId}" itself (rule ${action.ruleId}); the policy decides whether a one-time code or an approval is needed first.`
    }
    case 'propose_plan': {
      const labels = playbook === null ? [] : planBasis(view, playbook, effectiveFacts(view)).work.map(rule => rule.guestLabel.en)
      return `Show the guest a plan card with what was understood and what happens next (${labels.join('; ')}) and ask them to confirm it.`
    }
    case 'check_resolution':
      return 'Ask the guest whether the problem is solved now.'
    case 'resolve':
      return 'Close the case with a short closing message: the guest said everything works again.'
    case 'ask_backoffice':
      return action.knowledgeKey !== undefined
        ? `Ask the back office for the unit attribute "${action.knowledgeKey}" that a self-help step needs; the guest is told until when they hear back.`
        : 'Ask the back office one precise question (write it in freeText, one sentence, no guest data); the guest is told until when they hear back.'
    case 'propose_compensation':
      return `Propose the compensation of rule ${action.ruleId}; the policy computes the amount and decides whether a person has to approve it.`
    case 'offer_human':
      return 'Offer the guest to talk to a person from the team.'
    case 'handover':
      return `Hand the case to a person now (reason: ${action.reason}); the guest is told who takes over and until when.`
    case 'wait':
      return `Do nothing now and wait for the ${action.on}.`
    default:
      return assertNever(action, 'unknown action')
  }
}
