import type {
  CoreDeps,
  EventEnvelope,
  NewEvent,
  PayloadOf,
  QuestionState,
  TicketState,
  TicketWorkReported,
  WorldState,
} from '@core/contracts'
import { operatingLanguage, ticketCleaner } from './brief'
import { namedContractor, nextWorkingSlot, pickContractor, timeZoneOf, windowInTime } from './contractors'
import { contractorNote, dispatchEvents, placeLabel } from './dispatch-events'
import { approveContractorQuote, receiveContractorQuote, currentContractorQuote } from './contractor-quotes'
import { approvalLapsed, callOutHolds, dispatchApproved, dispatchEarliest, policyVerdict, withoutUnreachable } from './dispatch'
import { referralKey, RECONCILER, REFERRAL_RULE_ID } from './keys'
import { chosenOption, costEstimateQuestion, isBuildingSystemWork, isCallOutQuestion, isOnCallAlert, noContractorQuestion, pinnedContractorId, questionsOfTicket } from './questions'
import { BACK_OFFICE_LANGUAGE, say, shortTitle } from './texts'
import { formatMoney } from './time'

const L = BACK_OFFICE_LANGUAGE

/**
 * What the reconciler does once per stored event: craftsmen's reports, the guest's "it still does not
 * work", and the back office's answers to the questions it asked. Every event it reacts to is already part
 * of `world`. causedBy links the answer to the event that caused it.
 */
export function react(world: WorldState, event: EventEnvelope, deps: CoreDeps): NewEvent[] {
  const events = reactTo(world, event, deps)
  return events.map((e) => ({ ...e, causedBy: event.id }))
}

function reactTo(world: WorldState, event: EventEnvelope, deps: CoreDeps): NewEvent[] {
  const payload = event.payload
  switch (payload.type) {
    case 'external.message_interpreted':
      return receiveContractorQuote(world, payload, deps)
    case 'ticket.work_reported':
      return onWorkReported(world, payload, deps)
    case 'resolution.reported':
      return payload.worked ? [] : reopenDoneTickets(world, payload, deps)
    case 'question.answered':
      return onAnswer(world, payload, deps)
    default:
      return []
  }
}

// ---------------------------------------------------------------------------------------------------
// Craftsmen's reports
// ---------------------------------------------------------------------------------------------------

function onWorkReported(world: WorldState, report: TicketWorkReported, deps: CoreDeps): NewEvent[] {
  const ticket = world.tickets[report.ticketId]
  if (ticket === undefined) return []
  const events: NewEvent[] = []
  if (report.outcome === 'wrong_team') events.push(...referToOtherTeam(world, ticket, report, deps))
  if (report.outcome === 'no_access' && report.details.followUpWindow === undefined && ticket.window !== undefined) {
    events.push(updated(ticket, { window: null }, say('reasonNoAccess', L)))
  }
  if (report.details.costEstimate !== undefined) events.push(...onCostEstimate(world, ticket, report, deps))
  return events
}

function referToOtherTeam(world: WorldState, ticket: TicketState, report: TicketWorkReported, deps: CoreDeps): NewEvent[] {
  const otherTeam = report.details.otherTeam
  const name = deps.directory.getContractor(report.contractorId)?.name ?? say('theCraftsman', L)
  if (otherTeam === undefined || otherTeam === ticket.team) {
    if (questionsOfTicket(world, ticket, 'no_contractor').some((q) => q.status === 'open')) return []
    const why = say('qReferralWhy', L, { name })
    return [noContractorQuestion(world, ticket, undefined, why, deps, say('qReferralText', L, { name, place: placeLabel(world, ticket, deps) }))]
  }
  const language = operatingLanguage(ticket.scope, deps)
  return [
    { actor: RECONCILER, payload: { type: 'ticket.closed', ticketId: ticket.id, reason: 'superseded' } },
    {
      actor: RECONCILER,
      payload: {
        type: 'ticket.created',
        ticketId: deps.ids.next('ticket'),
        caseIds: [...ticket.caseIds],
        scope: ticket.scope,
        team: otherTeam,
        category: ticket.category,
        title: say('referredTitle', language, { name, title: ticket.title }),
        guestLabel: ticket.guestLabel,
        priority: ticket.priority,
        ...(ticket.dueBy === undefined ? {} : { dueBy: ticket.dueBy }),
        needsAccess: ticket.needsAccess,
        brief: ticket.brief,
        derivedFrom: { ...ticket.derivedFrom, workRuleId: REFERRAL_RULE_ID },
        dedupeKey: referralKey(ticket.dedupeKey, otherTeam),
      },
    },
  ]
}

