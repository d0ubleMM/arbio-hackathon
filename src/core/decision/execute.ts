import type { AgentAction, CaseId, CoreDeps, NewEvent, WorldState } from '@core/contracts'
import { viewOf } from './case-view'
import type { CaseView } from './case-view'
import { askGuest, checkResolution, instructGuest, offerHuman, offerLiveSession, requestMedia, resolve } from './execute-guest'
import { askBackoffice, handover, proposeCompensation, runSystemAction } from './execute-office'
import { proposePlan } from './plan'

/**
 * The events one action produces. Deterministic: the same world, action and ids give the same events.
 * Guest texts come from the playbook and from messages.ts in the case's language; a move that points at
 * something the playbook does not have produces nothing.
 */
export function execute(world: WorldState, caseId: CaseId, action: AgentAction, deps: CoreDeps, freeText?: string): NewEvent[] {
  const view = viewOf(world, caseId, deps)
  if (view === undefined) return []
  return executeOn(view, action, freeText)
}

function executeOn(view: CaseView, action: AgentAction, freeText: string | undefined): NewEvent[] {
  switch (action.type) {
    case 'ask_guest':
      return askGuest(view, action.factKey)
    case 'request_media':
      return requestMedia(view, action.purpose)
    case 'offer_live_session':
      return offerLiveSession(view)
    case 'instruct_guest': {
      const result = instructGuest(view, action.stepId)
      // An attribute the instruction needs is unknown after all: ask once instead of sending a gap.
      return result.missingAttribute === undefined ? result.events : askBackoffice(view, 'knowledge', result.missingAttribute, undefined)
    }
    case 'run_system_action':
      return runSystemAction(view, action.ruleId)
    case 'propose_plan':
      return proposePlan(view)
    case 'check_resolution':
      return checkResolution(view)
    case 'resolve':
      return resolve(view)
    case 'ask_backoffice':
      return askBackoffice(view, action.kind, action.knowledgeKey, freeText)
    case 'propose_compensation':
      return proposeCompensation(view, action.ruleId)
    case 'offer_human':
      return offerHuman(view)
    case 'handover':
      return handover(view, action.reason)
    case 'wait':
      return []
    default:
      // Unreachable for typed callers; an action of unknown type from outside produces nothing.
      return []
  }
}
