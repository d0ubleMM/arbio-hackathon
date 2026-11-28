import { isoTime } from '@core/contracts'
import type {
  AgentAction,
  AgentActionType,
  AllowedAction,
  CaseId,
  CoreDeps,
  DecisionModel,
  DecisionRecorded,
  ModelDecision,
  ModelRef,
  NewEvent,
  PolicyVerdict,
  Redactor,
  WorldState,
} from '@core/contracts'
import { emit, findCase } from './case-view'
import { buildContext } from './context'
import { execute } from './execute'
import { allowedActions } from './menu'

type Fallback = NonNullable<DecisionRecorded['fallback']>

/** Moves with consequences for the guest, money or the record: only taken on a confident choice. */
const CONSEQUENTIAL = new Set<AgentActionType>(['instruct_guest', 'run_system_action', 'propose_plan', 'propose_compensation', 'resolve'])
/** Moves that are always safe to fall back to: they ask, check, wait or offer a person. */
const SAFE = new Set<AgentActionType>(['ask_guest', 'request_media', 'check_resolution', 'wait', 'offer_human', 'ask_backoffice'])

const ENGINE_REF: ModelRef = { provider: 'engine', model: 'single_choice' }
const MAX_RATIONALE = 500

interface Choice {
  index: number
  confidence: number
  rationale: string
  freeText?: string
}

/** A model's answer is untrusted: only an integer index into the menu and a confidence in 0..1 pass. */
export function validateDecision(raw: unknown, menuLength: number): Choice | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const decision = raw as Partial<Record<keyof ModelDecision, unknown>>
  const { choice, confidence, rationale, freeText } = decision
  if (typeof choice !== 'number' || !Number.isInteger(choice) || choice < 0 || choice >= menuLength) return undefined
  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) return undefined
  return {
    index: choice,
    confidence,
    rationale: typeof rationale === 'string' ? rationale.slice(0, MAX_RATIONALE) : '',
    ...(typeof freeText === 'string' ? { freeText } : {}),
  }
}

function safeFallback(menu: AllowedAction[]): AllowedAction {
  return menu.find(item => SAFE.has(item.action.type)) ?? { action: { type: 'handover', reason: 'model_failure' }, description: '', acceptsFreeText: false }
}

function handoverEntry(menu: AllowedAction[]): AllowedAction {
  return menu.find(item => item.action.type === 'handover') ?? { action: { type: 'handover', reason: 'low_confidence' }, description: '', acceptsFreeText: false }
}

interface Pick {
  entry: AllowedAction
  confidence: number
  rationale: string
  model: ModelRef
  freeText?: string
  fallback?: Fallback
}

async function askModel(world: WorldState, caseId: CaseId, deps: CoreDeps, model: DecisionModel, redactor: Redactor, menu: AllowedAction[]): Promise<Pick> {
  let raw: unknown
  try {
    raw = await model.decide(buildContext(world, caseId, deps, redactor, menu))
  } catch {
    // The error itself is not recorded: it could quote the prompt.
    return { entry: safeFallback(menu), confidence: 0, rationale: 'the decision model failed', model: model.ref, fallback: 'model_error' }
  }
  const choice = validateDecision(raw, menu.length)
  const entry = choice === undefined ? undefined : menu[choice.index]
  if (choice === undefined || entry === undefined) {
    return { entry: safeFallback(menu), confidence: 0, rationale: 'the decision model returned an invalid choice', model: model.ref, fallback: 'invalid_choice' }
  }
  return {
    entry,
    confidence: choice.confidence,
    rationale: choice.rationale,
    model: model.ref,
    ...(choice.freeText !== undefined && entry.acceptsFreeText ? { freeText: choice.freeText } : {}),
  }
}

/** Below handoverBelow a person takes over; below actAbove nothing consequential happens on the model's word. */
function applyConfidence(pick: Pick, menu: AllowedAction[], deps: CoreDeps): Pick {
  if (pick.fallback !== undefined) return pick
  const { actAbove, handoverBelow } = deps.policyRules.confidence
  const noted = (replacement: AllowedAction): Pick => ({
    entry: replacement,
    confidence: pick.confidence,
    rationale: `low confidence (${pick.confidence}) for ${pick.entry.action.type}: ${pick.rationale}`,
    model: pick.model,
    fallback: 'low_confidence',
  })
  if (pick.confidence < handoverBelow) return noted(handoverEntry(menu))
  if (pick.confidence < actAbove && CONSEQUENTIAL.has(pick.entry.action.type)) {
    return noted(menu.find(item => !CONSEQUENTIAL.has(item.action.type)) ?? handoverEntry(menu))
  }
  return pick
}

function policyVerdict(world: WorldState, caseId: CaseId, deps: CoreDeps, action: AgentAction): PolicyVerdict {
  const c = findCase(world, caseId)
  const reservation = c === undefined ? undefined : deps.directory.getReservation(c.reservationId)
  if (c === undefined || reservation === undefined) {
    return { outcome: 'deny', ruleIds: ['decision.no_reservation'], reasons: ['the case has no reservation the policy could judge by'] }
  }
  return deps.policy.evaluate({
    subject: { kind: 'agent_action', action },
    case: c,
    reservation,
    world,
    rules: deps.policyRules,
    now: isoTime(deps.clock.now()),
  })
}

const allowed = (verdict: PolicyVerdict): boolean => verdict.outcome !== 'deny'

/**
 * One turn of the agent. A hostile or broken model can only ever pick an entry of the menu or end up in a
 * fallback; whatever it picks still passes the policy. Always records the decision, then executes it.
 */
export async function step(world: WorldState, caseId: CaseId, deps: CoreDeps, model: DecisionModel, redactor: Redactor): Promise<NewEvent[]> {
  const menu = allowedActions(world, caseId, deps)
  if (menu.length === 0) return []
  const only = menu.length === 1 ? menu[0] : undefined
  const picked: Pick =
    only !== undefined
      ? { entry: only, confidence: 1, rationale: 'the only move available', model: ENGINE_REF }
      : applyConfidence(await askModel(world, caseId, deps, model, redactor, menu), menu, deps)

  let final = picked
  const verdict = policyVerdict(world, caseId, deps, picked.entry.action)
  if (!allowed(verdict)) {
    const blocked: AgentAction = { type: 'handover', reason: 'policy_block' }
    final = {
      entry: { action: blocked, description: '', acceptsFreeText: false },
      confidence: picked.confidence,
      rationale: `policy blocked ${picked.entry.action.type}: ${picked.rationale}`,
      model: picked.model,
      fallback: 'policy',
    }
  }
  const recorded: DecisionRecorded = {
    type: 'decision.recorded',
    caseId,
    decisionId: deps.ids.next('decision'),
    allowed: menu.map(item => item.action),
    chosen: final.entry.action,
    confidence: final.confidence,
    rationale: final.rationale,
    model: final.model,
    policy: verdict,
    executed: final.fallback === undefined,
    ...(final.fallback === undefined ? {} : { fallback: final.fallback }),
  }
  return [emit(recorded), ...execute(world, caseId, final.entry.action, deps, final.freeText)]
}