function onCostEstimate(world: WorldState, ticket: TicketState, report: TicketWorkReported, deps: CoreDeps): NewEvent[] {
  const amount = report.details.costEstimate
  if (amount === undefined) return []
  const verdict = policyVerdict(world, ticket, { kind: 'contractor_cost', ticketId: ticket.id, amount }, deps)
  if (verdict?.outcome !== 'needs_staff_approval') return []
  // What the craftsman wrote is free text: each part passes the cleaner before it is quoted in the question.
  const clean = ticketCleaner(world, ticket, deps, L)
  const note = [report.details.cause, report.details.partNeeded, report.details.workDone]
    .filter((s): s is string => s !== undefined && s.trim() !== '')
    .map(clean)
    .join('; ')
  return [costEstimateQuestion(world, ticket, deps.directory.getContractor(report.contractorId), amount, note.slice(0, 300), verdict, deps)]
}

function reopenDoneTickets(world: WorldState, payload: PayloadOf<'resolution.reported'>, deps: CoreDeps): NewEvent[] {
  return deps.state
    .ticketsOfCase(world, payload.caseId)
    .filter((t) => t.status === 'done_unconfirmed')
    .map((t) => ({
      actor: RECONCILER,
      payload: { type: 'ticket.reopened', ticketId: t.id, reason: say('reasonReopened', L) },
    }))
}

// ---------------------------------------------------------------------------------------------------
// Back-office answers
// ---------------------------------------------------------------------------------------------------

function onAnswer(world: WorldState, payload: PayloadOf<'question.answered'>, deps: CoreDeps): NewEvent[] {
  const question = world.questions[payload.questionId]
  const ticket = question?.ticketId === undefined ? undefined : world.tickets[question.ticketId]
  if (question === undefined || ticket === undefined || ticket.status === 'closed') return []
  // The reducer ignores answers to withdrawn questions and later answers to an already answered question.
  if (question.status !== 'answered' || question.answer?.staffId !== payload.staffId || question.answer.answerText !== payload.answerText ||
      question.answer.decision !== payload.decision) return []
  const quote = currentContractorQuote(world, ticket)
  if (quote && (question.subject.kind === 'external_contractor' || question.subject.kind === 'no_contractor' || isCallOutQuestion(question, ticket, deps))) {
    return quote.id === question.id ? approveContractorQuote(world, ticket, question, payload, deps) : []
  }
  if (question.subject.kind === 'contractor_cost' && question.subject.awaitingOffer) {
    return [updated(ticket, {}, 'Rückmeldung aus dem Backoffice erfasst. Ein konkretes Angebot des Betriebs steht noch aus.')]
  }
  // The answer is quoted in the ticket's timeline: free text, so it passes the cleaner first.
  const said = ticketCleaner(world, ticket, deps, L)(payload.understoodAs.trim() === '' ? payload.answerText.trim() : payload.understoodAs.trim())
  switch (question.subject.kind) {
    case 'external_contractor':
      if (payload.decision === 'approve') return dispatchApproved(world, ticket, question, deps)
      if (payload.decision === 'reject') return [updated(ticket, {}, say('reasonExternalRejected', L, { said }))]
      return []
    case 'contractor_cost':
      return onCostAnswer(world, ticket, question, payload, said, deps)
    case 'no_contractor':
      if (payload.decision === 'approve') return dispatchEarliest(world, ticket, question, deps)
      return [updated(ticket, {}, say('reasonNoContractorAnswer', L, { said }))]
    case 'free':
      if (isOnCallAlert(question, ticket, deps)) return [updated(ticket, {}, say('reasonOnCallCalled', L, { said }))]
      return isBuildingSystemWork(ticket) ? [updated(ticket, {}, say('reasonBuildingCall', L, { said }))] : []
    default:
      return []
  }
}

