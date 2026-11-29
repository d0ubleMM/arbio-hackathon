import { cleaningVisitStep, liveCleaningJob, ownCleaningWork } from '../live-cleanliness'
import { isConversationTurn, isGuestTurn } from '../guest-turns'
import { fieldWorkComplete, guestInputCount, sameCompletedWork, selfHelpMayResolve } from '../ticket-desk'
import { currentCompensationEntry, guestRequestedCompensation, outstandingCompensation } from '../compensation-request'
import { hasPendingGuestDecision } from '../visibility/guest-asks'
import { failedWifiCheck, wifiInfoOnly, reportsWifiFault, WIFI_CHECK, WIFI_FIRST_STEP } from '../wifi'
import { RESERVED_FACTS, isoTime } from '@core/contracts'
import type {
  AgentAction,
  AllowedAction,
  CaseId,
  CaseState,
  CoreDeps,
  FactSet,
  HandoverReason,
  Playbook,
  SignalKind,
  WorldState,
} from '@core/contracts'
import type { CaseView } from './case-view'
import { guestMessageCount, guestUnaware, isAgentsTurn, ticketsOf, unitScope, viewOf } from './case-view'
import { attributeAbsent, effectiveFacts, knownValue } from './facts'
import { planBasis, planIsCurrent } from './plan-basis'
import { selfHelpAttempts, stepAttributes } from './selfhelp'
import { asksForOwnStep } from './wifi-reply'
import { heatingNotice } from './reactions/heating-notice'
import { describe } from './describe'
import { firstVisualOffer, guestDeclinedCamera } from './visual-intake'

/**
 * THE MENU: every move the agent may make next, deterministic and ordered by preference. Each entry points
 * at something that exists in the playbook, so whatever a model picks, it cannot invent work or money.
 */
