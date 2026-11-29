import type {
  CoreDeps,
  EventEnvelope,
  NewEvent,
  PayloadOf,
  QuestionState,
  Team,
  TicketState,
  TicketWorkReported,
  WorldState,
} from '@core/contracts'
import { operatingLanguage, ticketCleaner } from './brief'
import { namedContractor, nextWorkingSlot, pickContractor, timeZoneOf, windowInTime } from './contractors'
import { contractorNote, dispatchEvents } from './dispatch-events'
import { approveContractorQuote, isQuoteQuestion, receiveContractorQuote, currentContractorQuote } from './contractor-quotes'
import { approvalLapsed, callOutHolds, dispatchApproved, dispatchEarliest, policyVerdict, withoutUnreachable } from './dispatch'
import { referralKey, RECONCILER, REFERRAL_RULE_ID } from './keys'
import {
  chosenOption,
  costEstimateQuestion,
  isBuildingSystemWork,
  isCallOutQuestion,
  isOnCallAlert,
  isNobodyQuestion,
  isReferralQuestion,
  pinnedContractorId,
  questionsOfTicket,
  referralQuestion,
  referralTeams,
  refusedEstimateQuestion,
} from './questions'
import { awaitsQuote, latestQuoteEnquiry, newQuoteEnquiry, quoteEnquiryTarget } from './quote-enquiry'
import { isSilentQuestion, onSilentAnswer } from './reassign'
import { BACK_OFFICE_LANGUAGE, say, shortTitle, teamName } from './texts'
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
    case 'question.quote_requested': {
      const question = world.questions[payload.questionId]
      if (event.actor.kind !== 'staff' || event.actor.staffId !== payload.staffId || question?.status !== 'open') return []
      const target = quoteEnquiryTarget(world, question, deps.directory, deps.clock.now().getTime())
      return target && !target.outstanding
        ? [newQuoteEnquiry(target.ticket, target.contractorId, question.id, deps, RECONCILER)] : []
    }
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
    return [referralQuestion(world, ticket, name, deps)]
  }
  return referTo(ticket, otherTeam, name, deps)
}

