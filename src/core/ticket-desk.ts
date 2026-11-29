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

export function fieldWorkComplete(world: WorldState, c: CaseState): boolean {
  const work = c.ticketIds.map((id) => world.tickets[id])
  return (
    work.some((t) => t?.status === 'done_unconfirmed') &&
    work.every(
      (t) =>
        t &&
        (t.status === 'closed' ||
          t.status === 'done_unconfirmed' ||
          (t.derivedFrom.playbookId === DESK_PLAYBOOK &&
            t.derivedFrom.workRuleId === 'whatsapp_intake' &&
            t.team === 'guest_comms')),
    )
  )
}