function onCostAnswer(
  world: WorldState,
  ticket: TicketState,
  question: QuestionState,
  payload: PayloadOf<'question.answered'>,
  said: string,
  deps: CoreDeps,
): NewEvent[] {
  // Either about an after-hours call-out (only while nobody holds the job) or about a craftsman's estimate.
  if (!isCallOutQuestion(question, ticket, deps) || (ticket.status !== 'open' && ticket.status !== 'declined')) return estimateAnswered(world, ticket, payload, said, deps)
  const reachable = withoutUnreachable(world, ticket)
  // The answer authorizes the option it chose and nothing else: "now" the call-out fee, "next" the regular slot.
  const option = chosenOption(question, payload)
  // Exactly the contractor the question named, revalidated now: nobody else is sent on this answer.
  const contractor = namedContractor(reachable, pinnedContractorId(question), deps)
  if (contractor === undefined) {
    if (pickContractor(world, reachable, deps).contractor === undefined) return [updated(ticket, {}, say('reasonCallOutNobody', L, { said }))]
    return option === undefined ? [updated(ticket, {}, say('reasonCallOutRejected', L, { said }))] : [approvalLapsed(ticket, question, say('lapsedUnavailable', L), deps)]
  }
  if (option === 'next') {
    const slot = nextWorkingSlot(contractor, timeZoneOf(ticket, deps), deps.clock.now().getTime())
    if (slot !== undefined) {
      return dispatchEvents(world, ticket, contractor, deps, { window: slot, windowReason: say('reasonNextSlotChosen', L, { said }) })
    }
    // The regular slot is gone: choosing it never approves the call-out fee. Nobody is sent; reconcile asks again.
    return [updated(ticket, {}, say('reasonNextSlotGone', L, { name: contractor.name, said }))]
  }
  if (option === undefined) return [updated(ticket, {}, say('reasonCallOutRejected', L, { said }))]
  // Within his hours by now: he comes at the normal rate. Otherwise only at the fee the question named.
  if (windowInTime(contractor, reachable, deps) !== undefined) return dispatchEvents(world, ticket, contractor, deps)
  const fee = contractor.afterHours?.available === true ? contractor.afterHours.callOutFee : undefined
  if (!callOutHolds(question, contractor, fee)) {
    const why = fee === undefined ? say('lapsedNoCallOut', L) : say('lapsedFee', L, { fee: formatMoney(fee, L) })
    return [approvalLapsed(ticket, question, why, deps)]
  }
  return dispatchEvents(world, ticket, contractor, deps, { callOutFee: fee })
}

function estimateAnswered(world: WorldState, ticket: TicketState, payload: PayloadOf<'question.answered'>, said: string, deps: CoreDeps): NewEvent[] {
  if (payload.decision === undefined) return []
  const language = operatingLanguage(ticket.scope, deps)
  const approved = payload.decision === 'approve'
  const events: NewEvent[] = [updated(ticket, {}, say(approved ? 'reasonEstimateApproved' : 'reasonEstimateRejected', L, { said }))]
  if (ticket.contractorId !== undefined) {
    const text = say(approved ? 'costApproved' : 'costRejected', language, { title: shortTitle(ticket.title) })
    events.push(contractorNote(world, ticket, ticket.contractorId, text, deps))
  }
  return events
}

function updated(ticket: TicketState, changes: PayloadOf<'ticket.updated'>['changes'], reason: string): NewEvent {
  return { actor: RECONCILER, payload: { type: 'ticket.updated', ticketId: ticket.id, changes, reason } }
}

