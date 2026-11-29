import {
  isoTime,
  type CrewAction,
  type ContractorId,
  type HttpDeps,
  type MediaId,
  type TicketId,
  type WorldState,
  type TicketState,
} from '@core/contracts'
import { requiresCompletionVideo } from '../../core/ticket-desk'

import { own } from '../http/guards'

export function validVisit(
  deps: HttpDeps,
  world: WorldState,
  job: TicketState,
  window: { from: string; to: string },
): boolean {
  const from = Date.parse(window.from),
    to = Date.parse(window.to)
  if (!(from > +deps.clock.now() && to > from)) return false
  const scope = job.scope
  if (!job.needsAccess || scope.level === 'building') return true
  return job.caseIds.some((id) => {
    const cs = own(world.cases, id)
    if (
      !cs ||
      cs.unitId !== scope.unitId ||
      (scope.level === 'reservation' && cs.reservationId !== scope.reservationId)
    )
      return false
    const booking = deps.directory.getReservation(cs.reservationId)
    return (
      !!booking &&
      booking.unitId === scope.unitId &&
      (booking.status === 'in_house' || booking.status === 'upcoming') &&
      from >= Date.parse(booking.checkIn) &&
      to <= Date.parse(booking.checkOut)
    )
  })
}
/** Both authenticated crew transports use the engine's structured action and receipt handling. */
export function submitCrewAction(
  deps: HttpDeps,
  contractorId: ContractorId,
  ticketId: TicketId,
  action: CrewAction,
  receipt: string,
  authorized: (world: WorldState) => boolean,
  videoId?: MediaId,
) {
  return deps.engine.handleContractorMessages(
    [
      {
        contractorId,
        ticketId,
        crewAction: action,
        fromE164: '',
        providerMessageId: receipt,
        at: isoTime(deps.clock.now()),
        text: action.kind === 'report' ? action.note : action.kind,
        ...(videoId ? { crewVideoId: videoId } : {}),
      },
    ],
    (world) => {
      const t = world.tickets[ticketId]
      return (
        !!t &&
        t.contractorId === contractorId &&
        authorized(world) &&
        (action.kind !== 'schedule' || validVisit(deps, world, t, action.window)) &&
        (action.kind !== 'report' || action.outcome !== 'done' || !requiresCompletionVideo(t) || !!videoId)
      )
    },
  )
}
