import type { CaseId, CaseState, CompensationState, Money, QuestionState, ReservationId, TicketState, WorldState } from '@core/contracts'
import { isDefined, lookup } from './util'

/** All tickets the case is linked to, in the order they were linked, whatever their status. */
export function ticketsOfCase(world: WorldState, caseId: CaseId): TicketState[] {
  const ticketIds = lookup(world.cases, caseId)?.ticketIds ?? []
  return ticketIds.map((ticketId) => lookup(world.tickets, ticketId)).filter(isDefined)
}

export function openQuestionsOfCase(world: WorldState, caseId: CaseId): QuestionState[] {
  const questionIds = lookup(world.cases, caseId)?.questionIds ?? []
  return questionIds
    .map((questionId) => lookup(world.questions, questionId))
    .filter(isDefined)
    .filter((question) => question.status === 'open')
}

/** In the order the cases were opened. */
export function casesOfReservation(world: WorldState, reservationId: ReservationId): CaseState[] {
  return Object.values(world.cases).filter((c) => c.reservationId === reservationId)
}

const GRANTED: readonly CompensationState['status'][] = ['approved', 'offered', 'accepted']

/** The decided amount; the requested one for an entry that was granted without a recorded decision. */
function grantedMinor(entry: CompensationState): number {
  return GRANTED.includes(entry.status) ? (entry.amount ?? entry.requested).amountMinor : 0
}

export function compensationGranted(world: WorldState, by: { caseId: CaseId } | { reservationId: ReservationId }): Money {
  const cases = 'caseId' in by ? [lookup(world.cases, by.caseId)].filter(isDefined) : casesOfReservation(world, by.reservationId)
  const amountMinor = cases.flatMap((c) => c.compensation).reduce((sum, entry) => sum + grantedMinor(entry), 0)
  return { amountMinor, currency: 'EUR' }
}
