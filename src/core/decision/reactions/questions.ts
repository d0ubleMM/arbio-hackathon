import { currentCompensationEntry } from '../../compensation-request'
import { SERVICE_VOUCHER } from '../../contracts/service-recovery'
import type {
  CaseId,
  CaseState,
  CompensationDecided,
  CompensationOffered,
  EventPayload,
  Money,
  NewEvent,
  QuestionAnswered,
  QuestionState,
} from '@core/contracts'
import { agentMaySpeak, caseOf, emit, evaluatePolicy, guestMessage, playbookOf, type ReactionInput } from './context'
import { compensationKind, formatMoney, local, say } from './messages'
import { requestSystemAction } from './system-actions'

/**
 * A back-office answer. Compensation and system-action approvals are carried out here (the policy keeps no
 * memory of approvals, so acting on them is this module's job); every case that was waiting hears that we
 * go on. Knowledge, contractor and owner answers are handled by the knowledge module and the reconciler.
 */

function isMoney(value: Money | undefined): value is Money {
  return value !== undefined && value.currency === 'EUR' && Number.isInteger(value.amountMinor) && value.amountMinor >= 0
}

/**
 * What a staff approval may grant: the policy runs again on the approved amount. The approval stands in for the
 * approval step only, and only at the level of the team that was asked: the hard cap still clips, a deny still
 * holds, and an amount that only senior people and Finance may decide is not granted by another team.
 */
function approvedAmount(input: ReactionInput<QuestionAnswered>, c: CaseState, ruleId: string, q: QuestionState, amount: Money): Money | undefined {
  const category = c.category ?? playbookOf(c, input.deps)?.category
  if (category === undefined) return undefined
  const verdict = evaluatePolicy(input, c, { kind: 'compensation', ruleId, amount, category })
  if (verdict === undefined || verdict.outcome === 'deny') return undefined
  if (verdict.outcome === 'needs_staff_approval' && verdict.approverTeam === input.deps.policyRules.money.seniorApprovalTeam && q.team !== verdict.approverTeam) {
    return undefined
  }
  return verdict.clippedTo !== undefined && verdict.clippedTo.amountMinor < amount.amountMinor ? verdict.clippedTo : amount
}

function compensationEvents(input: ReactionInput<QuestionAnswered>, c: CaseState, ruleId: string, q: QuestionState): EventPayload[] {
  const p = input.event.payload
  const entry = c.compensation.find((e) => e.ruleId === ruleId)
  if (entry === undefined || p.decision === undefined || entry.status !== 'proposed') return []
  const asked = [p.amount, q.amount, entry.requested].find(isMoney)
  if (asked === undefined) return []
  if (p.decision === 'reject') return [{ type: 'compensation.decided', caseId: c.id, ruleId, approved: false, amount: asked, by: p.staffId }]
  // Nothing the policy would let through: no decision is recorded, the case goes on without an offer.
  if (!currentCompensationEntry(c, entry) || q.askedAt < entry.at) return []
  const amount = approvedAmount(input, c, ruleId, q, asked)
  if (amount === undefined) return []
  const approved = amount.amountMinor > 0
  const decided: CompensationDecided = { type: 'compensation.decided', caseId: c.id, ruleId, approved, amount, by: p.staffId }
  // A colleague who has the case makes the offer in their own words.
  if (!approved || !agentMaySpeak(c)) return [decided]
  const offered: CompensationOffered = { type: 'compensation.offered', caseId: c.id, ruleId, amount }
  const text = say('compensationOffer', c.language, { amount: formatMoney(amount, c.language), kind: compensationKind(entry.kind, c.language) })
  return [decided, offered, guestMessage(input.deps, c, 'offer', text,{compensationRuleId:ruleId})]
}

function systemActionEvents(input: ReactionInput<QuestionAnswered>, c: CaseState, ruleId: string): EventPayload[] {
  const decision = input.event.payload.decision
  const rule = playbookOf(c, input.deps)?.systemActions.find((r) => r.id === ruleId)
  if (rule === undefined || decision === undefined) return []
  if (decision === 'approve') return requestSystemAction(input, c, { rule, staffApproved: true })
  const text = rule.refusal === undefined ? say('actionDeclined', c.language) : local(rule.refusal, c.language)
  return agentMaySpeak(c) ? [guestMessage(input.deps, c, 'info', text)] : []
}

function subjectEvents(input: ReactionInput<QuestionAnswered>, c: CaseState, q: QuestionState): EventPayload[] {
  switch (q.subject.kind) {
    case 'compensation':
      return compensationEvents(input, c, q.subject.ruleId, q)
    case 'system_action':
      return systemActionEvents(input, c, q.subject.ruleId)
    default:
      return []
  }
}

/** The case waited for this answer: no other back-office question of it is still open. */
function wasWaiting(input: ReactionInput, c: CaseState): boolean {
  return c.status === 'open' && input.deps.state.openQuestionsOfCase(input.world, c.id).length === 0
}

function forCase(input: ReactionInput<QuestionAnswered>, caseId: CaseId, q: QuestionState): EventPayload[] {
  const c = caseOf(input.world, caseId)
  if (c === undefined || c.status === 'resolved') return []
  const own = subjectEvents(input, c, q)
  const toldGuest = own.some((payload) => payload.type === 'agent.message_sent')
  if (toldGuest || !agentMaySpeak(c) || !wasWaiting(input, c)) return own
  return [...own, guestMessage(input.deps, c, 'status', say('staffAnswered', c.language))]
}

export function onQuestionAnswered(input: ReactionInput<QuestionAnswered>): NewEvent[] {
  const questionId = input.event.payload.questionId
  const q = Object.hasOwn(input.world.questions, questionId) ? input.world.questions[questionId] : undefined
  // A second answer to a question that was already closed changes nothing in the fold, so nothing here either.
  if (q === undefined || q.status !== 'answered' || q.answer?.at !== input.event.at) return []
  // Service questions are internal staff tasks. Only the recovery policy sends their guest-facing effects.
  if (q.bundleKey.startsWith('service/')) return []
  if (q.subject.kind === 'compensation' && q.subject.ruleId === SERVICE_VOUCHER) return []
  return emit(
    input,
    q.caseIds.flatMap((caseId) => forCase(input, caseId, q)),
  )
}