export function allowedActions(world: WorldState, caseId: CaseId, deps: CoreDeps): AllowedAction[] {
  const view = viewOf(world, caseId, deps)
  if (view === undefined || !isAgentsTurn(view.case)) return []
  const forced = handoverOnly(view)
  if (forced !== undefined) return [entry(view, { type: 'handover', reason: forced })]
  // A completed visit gets its own confirmation once the guest has answered outstanding offers and consents.
  if (fieldWorkComplete(world, view.case) && !guestUnaware(view.case)) {
    // A crew report alone does not start a second conversation while the guest is deciding.
    // A later guest message can still need an answer, for example a refund while a plan is pending.
    if (pendingGuestDecision(view)) {
      if (view.playbook && outstandingCompensation(view.case)) {
        const claims = compensationMoves(view, view.playbook, effectiveFacts(view))
        if (claims.length) return claims.map(action => entry(view, action))
      }
      const whenAsked = view.case.guestInputsAtDecision
      if (whenAsked === undefined || guestInputCount(view.case) <= whenAsked) return []
    }
    const [move] = resolutionMoves(view)
    if (move) return [entry(view, move)]
  }
  const playbook = view.playbook
  if (playbook === null) return noPlaybookMenu(view)
  const facts = effectiveFacts(view)
  const cleaningVisits = ticketsOf(view).filter(t => ownCleaningWork(view.case, t) && liveCleaningJob(t) && t.status === 'open')
  if (cleaningVisits.length && view.case.transcript.at(-1)?.relatesTo?.mediaPurpose === 'cleanliness') {
    // A camera finding creates work, never a guest's permission. Keep existing guest decisions first.
    if (view.case.plan?.status === 'proposed' || view.case.verifications.some(v => v.status === 'requested') ||
        view.case.compensation.some(v => v.status === 'proposed' && currentCompensationEntry(view.case, v))) return []
    if (cleaningVisits.some(t => !view.case.plan?.steps.some(s => s.workRuleId === cleaningVisitStep(t)))) {
      return [entry(view, { type: 'propose_plan' })]
    }
  }
  if (view.case.facts['building.heating_notice']?.provenance === 'system' && heatingNotice(view.case, deps)) {
    const ongoing = [...resolutionMoves(view), ...compensationMoves(view, playbook, facts), { type: 'wait', on: 'staff' } as const]
    return ongoing.map(action => entry(view, action))
  }
  if (firstVisualOffer(view)) return [entry(view, { type: 'offer_live_session' })]
  // The guest stands at the backup key box and its code was not delivered yet: the one-time code check and
  // the code come first. Nothing else is offered meanwhile ("open the key box" needs the code, see the
  // playbook: its step waits for access.backup_code_sent).
  if (playbook.id === 'access' && facts['access.at_backup_key']?.value === true && facts['access.inside']?.value !== true &&
      facts['access.backup_code_sent']?.value !== true && deps.directory.getUnit(view.case.unitId)?.secrets.includes('lockbox_code')) {
    // The code check is running: a guest who writes meanwhile is reminded of it (reply.ts), nothing is started twice.
    if (verificationPending(view)) return view.case.transcript.findLast(isConversationTurn)?.from === 'guest' ? [entry(view, { type: 'wait', on: 'guest' })] : []
    // The box code is on its way (requested, not completed yet): nothing is decided in between. The next turn
    // comes with the completed action, which then offers "open the key box" or the on-call path.
    if (view.case.systemActions.some(action => action.ruleId === 'send_backup_key_code' && action.status === 'requested')) return []
    const move = systemActionMoves(view,playbook,facts).find(action => action.type === 'run_system_action' && action.ruleId === 'send_backup_key_code')
    if (move) return [entry(view,move)]
  }
  if (playbook.id === 'wifi') {
    const c = view.case
    const latest = c.transcript.findLast(isConversationTurn)
    const step = c.selfHelp.at(-1)
    const report = c.transcript.slice(c.wifiEpisodeMessageIndex ?? 0).findLast(isGuestTurn)?.text ?? ''
    if (c.resolution.reportedWorked === true && selfHelpMayResolve(world, c)) return [entry(view, {type:'resolve'})]
    const remote = ticketsOf(view).filter(t => t.derivedFrom.workRuleId === WIFI_CHECK)
    const checking = remote.some(t => t.status !== 'closed')
    if (!checking && step?.stepId === WIFI_FIRST_STEP && step.worked === undefined &&
        latest?.from === 'agent' && latest.kind === 'info' && latest.relatesTo?.factKey === 'wifi.router_light') return []
    // The remote check runs, or is about to start because a step did not help: the guest gets its status, never
    // a technician plan in parallel. What the guest can still do themselves (restart the router, join the right
    // network) stays reachable: it is offered when they ask for it.
    const awaitingCheck = checking || (remote.length === 0 && failedWifiCheck(c))
    if (awaitingCheck && !guestRequestedCompensation(c)) {
      if (latest?.from !== 'guest') return []
      const own = asksForOwnStep(latest.text) ? selfHelpMoves(view, playbook, facts).filter(move => move.type === 'instruct_guest') : []
      return (own.length > 0 ? own : [{ type: 'wait', on: 'staff' } as const]).map(action => entry(view, action))
    }
    if (!wifiInfoOnly(report) && !c.selfHelp.length && !failedWifiCheck(c) && c.facts['wifi.restored']?.value !== true &&
        (c.facts['wifi.status']?.value || reportsWifiFault(report))) {
      const first = selfHelpMoves(view, playbook, facts).find(m => m.type === 'instruct_guest' && m.stepId === WIFI_FIRST_STEP)
      if (first) return [entry(view, first)]
    }
  }
  const moves = [
    ...askForFacts(view, playbook, facts, 'self_help', []),
    ...mediaMoves(view, playbook, facts),
    ...selfHelpMoves(view, playbook, facts),
    ...systemActionMoves(view, playbook, facts),
  ]
  moves.push(...askForFacts(view, playbook, facts, 'plan', moves))
  moves.push(...planMoves(view, playbook, facts))
  moves.push(...resolutionMoves(view))
  moves.push(...compensationMoves(view, playbook, facts))
  // The offer of a person is a choice next to the others, never the whole answer: a guest who only reports
  // a delayed flight while we wait for the back office must not get "Would you like to talk to a person?"
  // as the reply because nothing else was on the menu. So waiting stays on it next to the offer.
  // Waiting goes first: the entry listed first draws a model that is unsure, and what is under way is the
  // honest answer to a guest who only gives an update.
  if (moves.length === 0) moves.push(...waitMoves(view))
  moves.push(...humanOfferMoves(view))
  const menu = quietIfUnaware(view, playbook, facts, moves)
  return [...menu, ...tail()].map(action => entry(view, action))
}

