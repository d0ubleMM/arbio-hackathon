import type { CaseState, Scope, Team, TicketState, WorldState } from '@core/contracts'
import { guestRequestedCompensation } from './compensation-request'

export const DESK_PLAYBOOK = 'staff_service_desk'
export const DESK_TEAMS = [
  'maintenance',
  'cleaning',
  'local_ops',
  'guest_comms',
  'guest_experience',
  'central_ops',
  'finance',
] as const
export const DESK_PRIORITIES = ['emergency', 'high', 'normal', 'low'] as const
export const REFUND_REVIEW_TEAMS: readonly Team[] = ['guest_experience', 'guest_comms', 'finance']

export const requiresCompletionVideo = (job: Pick<TicketState, 'team' | 'caseIds'>) =>
  job.team === 'maintenance' && job.caseIds.length === 1

export function validDeskRefund(
  ticket: Pick<TicketState, 'scope' | 'needsAccess' | 'team'>,
  cases: readonly (CaseState | undefined)[],
): boolean {
  return (
    ticket.scope.level === 'reservation' &&
    !ticket.needsAccess &&
    REFUND_REVIEW_TEAMS.includes(ticket.team) &&
    cases.length > 0 &&
    cases.every((c) => !!c && scopeCovers(ticket.scope, c) && guestRequestedCompensation(c))
  )
}
export function scopeCovers(scope: Scope, c: CaseState) {
  return (
    scope.buildingId === c.buildingId &&
    (scope.level === 'building' ||
      (scope.unitId === c.unitId && (scope.level === 'unit' || scope.reservationId === c.reservationId)))
  )
}

export function deskRevision(world: WorldState, ticket: TicketState) {
  return Math.max(0, ...ticket.caseIds.map((id) => world.cases[id]?.lastSeq ?? 0))
}

function isIntakeTicket(ticket: TicketState): boolean {
  return ticket.derivedFrom.playbookId === DESK_PLAYBOOK &&
    ticket.derivedFrom.workRuleId === 'whatsapp_intake' && ticket.team === 'guest_comms'
}

export function hasOpenFieldWork(world: WorldState, c: CaseState): boolean {
  return c.ticketIds.some(id => {
    const ticket = world.tickets[id]
    return !ticket || (ticket.status !== 'closed' && !isIntakeTicket(ticket))
  })
}

export function fieldWorkComplete(world: WorldState, c: CaseState): boolean {
  const work = c.ticketIds.map(id => world.tickets[id])
  return work.some(t => t?.status === 'done_unconfirmed') &&
    work.every(t => t && (t.status === 'closed' || t.status === 'done_unconfirmed' || isIntakeTicket(t)))
}

/** Each new guest message or piece of guest evidence supersedes an unanswered work check. */
export function guestInputCount(c: CaseState): number {
  return c.guestContactCount + c.media.filter(m => m.origin === 'guest' || m.origin === 'live_session').length
}

/** A completion answer covers exactly the jobs that were reported to this guest. */
export function sameCompletedWork(world: WorldState, c: CaseState): boolean {
  const check = c.resolution.workCheck
  if (!check || !fieldWorkComplete(world, c)) return false
  const done = new Set(c.ticketIds.filter(id => world.tickets[id]?.status === 'done_unconfirmed'))
  return done.size === check.jobs.length && check.jobs.every(({ ticketId, reportCount }) =>
    done.has(ticketId) && world.tickets[ticketId]?.reports.length === reportCount)
}
