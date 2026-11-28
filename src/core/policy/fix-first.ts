import type { CaseState, PolicyInput, TicketState, TicketStatus } from '@core/contracts'
import { POLICY_RULE } from './rule-ids'
import type { Finding } from './verdict'

/** A ticket in one of these states shows that someone is on the way or has been there. */
const FIX_UNDERWAY: ReadonlySet<TicketStatus> = new Set(['dispatched', 'accepted', 'scheduled', 'awaiting_follow_up', 'done_unconfirmed'])

function storedCopy(input: PolicyInput): CaseState | undefined {
  const cases = input.world.cases
  return Object.hasOwn(cases, input.case.id) ? cases[input.case.id] : undefined
}

/** Both copies of the case must say so: a case reopened in the world is not resolved because a stale copy says it is. */
function caseResolved(input: PolicyInput): boolean {
  const stored = storedCopy(input)
  return input.case.status === 'resolved' && (stored === undefined || stored.status === 'resolved')
}

/** Only the stay of the case's own reservation counts; an unreadable time never ends a stay. */
function stayEnded(input: PolicyInput): boolean {
  const reservation = input.reservation
  if (reservation.id !== input.case.reservationId) return false
  if (reservation.status === 'checked_out') return true
  return Date.parse(reservation.checkOut) <= Date.parse(input.now)
}

function ticketsOfCase(input: PolicyInput): TicketState[] {
  const caseId = input.case.id
  const listed = new Set<string>([...input.case.ticketIds, ...(storedCopy(input)?.ticketIds ?? [])])
  return Object.values(input.world.tickets).filter((ticket) => listed.has(ticket.id) || ticket.caseIds.includes(caseId))
}

/** A closed ticket counts only if work was reported on it: closing alone (cancelled, superseded) fixes nothing. */
function showsFix(ticket: TicketState): boolean {
  return FIX_UNDERWAY.has(ticket.status) || (ticket.status === 'closed' && ticket.reports.length > 0)
}

/**
 * "Fix first, compensate second": with money.fixFirst, compensation may only be proposed once the case is
 * resolved, the stay has ended, or a ticket of the case shows that a fix is underway or was carried out.
 * Returns the finding that blocks it, or undefined. Only an explicit false switches the rule off.
 */
export function fixFirstFinding(input: PolicyInput): Finding | undefined {
  if (input.rules.money.fixFirst === false) return undefined
  if (caseResolved(input) || stayEnded(input) || ticketsOfCase(input).some(showsFix)) return undefined
  return {
    ruleId: POLICY_RULE.moneyFixFirst,
    reason: 'fix first: the case is not resolved, the stay has not ended and no ticket of the case has been dispatched yet',
  }
}
