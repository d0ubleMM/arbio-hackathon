import {
  isoTime,
  type CrewAction,
  type ContractorId,
  type HttpDeps,
  type MediaId,
  type TicketId,
  type WorldState,
} from '@core/contracts'
import { requiresCompletionVideo } from '../../core/ticket-desk'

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
        (action.kind !== 'report' || action.outcome !== 'done' || !requiresCompletionVideo(t) || !!videoId)
      )
    },
  )
}
