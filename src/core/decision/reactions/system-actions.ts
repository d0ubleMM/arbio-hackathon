import type {
  CaseState,
  EventPayload,
  HumanOffered,
  NewEvent,
  PolicyVerdict,
  SystemActionCompleted,
  SystemActionRequested,
  SystemActionRule,
  VerificationPurpose,
  WorldState,
} from '@core/contracts'
import { caseOf, emit, evaluatePolicy, factsAsserted, guestMessage, playbookOf, requestVerification, type ReactionInput } from './context'
import { viewOf } from '../case-view'
import { keyBoxUnavailable } from '../execute-office'
import { BACKUP_KEY_CODE_RULE, heldByPerson, promiseAwaitingCode } from '../promised'
import { local, say } from './messages'

/**
 * System actions (resend a code, grant a late check-out) that were waiting for a one-time code or a person's
 * approval, and what the guest is told once the action ran.
 */

export { BACKUP_KEY_CODE_RULE }

export interface PendingSystemAction {
  rule: SystemActionRule
  staffApproved: boolean
}

function ruleOf(input: ReactionInput, c: CaseState, ruleId: string): SystemActionRule | undefined {
  return playbookOf(c, input.deps)?.systemActions.find((rule) => rule.id === ruleId)
}

/** Requested or carried out at or after the given time: nothing is pending any more. */
function requestedSince(c: CaseState, ruleId: string, since: string): boolean {
  return c.systemActions.some((entry) => entry.ruleId === ruleId && entry.at >= since)
}

/** The system-action approvals of the case, oldest first. */
function approvedQuestions(world: WorldState, c: CaseState): { ruleId: string; at: string }[] {
  return c.questionIds
    .map((id) => (Object.hasOwn(world.questions, id) ? world.questions[id] : undefined))
    .flatMap((q) =>
      q !== undefined && q.subject.kind === 'system_action' && q.answer?.decision === 'approve' ? [{ ruleId: q.subject.ruleId, at: q.answer.at }] : [],
    )
}

function staffApprovedRule(world: WorldState, c: CaseState, ruleId: string): boolean {
  return approvedQuestions(world, c).some((q) => q.ruleId === ruleId)
}

/**
 * The agent's last choice when it was a system action that has not been requested since. decision.step records
 * a choice that waits for a one-time code as executed (the policy did not deny it), so "executed" says nothing
 * about whether the action ran: only a system_action.requested since the decision does.
 */
function fromLastDecision(input: ReactionInput, c: CaseState): PendingSystemAction | undefined {
  const last = c.lastDecision
  if (last === undefined || last.chosen.type !== 'run_system_action') return undefined
  if (requestedSince(c, last.chosen.ruleId, last.at)) return undefined
  const rule = ruleOf(input, c, last.chosen.ruleId)
  return rule === undefined ? undefined : { rule, staffApproved: staffApprovedRule(input.world, c, rule.id) }
}

function fromApprovedQuestion(input: ReactionInput, world: WorldState, c: CaseState): PendingSystemAction | undefined {
  const approved = approvedQuestions(world, c).at(-1)
  if (approved === undefined || requestedSince(c, approved.ruleId, approved.at)) return undefined
  const rule = ruleOf(input, c, approved.ruleId)
  return rule === undefined ? undefined : { rule, staffApproved: true }
}

/**
 * A person has the case and the guest passed the one-time code of an action the assistant had promised
 * (promised.ts): the case changed hands between the request for the code and the code, so no choice of the
 * agent records what the code was for.
 */
function fromPromise(input: ReactionInput, c: CaseState, purpose: VerificationPurpose): PendingSystemAction | undefined {
  const view = viewOf(input.world, c.id, input.deps)
  const rule = view === undefined ? undefined : promiseAwaitingCode(view, purpose)
  return rule === undefined ? undefined : { rule, staffApproved: false }
}

/**
 * The case's last system action that has not run yet: the agent's waiting choice, else a staff approval,
 * else (after a one-time code for the given purpose) what the assistant promised before a person took the case.
 */