/** A one-time code for a secret was sent and the guest has not typed it in yet. */
export function verificationPending(view: CaseView): boolean {
  const latest = view.case.verifications.filter(item => item.purpose === 'reveal_access_secret').at(-1)
  if (latest?.status !== 'requested') return false
  // A code older than its validity can no longer be typed in: the next turn sends a new one.
  const age = view.deps.clock.now().getTime() - Date.parse(latest.at)
  return age <= view.deps.policyRules.verification.validForMinutes * 60_000
}

function entry(view: CaseView, action: AgentAction): AllowedAction {
  return {
    action,
    description: describe(view, action),
    acceptsFreeText: action.type === 'ask_backoffice' && action.knowledgeKey === undefined,
  }
}

/**
 * The way out that is always on the menu: ask the back office. A handover for low confidence is not: it is
 * the engine's fallback (step.ts) when the model's choice is too uncertain, never an entry the model can
 * pick. A menu with "hand it to a person" on it pulls an uncertain model towards that entry every time.
 */
export function tail(): AgentAction[] {
  return [{ type: 'ask_backoffice', kind: 'other' }]
}

// ---------------------------------------------------------------------------------------------------
// 1. A person takes over
// ---------------------------------------------------------------------------------------------------

const LEVEL_TWO_REASON: Record<SignalKind, HandoverReason> = {
  repeat_contact: 'repeat_contact',
  reopened_after_done: 'repeat_contact',
  negative_tone: 'guest_distress',
  window_missed: 'playbook_rule',
  long_wait: 'playbook_rule',
}

/** The reason a person has to take over now, if there is one. */
export function handoverOnly(view: CaseView): HandoverReason | undefined {
  const c = view.case
  const playbook = view.playbook
  const emergency = playbook?.safety.emergency === true
  if (playbook?.safety.alwaysHuman === true) return emergency ? 'safety' : 'always_human'
  const category = c.category ?? playbook?.category ?? null
  if (category !== null && view.deps.policyRules.alwaysHumanCategories.some(listed => listed === category)) {
    return emergency ? 'safety' : 'always_human'
  }
  const reason = triggeredHandover(view)
  // Once handed over and given back by staff, the same trigger does not hand the case over again.
  return reason !== undefined && c.handover?.reason !== reason ? reason : undefined
}

function triggeredHandover(view: CaseView): HandoverReason | undefined {
  const c = view.case
  if (view.playbook !== null && view.deps.playbook.shouldHandOver(view.playbook, effectiveFacts(view))) return 'playbook_rule'
  if (c.wantsHuman || c.humanOffer?.accepted === true) return 'guest_requested'
  const levelTwo = c.signals.find(signal => signal.level === 2)
  if (levelTwo !== undefined) return LEVEL_TWO_REASON[levelTwo.kind]
  if (latestAnalysis(c)?.verdict === 'suspicious') return 'media_suspicious'
  return undefined
}

function latestAnalysis(c: CaseState): NonNullable<CaseState['media'][number]['analysis']> | undefined {
  const analysed = c.media.filter(item => item.analysis !== undefined)
  return analysed[analysed.length - 1]?.analysis
}

// ---------------------------------------------------------------------------------------------------
// 2. No playbook
// ---------------------------------------------------------------------------------------------------

function noPlaybookMenu(view: CaseView): AllowedAction[] {
  // A proactive issue no playbook covers: a person looks at it; the guest is not asked about something they do not know.
  if (guestUnaware(view.case)) return [entry(view, { type: 'handover', reason: 'no_playbook' })]
  if (guestMessageCount(view.case) < 2) {
    return [{ type: 'ask_guest', factKey: RESERVED_FACTS.problem } as const, ...tail()].map(action => entry(view, action))
  }
  return [entry(view, { type: 'handover', reason: 'no_playbook' })]
}