/** The job goes to another team: the old ticket is superseded by one for that team, with the same brief. */
function referTo(ticket: TicketState, otherTeam: Team, name: string, deps: CoreDeps): NewEvent[] {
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
  // Within what the assistant may approve: nothing to ask.
  if (verdict?.outcome === 'allow' || verdict?.outcome === 'allow_clipped') return []
  // One question per estimate: a report that repeats an amount already put to the back office asks nothing new.
  const asked = questionsOfTicket(world, ticket, 'contractor_cost').some(
    (q) => q.status === 'open' && !isCallOutQuestion(q, ticket, deps) && q.amount?.amountMinor === amount.amountMinor && q.amount.currency === amount.currency,
  )
  if (asked) return []
  // What the craftsman wrote is free text: each part passes the cleaner before it is quoted in the question.
  const clean = ticketCleaner(world, ticket, deps, L)
  const note = [report.details.cause, report.details.partNeeded, report.details.workDone]
    .filter((s): s is string => s !== undefined && s.trim() !== '')
    .map(clean)
    .join('; ')
    .slice(0, 300)
  const contractor = deps.directory.getContractor(report.contractorId)
  // No rule could be checked (a job without a guest case), or the rules refuse the cost: a person decides, and
  // the cost never disappears without a question.
  if (verdict === undefined || verdict.outcome === 'needs_staff_approval') return [costEstimateQuestion(world, ticket, contractor, amount, note, verdict, deps)]
  return [refusedEstimateQuestion(world, ticket, contractor, amount, note, verdict, deps)]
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
  if (question.subject.kind === 'external_contractor' && question.subject.quote) {
    if (quote?.id !== question.id) return []
    const enquiry = latestQuoteEnquiry(world, ticket)
    const source = enquiry?.id === question.subject.quote.enquiryEffectId
    if (payload.decision === 'reject' && (source || enquiry?.request.relatesTo.questionId === question.id)) {
      const explanation = ticketCleaner(world, ticket, deps, L)(payload.understoodAs.trim() || payload.answerText.trim())
      return [updated(ticket, {}, say('reasonExternalRejected', L, { said: explanation }))]
    }
    return source ? approveContractorQuote(world, ticket, question, payload, deps) : []
  }
  if (quote && (question.subject.kind === 'external_contractor' ||
      isNobodyQuestion(question, ticket, deps) || isCallOutQuestion(question, ticket, deps))) return []
  if (awaitsQuote(world, question, deps.directory, deps.clock.now().getTime())) {
    return [updated(ticket, {}, payload.decision === 'reject'
      ? 'Das Backoffice hat die Beauftragung abgelehnt.'
      : 'Rückmeldung aus dem Backoffice erfasst. Ein konkretes Angebot des Betriebs steht noch aus.')]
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
      if (isSilentQuestion(question, ticket, deps)) return onSilentAnswer(world, ticket, question, payload, said, deps)
      if (isReferralQuestion(question, ticket, deps)) return onReferralAnswer(ticket, payload, said, deps)
      if (payload.decision === 'approve') return dispatchEarliest(world, ticket, question, deps)
      // "I take this on myself": the ticket shows that a person of the team is on it.
      if (saidExactly(payload, say('optTakeMyself', L)) && (ticket.status === 'open' || ticket.status === 'declined')) {
        return [updated(ticket, { deskProgress: 'working' }, say('reasonTakenByOffice', L, { said }))]
      }
      return [updated(ticket, {}, say('reasonNoContractorAnswer', L, { said }))]
    case 'free':
      if (isOnCallAlert(question, ticket, deps)) return [updated(ticket, {}, say('reasonOnCallCalled', L, { said }))]
      if (isBuildingSystemWork(ticket)) return [updated(ticket, {}, say('reasonBuildingCall', L, { said }))]
      // The "please take over the approval" question after a contractor's offer: the answer is kept on the ticket.
      return isQuoteQuestion(question) ? [updated(ticket, {}, say('reasonOfficeAnswer', L, { said }))] : []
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
  if (!isCallOutQuestion(question, ticket, deps) || (ticket.status !== 'open' && ticket.status !== 'declined')) return estimateAnswered(world, ticket, question, payload, said, deps)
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

/** The answer is exactly this tap option (tapped, or restated word for word). */
function saidExactly(payload: PayloadOf<'question.answered'>, option: string): boolean {
  const wanted = option.trim().toLowerCase()
  return [payload.value, payload.understoodAs, payload.answerText].some((s) => typeof s === 'string' && s.trim().toLowerCase() === wanted)
}

/** "Which team should take the job?": a tapped or named team gets it, anything else stays a note for a person. */
function onReferralAnswer(ticket: TicketState, payload: PayloadOf<'question.answered'>, said: string, deps: CoreDeps): NewEvent[] {
  const chosen = referralTeams(ticket).filter((team) => saidExactly(payload, teamName(team, L)))
  const team = chosen.length === 1 ? chosen[0] : undefined
  if (team === undefined || (ticket.status !== 'open' && ticket.status !== 'declined')) return [updated(ticket, {}, say('reasonNoContractorAnswer', L, { said }))]
  const from = ticket.reports.findLast((r) => r.outcome === 'wrong_team')?.contractorId
  const name = (from === undefined ? undefined : deps.directory.getContractor(from)?.name) ?? say('theCraftsman', L)
  return [updated(ticket, {}, say('reasonReferredByOffice', L, { team: teamName(team, L), said })), ...referTo(ticket, team, name, deps)]
}

function estimateAnswered(world: WorldState, ticket: TicketState, question: QuestionState, payload: PayloadOf<'question.answered'>, said: string, deps: CoreDeps): NewEvent[] {
  // A cost the rules refuse (kind exception) is never approved by an answer: "Ablehnen" stops the craftsman,
  // anything else is a note for the person who sorts it out.
  if (question.kind === 'exception') {
    const stop = payload.decision === 'reject' || saidExactly(payload, say('optReject', L))
    const events: NewEvent[] = [updated(ticket, {}, say(stop ? 'reasonEstimateRejected' : 'reasonOfficeAnswer', L, { said }))]
    if (stop && ticket.contractorId !== undefined) {
      events.push(contractorNote(world, ticket, ticket.contractorId, say('costRejected', operatingLanguage(ticket.scope, deps), { title: shortTitle(ticket.title) }), deps))
    }
    return events
  }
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