export function pendingSystemAction(input: ReactionInput, c: CaseState, purpose?: VerificationPurpose): PendingSystemAction | undefined {
  return fromLastDecision(input, c) ?? fromApprovedQuestion(input, input.world, c) ?? (purpose === undefined ? undefined : fromPromise(input, c, purpose))
}

function requested(input: ReactionInput, c: CaseState, rule: SystemActionRule, policy: PolicyVerdict): SystemActionRequested {
  return { type: 'system_action.requested', caseId: c.id, action: rule.action, ruleId: rule.id, effectId: input.deps.ids.next('effect'), policy }
}

/**
 * Runs the policy once more and requests the action only if it passes. A staff approval stands in for the
 * approval the policy asks for (the policy keeps no memory of approvals), never for a one-time code.
 */
export function requestSystemAction(input: ReactionInput, c: CaseState, pending: PendingSystemAction): EventPayload[] {
  const verdict = evaluatePolicy(input, c, { kind: 'system_action', action: pending.rule.action })
  if (verdict === undefined) return []
  if (verdict.outcome === 'allow' || verdict.outcome === 'allow_clipped') return [requested(input, c, pending.rule, verdict)]
  if (verdict.outcome === 'needs_guest_verification') return requestVerification(input, c, verdict.verification ?? 'reveal_access_secret')
  if (verdict.outcome === 'needs_staff_approval' && pending.staffApproved) {
    if (verdict.verification !== undefined) return requestVerification(input, c, verdict.verification)
    const approved: PolicyVerdict = {
      outcome: 'allow',
      ruleIds: verdict.ruleIds,
      reasons: [...verdict.reasons, 'approved by the back office'],
    }
    return [requested(input, c, pending.rule, approved)]
  }
  return []
}

/** A message that offers a person, plus the offer itself unless one is already open. */
export function offerPerson(input: ReactionInput, c: CaseState, text: string): EventPayload[] {
  const openOffer = c.humanOffer !== undefined && c.humanOffer.accepted === undefined
  const offer: HumanOffered = { type: 'human.offered', caseId: c.id, reason: 'agent_choice' }
  return [guestMessage(input.deps, c, 'offer', text), ...(openOffer ? [] : [offer])]
}

export function onSystemActionCompleted(input: ReactionInput<SystemActionCompleted>): NewEvent[] {
  const p = input.event.payload
  const c = caseOf(input.world, p.caseId)
  if (c === undefined || c.status === 'resolved') return []
  const rule = ruleOf(input, c, p.ruleId)
  if (p.ok) {
    if (rule === undefined) return []
    const said = guestMessage(input.deps, c, 'info', local(rule.confirmation, c.language))
    // The code of the backup key box is out: from now on "open the key box" may be offered (the playbook's
    // step waits for this fact). The fact says that a code was delivered, never which one.
    if (p.ruleId !== BACKUP_KEY_CODE_RULE) return emit(input, [said])
    const delivered = factsAsserted(c.id, 'lookup', [{ key: 'access.backup_code_sent', value: true, provenance: 'system', at: input.event.at }])
    return emit(input, [said, delivered])
  }
  // No code that may go out, or the guest's own stay is not running: the on-call team takes it from here.
  // The guest has just typed the one-time code and is waiting: they are told so, also when a person has the case.
  if (p.ruleId === BACKUP_KEY_CODE_RULE && (p.detail === 'no_secret' || p.detail === 'outside_stay')) {
    const view = viewOf(input.world,c.id,input.deps)
    if (view) return keyBoxUnavailable(view, p.detail === 'outside_stay' ? 'outside_stay' : 'no_code', { tellGuest: true })
  }
  if (p.detail === 'precondition_failed' && rule?.refusal !== undefined) {
    return emit(input, [guestMessage(input.deps, c, 'info', local(rule.refusal, c.language))])
  }
  // A person has the case already: nobody is offered one, the guest hears that the colleague carries on.
  if (heldByPerson(c)) return emit(input, [guestMessage(input.deps, c, 'holding', say('actionFailedHeld', c.language))])
  return emit(input, offerPerson(input, c, say('actionFailed', c.language)))
}
