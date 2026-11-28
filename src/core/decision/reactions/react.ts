import type { CaseReopened, CoreDeps, EventEnvelope, EventPayload, GuestMessageReceived, NewEvent, ResolutionReported, WorldState } from '@core/contracts'
import { agentMaySpeak, caseOf, emit, guestMessage, type ReactionInput } from './context'
import { onDeviceEvent, onExternalMessageInterpreted } from './external'
import { onFactsAssertedHandover, onHumanOfferAnswered, onHumanRequested, onMediaAnalyzedHandover, onSignalRaised } from './handover'
import {
  onClassifiedLookup,
  onGuestMessageLookup,
  onJobUpdatedLookup,
  onKnowledgeStoredLookup,
  onReservationUpsertedLookup,
  onStayChangedLookup,
} from './lookup'
import { say } from './messages'
import { onPlanConfirmed, onPlanCorrectionRequested } from './plan'
import { onQuestionAnswered } from './questions'
import { onSystemActionCompleted } from './system-actions'
import { onTicketAccepted, onTicketDispatchFailed, onTicketMerged, onTicketScheduled, onTicketWorkReported } from './tickets'
import { onCompensationAnswered, onVerificationCompleted } from './verification'

/**
 * The deterministic consequences of one stored event for the cases it touches. Called once per event with the
 * world after it; no model is involved. Every reaction checks the world, so that the same situation never
 * produces the same reaction twice.
 */

function onGuestMessage(input: ReactionInput<GuestMessageReceived>): NewEvent[] {
  const c = caseOf(input.world, input.event.payload.caseId)
  if (c === undefined || c.status !== 'resolved') return []
  const reopened: CaseReopened = { type: 'case.reopened', caseId: c.id, reason: 'guest_reported_again' }
  return emit(input, [reopened])
}

function onResolutionReported(input: ReactionInput<ResolutionReported>): NewEvent[] {
  const p = input.event.payload
  const c = caseOf(input.world, p.caseId)
  if (p.worked || c === undefined || !agentMaySpeak(c)) return []
  return emit(input, [guestMessage(input.deps, c, 'status', say('stillNotWorking', c.language))])
}

function dispatch(world: WorldState, event: EventEnvelope, deps: CoreDeps): NewEvent[] {
  const payload = event.payload
  const input = <P extends EventPayload>(p: P): ReactionInput<P> => ({ world, event: { ...event, payload: p }, deps })
  switch (payload.type) {
    case 'case.opened':
    case 'case.classified':
      return onClassifiedLookup(input(payload))
    case 'guest.message_received':
      return [...onGuestMessage(input(payload)), ...onGuestMessageLookup(input(payload))]
    case 'stay.changed':
      return onStayChangedLookup(input(payload))
    case 'reservation.upserted':
      return onReservationUpsertedLookup(input(payload))
    case 'knowledge.stored':
      return onKnowledgeStoredLookup(input(payload))
    case 'job.updated':
      return onJobUpdatedLookup(input(payload))
    case 'human.requested':
      return onHumanRequested(input(payload))
    case 'facts.asserted':
      return onFactsAssertedHandover(input(payload))
    case 'signal.raised':
      return onSignalRaised(input(payload))
    case 'human.offer_answered':
      return onHumanOfferAnswered(input(payload))
    case 'media.analyzed':
      return onMediaAnalyzedHandover(input(payload))
    case 'plan.confirmed':
      return onPlanConfirmed(input(payload))
    case 'plan.correction_requested':
      return onPlanCorrectionRequested(input(payload))
    case 'verification.completed':
      return onVerificationCompleted(input(payload))
    case 'resolution.reported':
      return onResolutionReported(input(payload))
    case 'ticket.scheduled':
      return onTicketScheduled(input(payload))
    case 'ticket.accepted':
      return onTicketAccepted(input(payload))
    case 'ticket.work_reported':
      return onTicketWorkReported(input(payload))
    case 'ticket.merged':
      return onTicketMerged(input(payload))
    case 'ticket.dispatch_failed':
      return onTicketDispatchFailed(input(payload))
    case 'question.answered':
      return onQuestionAnswered(input(payload))
    case 'compensation.answered':
      return onCompensationAnswered(input(payload))
    case 'system_action.completed':
      return onSystemActionCompleted(input(payload))
    case 'external.message_interpreted':
      return onExternalMessageInterpreted(input(payload))
    case 'device.event_received':
      return onDeviceEvent(input(payload))
    default:
      return []
  }
}

export function react(world: WorldState, event: EventEnvelope, deps: CoreDeps): NewEvent[] {
  return dispatch(world, event, deps)
}
