import type { CaseId, EventPayload, EventRefs, OutboundRequested, QuestionId, QuestionSubject, TicketId, WorldState } from '@core/contracts'
import { isKnownEventType } from './handlers'
import {
  deviceEventTargets,
  externalMessageTargets,
  interpretedMessageTargets,
  issueTargets,
  jobTargets,
  reservationTargets,
  stayTargets,
} from './notes'
import { lookup, unique } from './util'

/**
 * Which cases, tickets and questions an event touches.
 *
 * - An event about a case touches that case, and names the tickets it mentions without following them.
 * - An event about a ticket touches the ticket and, through the world, every case the ticket belongs to.
 * - An event about a question touches the question, the cases it lists and the ticket it is about.
 * - An outbox event touches what its request relates to.
 * - An event about the world around the cases (outside messages, devices, bookings, stays, jobs, issues)
 *   touches the cases it leaves a note on (notes.ts).
 *
 * Ids named by the payload are returned whether or not they exist in the world, so that the result is the
 * same for the world before and after the event (case.opened, ticket.created). Links only ever grow, so
 * the world after an event never yields fewer refs than the world before it.
 */

function ids<T extends string>(...values: readonly (T | undefined)[]): T[] {
  return unique(values.filter((value): value is T => typeof value === 'string'))
}

function none(): EventRefs {
  return { caseIds: [], ticketIds: [], questionIds: [] }
}

function ofTickets(world: WorldState, named: readonly (TicketId | undefined)[], listedCases: readonly CaseId[] = []): EventRefs {
  const ticketIds = ids(...named)
  const linkedCases = ticketIds.flatMap((ticketId) => lookup(world.tickets, ticketId)?.caseIds ?? [])
  return { caseIds: ids(...listedCases, ...linkedCases), ticketIds, questionIds: [] }
}

function subjectTicket(subject: QuestionSubject): TicketId | undefined {
  return 'ticketId' in subject ? subject.ticketId : undefined
}

function ofQuestion(
  world: WorldState,
  questionId: QuestionId,
  listedCases: readonly CaseId[] = [],
  namedTickets: readonly (TicketId | undefined)[] = [],
): EventRefs {
  const stored = lookup(world.questions, questionId)
  const storedTickets = stored === undefined ? [] : [stored.ticketId, subjectTicket(stored.subject)]
  return {
    caseIds: ids(...listedCases, ...(stored?.caseIds ?? [])),
    ticketIds: ids(...namedTickets, ...storedTickets),
    questionIds: ids(questionId),
  }
}

function ofOutbound(request: OutboundRequested): EventRefs {
  const content = request.content
  const contentTicket = content.kind === 'job_card' || content.kind === 'reminder' ? content.ticketId : undefined
  return {
    caseIds: ids(request.relatesTo.caseId),
    ticketIds: ids(request.relatesTo.ticketId, contentTicket),
    questionIds: ids(request.relatesTo.questionId),
  }
}

function casesOnly(caseIds: readonly CaseId[]): EventRefs {
  return { caseIds: ids(...caseIds), ticketIds: [], questionIds: [] }
}

/**
 * The cases that name the issue, and the cases the issue lists. Both, so that the answer is the same before and
 * after issue.detected (which takes the naming cases over into the issue).
 */
function ofIssue(world: WorldState, issueKey: string): EventRefs {
  return casesOnly([...issueTargets(world, issueKey), ...(lookup(world.issues, issueKey)?.caseIds ?? [])])
}

/** Throws on a malformed payload; refsOf below does not. */
export function collectRefs(payload: EventPayload, world: WorldState): EventRefs {
  // An event type this version does not know is ignored by the fold, so it touches nothing.
  if (!isKnownEventType(payload.type)) return none()
  switch (payload.type) {
    case 'ticket.created':
      return ofTickets(world, [payload.ticketId], payload.caseIds)
    case 'ticket.case_linked':
      return ofTickets(world, [payload.ticketId], [payload.caseId])
    case 'ticket.merged':
      return ofTickets(world, [payload.survivorTicketId, ...payload.mergedTicketIds])
    case 'ticket.updated':
    case 'ticket.dispatch_requested':
    case 'ticket.dispatched':
    case 'ticket.dispatch_failed':
    case 'ticket.accepted':
    case 'ticket.declined':
    case 'ticket.scheduled':
    case 'ticket.work_reported':
    case 'ticket.closed':
    case 'ticket.reopened':
    case 'ticket.reminder_sent':
    case 'ticket.external_synced':
      return ofTickets(world, [payload.ticketId])

    case 'contractor.message_received':
      return payload.visitEvidence
        ? { caseIds: [payload.visitEvidence.caseId], ticketIds: ids(payload.ticketId), questionIds: [] }
        : ofTickets(world, [payload.ticketId])

    case 'question.asked':
      return ofQuestion(world, payload.questionId, payload.caseIds, [payload.ticketId, subjectTicket(payload.subject)])
    case 'question.case_added':
      return ofQuestion(world, payload.questionId, [payload.caseId])
    case 'question.quote_requested':
    case 'question.answered':
    case 'question.withdrawn':
      return ofQuestion(world, payload.questionId)

    case 'knowledge.stored':
      return { caseIds: [], ticketIds: ids(payload.sourceTicketId), questionIds: ids(payload.sourceQuestionId) }
    case 'knowledge.conflict_detected':
      return { caseIds: [], ticketIds: [], questionIds: ids(payload.questionId) }
    case 'knowledge.retired':
    case 'rule.proposed':
    case 'rule.decided':
      return none()

    case 'outbound.requested':
      return ofOutbound(payload)
    case 'outbound.delivered':
    case 'outbound.failed': {
      const effect = lookup(world.effects, payload.effectId)
      return effect === undefined ? none() : ofOutbound(effect.request)
    }

    case 'case.opened':
      return { caseIds: ids(payload.caseId), ticketIds: [], questionIds: [] }
    case 'issue.detected':
    case 'issue.resolved':
      return ofIssue(world, payload.issueKey)
    case 'external.message_received':
      return { caseIds: externalMessageTargets(world, payload), ticketIds: ids(payload.relatesTo.ticketId), questionIds: [] }
    case 'external.message_interpreted':
      return casesOnly(interpretedMessageTargets(world, payload.messageId))
    case 'device.event_received':
      return casesOnly(deviceEventTargets(world, payload))
    case 'reservation.upserted':
      return casesOnly(reservationTargets(world, payload))
    case 'stay.changed':
      return casesOnly(stayTargets(world, payload))
    case 'job.updated':
      return casesOnly(jobTargets(world, payload))

    case 'agent.message_sent':
      return { caseIds: ids(payload.caseId), ticketIds: ids(payload.relatesTo?.ticketId), questionIds: [] }
    case 'resolution.check_sent':
      return { caseIds: ids(payload.caseId), ticketIds: ids(...payload.ticketIds), questionIds: [] }

    // Everything else is an event about one case (security.flagged: about at most one). The compiler
    // checks this: a new event type without caseId does not type-check here.
    default:
      return { caseIds: ids(payload.caseId), ticketIds: [], questionIds: [] }
  }
}

export function refsOf(payload: EventPayload, world: WorldState): EventRefs {
  try {
    return collectRefs(payload, world)
  } catch {
    return none()
  }
}