// ---------------------------------------------------------------------------------------------------
// 3 and 7. Facts from the guest
// ---------------------------------------------------------------------------------------------------

/** A question is put at most twice: a guest who could not answer it twice is not asked a third time. */
const MAX_ASKS_PER_FACT = 2

function timesAsked(c: CaseState, factKey: string): number {
  return c.transcript.filter(item => item.from === 'agent' && item.historical !== true && item.relatesTo?.factKey === factKey).length
}

/**
 * A guest who has not arrived yet cannot tell us what the heating or the door is doing: a proactive case about
 * the flat (S02: Daniel arrives tonight into the front building's heating outage) asks them nothing about it.
 */
function notArrivedYet(view: CaseView): boolean {
  const reservation = view.reservation
  // "upcoming" until the stay is marked arrived: a late arrival is not in the flat at the booked check-in time.
  return view.case.source === 'proactive' && reservation?.status === 'upcoming'
}

function askForFacts(view: CaseView, playbook: Playbook, facts: FactSet, stage: 'self_help' | 'plan', already: AgentAction[]): AgentAction[] {
  if (notArrivedYet(view)) return []
  const listed = new Set(already.flatMap(action => (action.type === 'ask_guest' ? [action.factKey] : [])))
  return view.deps.playbook
    .missingFacts(playbook, facts, stage)
    .filter(spec => spec.askGuest !== undefined && !listed.has(spec.key) && timesAsked(view.case, spec.key) < MAX_ASKS_PER_FACT)
    .map(spec => ({ type: 'ask_guest', factKey: spec.key }))
}

// ---------------------------------------------------------------------------------------------------
// 4. Pictures and live sessions
// ---------------------------------------------------------------------------------------------------

function mediaRequests(c: CaseState): number {
  return c.transcript.filter(item => item.from === 'agent' && item.historical !== true && item.relatesTo?.mediaPurpose !== undefined).length
}

function mediaMoves(view: CaseView, playbook: Playbook, facts: FactSet): AgentAction[] {
  const media = playbook.media
  if (media === undefined || notArrivedYet(view)) return []
  const c = view.case
  const moves: AgentAction[] = []
  const hasGuestMedia = c.media.some(item => item.origin === 'guest' || item.origin === 'live_session')
  const asked = mediaRequests(c)
  // Unclear means: the guest's description is not enough to coach them yet, or a fact only a picture shows is missing.
  const api = view.deps.playbook
  const factsMissing =
    api.missingFacts(playbook, facts, 'self_help').length > 0 || api.missingFacts(playbook, facts, 'plan').some(spec => spec.source === 'media')
  if (media.request === 'always' && !hasGuestMedia && asked < 2) moves.push({ type: 'request_media', purpose: media.purpose })
  // A guest who already sent a picture is not asked for one; an unclear picture leads to the live session instead.
  if (media.request === 'when_unclear' && factsMissing && asked === 0 && !hasGuestMedia) moves.push({ type: 'request_media', purpose: media.purpose })
  if (latestAnalysis(c)?.verdict === 'unclear' && media.offerLiveSessionWhenUnclear && c.liveSession === undefined && !guestDeclinedCamera(c)) {
    moves.push({ type: 'offer_live_session' })
  }
  return moves
}

// ---------------------------------------------------------------------------------------------------
// 5. Self-help
// ---------------------------------------------------------------------------------------------------

function knowledgeQuestionPending(view: CaseView, attributeKey: string): boolean {
  const knowledge = view.deps.knowledge
  const bundleKey = knowledge.bundleKey({ kind: 'knowledge', knowledgeKey: attributeKey, topic: attributeKey, scope: unitScope(view.case) })
  if (knowledge.findOpenQuestion(view.world, bundleKey) !== undefined) return true
  // An answer that left the attribute unknown is not asked again for the same case.
  return Object.values(view.world.questions).some(
    question => question.knowledgeKey === attributeKey && question.caseIds.includes(view.case.id) && question.status !== 'open',
  )
}

