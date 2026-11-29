import type { QuestionState } from './state'
import type { QuestionSubject } from './events'
import type { IsoTime, MessageId } from './ids'

export const SERVICE_VOUCHER = 'service_recovery_voucher'

export function isServiceVoucherApproval(subject: QuestionSubject): boolean {
  return subject.kind === 'compensation' && subject.ruleId === SERVICE_VOUCHER
}

export function isServiceVoucherDelivery(q: Pick<QuestionState, 'subject' | 'bundleKey' | 'caseIds'>): boolean {
  return q.subject.kind === 'free' && q.caseIds.length === 1 && q.bundleKey === 'service/deliver-voucher/' + q.caseIds[0]
}

/** Stored in the same case ledger as the guest turn and the team's callback ticket. */
export type FollowUpPhase = 'scheduled' | 'awaiting_response' | 'awaiting_rating' | 'callback_offered' | 'callback_requested' | 'complete'
export type FollowUpReply = 'satisfied' | 'dissatisfied' | 'repair_failed' | 'reported_fault' | 'needs_review' | 'opt_out' | 'decline' | 'asap' | 'callback_already_pending' | { rating: number }
export interface ServiceFollowUp {
  phase: FollowUpPhase
  at: IsoTime
  rating?: number
  reply?: FollowUpReply
  replyMessageId?: MessageId
  /** The guest reported a fault but declined a callback in the same turn. */
  declinedCallback?: true
}
export interface ServiceReplyContext extends Pick<ServiceFollowUp, 'phase' | 'at'> {
  nativeCallbackPending?: true
}

export interface ServiceMessage {
  phase: Exclude<FollowUpPhase, 'scheduled'>
  rating?: number
}
