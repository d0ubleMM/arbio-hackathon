import type { AgentAction, AgentActionType, AllowedAction, CaseState } from '@core/contracts'
import type { CaseView } from './case-view'

/**
 * OBVIOUS MOVES: where the playbook already says what comes next, the engine takes that move itself and the
 * model is not asked. The model only chooses among real alternatives. A real move is every menu entry except
 * the generic way out ("ask the back office", see menu.ts tail).
 *
 * The rules, in order:
 *  1. only_move: one real move is on the menu. It is the playbook's next step (the first report gets the
 *     question what is wrong, a complete plan basis gets the plan, a reset step gets the instruction). The
 *     offer of a person is the exception: it is a choice, not a step, and stays with the model.
 *  2. missing_fact: the real moves only gather what the plan needs (questions, a picture, the plan itself,
 *     a back-office lookup of a unit detail) and a required fact the guest can answer has not been asked
 *     yet. Asking it comes first: a plan without it would rest on a gap. The menu lists questions in
 *     playbook order; the first one is taken while it has not been put to the guest.
 *  3. plan_ready: the plan is on the menu and nothing is left to gather from the guest, and no other way
 *     to solve it competes (no self-help instruction, no system action, no compensation, no live session).
 *     A back-office lookup for a self-help detail and the offer of a person do not hold the plan back: the
 *     plan is what the guest waits for, and the next turn still has both.
 *  4. way_in_first: the guest stands at a door that does not open (S02, 23:46, or "we locked ourselves
 *     out"): the first self-help step (the backup key, the personal code) is sent before anything else; where
 *     the playbook has no step for the guest, the plan (the team on call) comes before any question.
 * Everything else (self-help against a plan, compensation, a question asked once already, an offer of a
 * person against a question) goes to the model.
 */

export type ObviousRule = 'only_move' | 'missing_fact' | 'plan_ready' | 'way_in_first'

export interface ObviousMove {
  entry: AllowedAction
  rule: ObviousRule
}

/** The generic way out is never a reason to ask the model: a model that is unsure picks it. */
export function isGenericExit(action: AgentAction): boolean {
  return action.type === 'ask_backoffice' && action.kind === 'other' && action.knowledgeKey === undefined
}

/** Moves that gather facts for the plan, the plan itself, or waiting for something already running. */
const GATHERING = new Set<AgentActionType>(['ask_guest', 'request_media', 'propose_plan', 'wait'])

/** A back-office lookup of a unit detail (where the heater is): silent for the guest, never against the plan. */
function isLookup(action: AgentAction): boolean {
  return action.type === 'ask_backoffice' && action.kind === 'knowledge' && action.knowledgeKey !== undefined
}

const gathers = (action: AgentAction): boolean => GATHERING.has(action.type) || isLookup(action)
const besidePlan = (action: AgentAction): boolean => gathers(action) || action.type === 'offer_human'

function timesAsked(c: CaseState, factKey: string): number {
  return c.transcript.filter(item => item.from === 'agent' && item.historical !== true && item.relatesTo?.factKey === factKey).length
}

export const OBVIOUS_RATIONALE: Record<ObviousRule, string> = {
  only_move: 'the playbook leaves one move: taken without asking the model',
  missing_fact: 'a required fact the guest can answer is missing and was not asked yet: asked first',
  plan_ready: 'the plan basis is complete and no plan covers it yet: proposed',
  way_in_first: 'the guest stands at a door that does not open: the way in comes first, the plan next turn',
}

/**
 * The guest stands at a shut door right now: the lock devices saw it (proactive layer), or the guest says the
 * door fell shut behind them (access.status locked_out, the apartment door by definition).
 */
function atShutDoor(view: CaseView): boolean {
  const facts = view.case.facts
  if (facts['access.inside']?.value === true) return false
  const atDoor = Object.hasOwn(facts, 'access.guest_at_door') ? facts['access.guest_at_door'] : undefined
  const status = Object.hasOwn(facts, 'access.status') ? facts['access.status'] : undefined
  return atDoor?.value === true || status?.value === 'locked_out'
}

export function obviousMove(view: CaseView, menu: AllowedAction[]): ObviousMove | undefined {
  const real = menu.filter(item => !isGenericExit(item.action))
  const only = real.length === 1 ? real[0] : undefined
  // Offering a person is never the playbook's next step on its own: next to the generic way out it stays
  // the model's choice (menu.ts keeps waiting beside it where there is something to wait for).
  if (only !== undefined && only.action.type !== 'offer_human') return { entry: only, rule: 'only_move' }
  if (real.length === 0) return undefined
  if (atShutDoor(view)) {
    const step = real.find(item => item.action.type === 'instruct_guest')
    if (step !== undefined) return { entry: step, rule: 'way_in_first' }
    // No step the guest can take alone: the plan (the team on call) is the way in, before any question.
    const plan = real.find(item => item.action.type === 'propose_plan')
    if (plan !== undefined && !real.some(item => item.action.type === 'run_system_action')) return { entry: plan, rule: 'way_in_first' }
  }
  if (real.every(item => gathers(item.action))) {
    // Playbook order: the first open question. Once it was put to the guest, asking again, asking the next
    // one or asking for a picture is a real choice.
    const first = real.find(item => item.action.type === 'ask_guest')
    if (first?.action.type === 'ask_guest' && timesAsked(view.case, first.action.factKey) === 0) return { entry: first, rule: 'missing_fact' }
  }
  const plan = real.find(item => item.action.type === 'propose_plan')
  const fromGuest = real.some(item => item.action.type === 'ask_guest' || item.action.type === 'request_media')
  if (plan !== undefined && !fromGuest && real.every(item => besidePlan(item.action))) return { entry: plan, rule: 'plan_ready' }
  return undefined
}
