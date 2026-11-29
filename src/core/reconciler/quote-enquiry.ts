import type { QuestionAnswered, ContractorId, Directory, EffectState, IdGenerator, NewEvent, QuestionId, QuestionState, TicketState, WorldState } from '@core/contracts'
import { bundleKey } from '../knowledge/bundle'
import { quoteWindowAvailable } from '../quote-window'
import { isCallOutQuestion, isNobodyQuestion } from './questions'
import { operatingLanguage } from './brief'
import { BACK_OFFICE_LANGUAGE, say } from './texts'

const QUOTE_RETRY_AFTER_MS = 60 * 60_000

export function quoteEnquiryWasRejected(world: WorldState, request: EffectState['request']): boolean {
  const questionId = request.relatesTo.questionId
  const question = questionId === undefined ? undefined : world.questions[questionId]
  if (question?.status === 'answered' && question.answer?.decision === 'reject') return true
  // A replacement can adopt a live enquiry from a pre-pin call-out question.
  if (question?.subject.kind !== 'contractor_cost' || question.subject.contractorId !== undefined || request.to.kind !== 'contractor') return false
  const contractorId = request.to.contractorId
  const replacement = Object.values(world.questions).findLast(q => q.ticketId === question.ticketId &&
    q.askedAt >= question.askedAt && q.status !== 'withdrawn' && q.subject.kind === 'contractor_cost' &&
    q.subject.awaitingOffer && q.subject.contractorId === contractorId)
  return replacement?.status === 'answered' && replacement.answer?.decision === 'reject'
}

export function latestQuoteEnquiry(world: WorldState, ticket: TicketState): EffectState | undefined {
  // A failed send never replaces the contractor's last delivered request.
  return Object.values(world.effects).findLast(({ request, status, requestedAt }) =>
    status !== 'failed' && request.purpose === 'availability_enquiry' && request.relatesTo.ticketId === ticket.id &&
    request.to.kind === 'contractor' && (ticket.dispatchedAt === undefined || requestedAt >= ticket.dispatchedAt))
}

export function isCurrentQuoteEnquiry(world: WorldState, ticket: TicketState, effect: EffectState): boolean {
  if (latestQuoteEnquiry(world, ticket)?.id !== effect.id || quoteEnquiryWasRejected(world, effect.request)) return false
  const current = Object.values(world.questions).findLast(q => q.ticketId === ticket.id && q.status !== 'withdrawn' &&
    q.subject.kind === 'external_contractor' && q.subject.quote?.enquiryEffectId === effect.id)
  return current?.answer?.decision !== 'reject'
}

export function outstandingQuoteEnquiry(world: WorldState, ticket: TicketState): EffectState | undefined {
  const effect = latestQuoteEnquiry(world, ticket)
  if (!effect || !isCurrentQuoteEnquiry(world, ticket, effect)) return
  const answered = Object.values(world.questions).some(({ subject }) =>
    subject.kind === 'external_contractor' && subject.quote?.enquiryEffectId === effect.id)
  if (!answered) return effect
}

function quoteCandidate(world: WorldState, question: QuestionState, directory: Directory, now: number) {
  const { subject } = question
  if (subject.kind !== 'contractor_cost' && subject.kind !== 'external_contractor' && subject.kind !== 'no_contractor') return
  if (subject.kind === 'external_contractor' && subject.quote?.options.some((option) => quoteWindowAvailable(option.window, now))) return
  const contractorId = subject.contractorId
  if (contractorId === undefined || directory.getContractor(contractorId)?.external !== true) return
  const ticket = world.tickets[subject.ticketId]
  if (!ticket || (ticket.status !== 'open' && ticket.status !== 'declined') ||
      (ticket.dispatchedAt && question.askedAt < ticket.dispatchedAt) || ticket.declinedBy.includes(contractorId)) return
  const deps = { knowledge: { bundleKey } }
  if (subject.kind === 'contractor_cost' && !subject.awaitingOffer && !isCallOutQuestion(question, ticket, deps)) return
  if (subject.kind === 'no_contractor' && !isNobodyQuestion(question, ticket, deps)) return
  return { ticket, contractorId }
}

export function quoteEnquiryTarget(world: WorldState, question: QuestionState, directory: Directory, now: number) {
  const target = quoteCandidate(world, question, directory, now)
  if (!target) return
  const pending = outstandingQuoteEnquiry(world, target.ticket)
  const outstanding = pending &&
    (pending.status === 'pending' || Date.parse(pending.requestedAt) + QUOTE_RETRY_AFTER_MS > now) ? pending : undefined
  const to = outstanding?.request.to
  if (to?.kind === 'contractor' && to.contractorId !== target.contractorId) return
  return { ...target, outstanding }
}

export function awaitsQuote(world: WorldState, question: QuestionState, directory: Directory, now: number): boolean {
  const target = quoteCandidate(world, question, directory, now)
  return !!(target && outstandingQuoteEnquiry(world, target.ticket)) ||
    question.subject.kind === 'contractor_cost' && question.subject.awaitingOffer === true
}

export function canAnswerQuote(
  question: QuestionState,
  answer: Pick<QuestionAnswered, 'decision' | 'answerText' | 'amount' | 'store'>,
  now: number,
  awaitingOffer: boolean,
): boolean {
  const quote = question.subject.kind === 'external_contractor' ? question.subject.quote : undefined
  if (!awaitingOffer && !quote) return true
  if (answer.store.as !== 'none' || answer.store.scope.level !== 'case') return false
  if (answer.decision === 'reject') return true
  if (awaitingOffer || !quote) return false
  const label = answer.answerText.trim()
  if (quote.options.length === 0) {
    const options = question.options ?? [say('optFetchOffer', BACK_OFFICE_LANGUAGE), say('optOtherFirm', BACK_OFFICE_LANGUAGE)]
    return answer.amount === undefined && options.some((option) => option.trim() === label)
  }
  const choice = quote.options.find((option) => option.label === label)
  return answer.decision === 'approve' && choice !== undefined && quoteWindowAvailable(choice.window, now) &&
    (answer.amount === undefined ||
      (answer.amount.currency === choice.cost?.currency && answer.amount.amountMinor === choice.cost?.amountMinor))
}

export function newQuoteEnquiry(
  ticket: TicketState,
  contractorId: ContractorId,
  questionId: QuestionId,
  deps: { ids: IdGenerator; directory: Directory },
  actor: NewEvent['actor'],
): NewEvent {
  return { actor, payload: {
    type: 'outbound.requested', effectId: deps.ids.next('effect'), purpose: 'availability_enquiry',
    to: { kind: 'contractor', contractorId }, channel: 'web',
    content: { kind: 'text', text: say('availabilityEnquiry', operatingLanguage(ticket.scope, deps)) },
    relatesTo: { ticketId: ticket.id, questionId },
  } }
}
