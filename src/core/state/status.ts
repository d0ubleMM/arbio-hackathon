import type { AgentMessageKind, CaseStatus, ContractorOutcome, EventType, TicketStatus } from '@core/contracts'

/**
 * The status tables from the doc comments in contracts/state.ts, as data. No other file decides a status;
 * the handlers only say which row applies.
 */

// ---------------------------------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------------------------------

/** The rows that carry no further condition: event -> status. */
export const CASE_STATUS_AFTER = {
  'case.opened': 'open',

  'guest.message_received': 'open',
  'guest.media_received': 'open',
  'plan.confirmed': 'open',
  'plan.correction_requested': 'open',
  'resolution.reported': 'open',
  'self_help.result': 'open',
  'human.offer_answered': 'open',
  'compensation.answered': 'open',
  'verification.completed': 'open',
  'live.session_completed': 'open',

  'plan.proposed': 'waiting_guest',
  'compensation.offered': 'waiting_guest',
  'human.offered': 'waiting_guest',
  'live.session_offered': 'waiting_guest',
  'verification.requested': 'waiting_guest',

  'case.handed_over': 'handed_over',
  'case.taken_over': 'handed_over',
  'case.returned_to_agent': 'open',
  'case.resolved': 'resolved',
  'case.reopened': 'open',
} as const satisfies Partial<Record<EventType, CaseStatus>>

export type CaseStatusEvent = keyof typeof CASE_STATUS_AFTER

/** A case in one of these statuses stays there until one of WAYS_OUT happens. */
const HELD: readonly CaseStatus[] = ['handed_over', 'resolved']
const WAYS_OUT: readonly CaseStatusEvent[] = ['case.returned_to_agent', 'case.reopened']
/** Staff who took a case over may close it themselves, so case.resolved also leaves handed_over. */
const LEAVES_HANDOVER: readonly CaseStatusEvent[] = ['case.resolved']

function unlessHeld(current: CaseStatus, target: CaseStatus): CaseStatus {
  return HELD.includes(current) ? current : target
}

export function caseStatusAfter(current: CaseStatus, event: CaseStatusEvent): CaseStatus {
  const target = CASE_STATUS_AFTER[event]
  if (WAYS_OUT.includes(event)) return target
  if (current === 'handed_over' && LEAVES_HANDOVER.includes(event)) return target
  return unlessHeld(current, target)
}

/** agent.message_sent: only the kinds that ask something of the guest make the case wait for the guest. */
const KINDS_AWAITING_GUEST: readonly AgentMessageKind[] = ['question', 'instruction', 'check', 'offer']

export function caseStatusAfterAgentMessage(current: CaseStatus, kind: AgentMessageKind): CaseStatus {
  return KINDS_AWAITING_GUEST.includes(kind) ? unlessHeld(current, 'waiting_guest') : current
}

/** question.asked, for every case the question lists. */
export function caseStatusAfterQuestionAsked(current: CaseStatus): CaseStatus {
  return unlessHeld(current, 'waiting_staff')
}

/** question.answered and question.withdrawn, for every case the question lists. */
export function caseStatusAfterQuestionClosed(current: CaseStatus, anotherQuestionIsOpen: boolean): CaseStatus {
  return anotherQuestionIsOpen ? current : unlessHeld(current, 'open')
}

/** Ticket events that move the cases of the ticket. */
const CASE_STATUS_AFTER_TICKET_EVENT = {
  'ticket.dispatched': 'waiting_contractor',
  'ticket.accepted': 'waiting_contractor',
  'ticket.scheduled': 'waiting_contractor',
  'ticket.work_reported': 'open',
  'ticket.declined': 'open',
  'ticket.dispatch_failed': 'open',
} as const satisfies Partial<Record<EventType, CaseStatus>>

export type TicketEventMovingCases = keyof typeof CASE_STATUS_AFTER_TICKET_EVENT

export function caseStatusAfterTicketEvent(current: CaseStatus, event: TicketEventMovingCases): CaseStatus {
  const target = CASE_STATUS_AFTER_TICKET_EVENT[event]
  // Waiting for the contractor only replaces "the agent's turn", never a wait for the guest or the back office.
  if (target === 'waiting_contractor') return current === 'open' ? target : current
  return unlessHeld(current, target)
}

// ---------------------------------------------------------------------------------------------------
// Tickets
// ---------------------------------------------------------------------------------------------------

export const TICKET_STATUS_AFTER = {
  'ticket.created': 'open',
  'ticket.dispatch_requested': 'dispatching',
  'ticket.dispatched': 'dispatched',
  'ticket.dispatch_failed': 'open',
  'ticket.accepted': 'accepted',
  'ticket.declined': 'declined',
  'ticket.scheduled': 'scheduled',
  'ticket.closed': 'closed',
  'ticket.reopened': 'open',
} as const satisfies Partial<Record<EventType, TicketStatus>>

/** ticket.work_reported: the status follows the reported outcome. */
export const TICKET_STATUS_AFTER_REPORT: Record<ContractorOutcome, TicketStatus> = {
  done: 'done_unconfirmed',
  partial: 'awaiting_follow_up',
  needs_part: 'awaiting_follow_up',
  no_access: 'awaiting_follow_up',
  wrong_team: 'open',
  not_done: 'open',
}

/** ticket.merged: every merged ticket ends here; the survivor keeps its status. */
export const TICKET_STATUS_WHEN_MERGED: TicketStatus = 'closed'