function selfHelpMoves(view: CaseView, playbook: Playbook, facts: FactSet): AgentAction[] {
  if (playbook.id === 'wifi' && wifiInfoOnly(view.case.transcript.findLast(isGuestTurn)?.text ?? '')) return []
  if (selfHelpAttempts(view) >= view.deps.policyRules.selfHelp.maxAttemptsPerCase) return []
  const moves: AgentAction[] = []
  const asked = new Set<string>()
  for (const step of view.deps.playbook.applicableSelfHelp(playbook, facts, view.case.selfHelp)) {
    if (step.id === WIFI_FIRST_STEP && !reportsWifiFault(view.case.transcript.findLast(isGuestTurn)?.text ?? '') && !view.case.facts['wifi.status']?.value) continue
    const { missing } = stepAttributes(view, step)
    // The step needs equipment the flat does not have: it cannot apply, and nobody is asked where it is.
    if (missing.some(key => attributeAbsent(view, key))) continue
    const first = missing[0]
    if (first === undefined) {
      moves.push({ type: 'instruct_guest', stepId: step.id })
    } else if (!asked.has(first) && !knowledgeQuestionPending(view, first)) {
      asked.add(first)
      moves.push({ type: 'ask_backoffice', kind: 'knowledge', knowledgeKey: first })
    }
  }
  return moves
}

// ---------------------------------------------------------------------------------------------------
// 6. System actions
// ---------------------------------------------------------------------------------------------------

/** A person said no to this action in this case: it is not offered again. */
function approvalRejected(view: CaseView, ruleId: string): boolean {
  return Object.values(view.world.questions).some(
    question =>
      question.caseIds.includes(view.case.id) &&
      question.subject.kind === 'system_action' &&
      question.subject.ruleId === ruleId &&
      question.answer?.decision === 'reject',
  )
}

function systemActionMoves(view: CaseView, playbook: Playbook, facts: FactSet): AgentAction[] {
  const requested = new Set(view.case.systemActions.map(item => item.ruleId))
  return view.deps.playbook
    .applicableSystemActions(playbook, facts, { confirmedOnly: true })
    .filter(rule => !requested.has(rule.id) && !approvalRejected(view, rule.id))
    .map(rule => ({ type: 'run_system_action', ruleId: rule.id }))
}

// ---------------------------------------------------------------------------------------------------
// 8. The plan
// ---------------------------------------------------------------------------------------------------

function planMoves(view: CaseView, playbook: Playbook, facts: FactSet): AgentAction[] {
  const basis = planBasis(view, playbook, facts)
  if (basis.work.length === 0 || planIsCurrent(view, basis, facts)) return []
  return [{ type: 'propose_plan' }]
}

// ---------------------------------------------------------------------------------------------------
// 9. Is it solved?
// ---------------------------------------------------------------------------------------------------

function pendingGuestDecision(view: CaseView): boolean {
  return hasPendingGuestDecision(view.case, {
    world: view.world, language: view.case.language, playbook: view.playbook ?? undefined, rules: view.deps.policyRules,
  })
}

function resolutionMoves(view: CaseView): AgentAction[] {
  const c = view.case
  const done = ticketsOf(view).filter(ticket => ticket.status === 'done_unconfirmed')
  if (done.length) {
    if (!fieldWorkComplete(view.world, c) || outstandingCompensation(c) || pendingGuestDecision(view)) return []
    if (!sameCompletedWork(view.world, c) || c.resolution.reportedWorked === false) return [{ type: 'check_resolution' }]
    return c.resolution.reportedWorked ? [{ type: 'resolve' }] : []
  }
  if (!selfHelpMayResolve(view.world, c)) return []
  if (c.resolution.reportedWorked === true) return [{ type: 'resolve' }]
  const worked = c.selfHelp.filter(attempt => attempt.worked === true)
  if (!worked.length) return []
  const checkSentAt = c.resolution.checkSentAt
  if (checkSentAt === undefined) return [{ type: 'check_resolution' }]
  return c.resolution.reportedWorked === false && worked.some(attempt => attempt.at > checkSentAt)
    ? [{ type: 'check_resolution' }] : []
}

