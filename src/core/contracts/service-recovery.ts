import type { QuestionSubject } from './events'
import type { IsoTime, MessageId } from './ids'

export const SERVICE_VOUCHER = 'service_recovery_voucher'

export function isServiceVoucherApproval(subject: QuestionSubject): boolean {
  return subject.kind === 'compensation' && subject.ruleId === SERVICE_VOUCHER
}

/** Stored in the same case ledger as the guest turn and the team's callback ticket. */
export type FollowUpPhase = 'scheduled' | 'awaiting_response' | 'awaiting_rating' | 'callback_offered' | 'callback_requested' | 'complete'
export type FollowUpReply = 'satisfied' | 'dissatisfied' | 'repair_failed' | 'reported_fault' | 'decline' | 'asap' | 'callback_already_pending' | { rating: number }
export interface ServiceFollowUp {
  phase: FollowUpPhase
  at: IsoTime
  rating?: number
  reply?: FollowUpReply
  replyMessageId?: MessageId
}
export interface ServiceReplyContext extends Pick<ServiceFollowUp, 'phase' | 'at'> {
  nativeCallbackPending?: true
}

export interface ServiceMessage {
  phase: Exclude<FollowUpPhase, 'scheduled'>
  rating?: number
}
