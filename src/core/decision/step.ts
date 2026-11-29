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
import { emit, findCase, viewOf } from './case-view'
import { buildContext } from './context'
import { execute } from './execute'
import { allowedActions } from './menu'
import { OBVIOUS_RATIONALE, obviousMove } from './obvious'
import { heldByPerson } from './promised'
import { withReply } from './reply'

type Fallback = NonNullable<DecisionRecorded['fallback']>

/** Moves with consequences for the guest, money or the record: only taken on a confident choice. */
const CONSEQUENTIAL = new Set<AgentActionType>(['instruct_guest', 'run_system_action', 'propose_plan', 'propose_compensation', 'resolve'])
/** Moves that are always safe to fall back to: they ask, check, wait or offer a person. */
const SAFE = new Set<AgentActionType>(['ask_guest', 'request_media', 'check_resolution', 'wait', 'offer_human', 'ask_backoffice'])

const ENGINE_REF: ModelRef = { provider: 'engine', model: 'single_choice' }
const MAX_RATIONALE = 500

/** Why the agent acted in a case a person has (promised.ts); the team reads this in the case. */
const PROMISED_RATIONALE = {
  act: 'promised to the guest before a person took the case and guarded by a one-time code: carried out by the system; the case stays with the person who has it',
  remind: 'the one-time code of an action promised to the guest is still open: the guest is reminded of it; the case stays with the person who has it',
}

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

/** The engine's own fallback: never on the menu, so a model cannot drift into it (see menu.ts tail). */
const LOW_CONFIDENCE_HANDOVER: AllowedAction = { action: { type: 'handover', reason: 'low_confidence' }, description: '', acceptsFreeText: false }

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

/**
 * THE CONFIDENCE RULE. ModelDecision.confidence is read as the chosen entry's probability against its
 * strongest alternative, p1 / (p1 + p2), on a scale where 0.5 is a tie with the runner-up and 1 means no
 * alternative had any weight. The Gemini Decisions API returns a distribution over the menu and the adapter
 * computes exactly this from it (src/adapters/gemini/decision.ts); the share of one option in a distribution
 * over three to six options says nothing on its own (a clear first choice at 0.50 against 0.20 is confident).
 * A model that only states one probability p for its choice (the schema path, the local model) is read the
 * same way, since the runner-up then holds at most 1 - p and p / (p + p2) >= p: its number is a cautious
 * lower bound of the same quantity.
 *
 * With the policy's thresholds: at or above actAbove (0.6, the choice is at least 1.5 times as likely as
 * the runner-up) a consequential move is carried out; below it the first non-consequential entry is taken
 * instead (it asks, checks or waits, and the guest still gets an answer, see reply.ts). Below handoverBelow
 * (0.35, only reachable for a model that states its own probability) the engine hands the case to a person.
 */
function applyConfidence(pick: Pick, menu: AllowedAction[], deps: CoreDeps): Pick {
  if (pick.fallback !== undefined) return pick
  const { actAbove, handoverBelow } = deps.policyRules.confidence
  const noted = (replacement: AllowedAction): Pick => ({
    entry: replacement,
    confidence: pick.confidence,
    rationale: `low confidence (${pick.confidence.toFixed(2)}) for ${pick.entry.action.type}: ${pick.rationale}`,
    model: pick.model,
    fallback: 'low_confidence',
  })
  if (pick.confidence < handoverBelow) return noted(LOW_CONFIDENCE_HANDOVER)
  if (pick.confidence < actAbove && CONSEQUENTIAL.has(pick.entry.action.type)) {
    return noted(menu.find(item => !CONSEQUENTIAL.has(item.action.type)) ?? LOW_CONFIDENCE_HANDOVER)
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
 * The move for this turn: the only entry, an obvious move the playbook dictates (obvious.ts), or the model's
 * choice among the real alternatives, checked against the confidence rule.
 */
async function choose(world: WorldState, caseId: CaseId, deps: CoreDeps, model: DecisionModel, redactor: Redactor, menu: AllowedAction[]): Promise<Pick> {
  const only = menu.length === 1 ? menu[0] : undefined
  const view = viewOf(world, caseId, deps)
  if (only !== undefined) {
    // A case a person has only ever gets the menu of promised.ts: the team reads in the case why the agent acted.
    const promised = view !== undefined && heldByPerson(view.case)
    const rationale = !promised ? 'the only move available' : only.action.type === 'wait' ? PROMISED_RATIONALE.remind : PROMISED_RATIONALE.act
    return { entry: only, confidence: 1, rationale, model: ENGINE_REF }
  }
  const obvious = view === undefined ? undefined : obviousMove(view, menu)
  if (obvious !== undefined) return { entry: obvious.entry, confidence: 1, rationale: OBVIOUS_RATIONALE[obvious.rule], model: ENGINE_REF }
  return applyConfidence(await askModel(world, caseId, deps, model, redactor, menu), menu, deps)
}

/**
 * One turn of the agent. A hostile or broken model can only ever pick an entry of the menu or end up in a
 * fallback; whatever it picks still passes the policy. Always records the decision, then executes it. A
 * guest who wrote last always gets an answer in the same turn (reply.ts).
 */
export async function step(world: WorldState, caseId: CaseId, deps: CoreDeps, model: DecisionModel, redactor: Redactor): Promise<NewEvent[]> {
  const menu = allowedActions(world, caseId, deps)
  if (menu.length === 0) return []
  const picked = await choose(world, caseId, deps, model, redactor, menu)

  let final = picked
  const verdict = policyVerdict(world, caseId, deps, picked.entry.action)
  // A case a person has is never handed over a second time: a promised move the policy stops simply does not happen.
  const held = findCase(world, caseId)
  if (!allowed(verdict) && held !== undefined && heldByPerson(held)) return []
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
  const events = execute(world, caseId, final.entry.action, deps, final.freeText)
  const view = viewOf(world, caseId, deps)
  return [emit(recorded), ...(view === undefined ? events : withReply(view, events))]
}