// ---------------------------------------------------------------------------------------------------
// 10. Compensation
// ---------------------------------------------------------------------------------------------------

function compensationMoves(view: CaseView, playbook: Playbook, facts: FactSet): AgentAction[] {
  const reservation = view.reservation
  if (reservation === undefined || !guestRequestedCompensation(view.case)) return []
  const proposed = new Set(view.case.compensation.filter(item => item.status === 'accepted' || currentCompensationEntry(view.case, item)).map(item => item.ruleId))
  const { playbook: api, policy } = view.deps
  return api
    .applicableCompensation(playbook, facts, { confirmedOnly: true })
    .filter(rule => !proposed.has(rule.id))
    .filter(rule => policy.computeCompensation(rule, reservation, facts, { confirmedOnly: true }).amountMinor > 0)
    .filter(rule => {
      const action: AgentAction = { type: 'propose_compensation', ruleId: rule.id }
      // Fix first, compensate second: the policy's pre-check of the move decides.
      const verdict = policy.evaluate({
        subject: { kind: 'agent_action', action },
        case: view.case,
        reservation,
        world: view.world,
        rules: view.deps.policyRules,
        now: isoTime(view.deps.clock.now()),
      })
      return verdict.outcome === 'allow' || verdict.outcome === 'allow_clipped'
    })
    .map(rule => ({ type: 'propose_compensation', ruleId: rule.id }))
}

// ---------------------------------------------------------------------------------------------------
// 11 and 12. A person, or waiting
// ---------------------------------------------------------------------------------------------------

function humanOfferMoves(view: CaseView): AgentAction[] {
  const c = view.case
  return c.signals.some(signal => signal.level === 1) && c.humanOffer === undefined ? [{ type: 'offer_human' }] : []
}

const CONTRACTOR_ON_IT = new Set(['dispatched', 'accepted', 'scheduled', 'awaiting_follow_up'])

function waitMoves(view: CaseView): AgentAction[] {
  const tickets = ticketsOf(view).filter(ticket => ticket.status !== 'closed')
  if (tickets.some(ticket => CONTRACTOR_ON_IT.has(ticket.status))) return [{ type: 'wait', on: 'contractor' }]
  if (view.deps.state.openQuestionsOfCase(view.world, view.case.id).length > 0) return [{ type: 'wait', on: 'staff' }]
  if (tickets.length > 0) return [{ type: 'wait', on: 'staff' }]
  if (view.case.plan?.status === 'proposed') return [{ type: 'wait', on: 'guest' }]
  return []
}

// ---------------------------------------------------------------------------------------------------
// Proactive cases
// ---------------------------------------------------------------------------------------------------

const SILENT_TYPES = new Set<AgentAction['type']>(['wait', 'ask_backoffice', 'handover'])
/** Moves that tell an unaware guest what we do for them, without asking them about something they never saw. */
const INFORMING_TYPES = new Set<AgentAction['type']>([...SILENT_TYPES, 'propose_plan', 'run_system_action', 'propose_compensation'])

/**
 * A guest who does not know about an issue hears nothing until the playbook's next step is one for them:
 * work for Guest Communication (for a double booking: once a replacement is held) or a system action. Even
 * then the first word is the plan, not a question about the issue (S02: a guest arriving into a heating outage).
 */
function quietIfUnaware(view: CaseView, playbook: Playbook, facts: FactSet, moves: AgentAction[]): AgentAction[] {
  if (!guestUnaware(view.case)) return moves
  const api = view.deps.playbook
  const guestFacing =
    api.applicableWork(playbook, facts, { confirmedOnly: false }).some(rule => rule.team === 'guest_comms') ||
    api.applicableSystemActions(playbook, facts, { confirmedOnly: true }).length > 0
  const kept = moves.filter(action => (guestFacing ? INFORMING_TYPES : SILENT_TYPES).has(action.type))
  return kept.some(action => !SILENT_TYPES.has(action.type) || action.type === 'wait') ? kept : [{ type: 'wait', on: 'staff' }, ...kept]
}
