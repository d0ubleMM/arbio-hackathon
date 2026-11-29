import { cleaningVisitConfirmed, liveCleaningJob, mayDispatchCleaning } from '../live-cleanliness'
import { isoTime } from '@core/contracts'
import type {
  Contractor,
  ContractorChoice,
  CoreDeps,
  Money,
  NewEvent,
  PolicySubject,
  PolicyVerdict,
  QuestionState,
  TicketState,
  TimeWindow,
  WorkRule,
  WorldState,
} from '@core/contracts'
import { contractorPool, earliestContractor, namedContractor, nextWorkingSlot, pickContractor, timeZoneOf, windowInTime } from './contractors'
import { dispatchEvents, primaryCase } from './dispatch-events'
import { byAge, CREW_TEAMS, isFieldWork, RECONCILER } from './keys'
import {
  afterHoursCostQuestion,
  answered,
  authorizesCallOut,
  callOutQuestions,
  choseNextSlot,
  clarifyCleaningWindow,
  externalApprovalQuestion,
  hasOpenQuestion,
  isBuildingSystemWork,
  isNobodyQuestion,
  keyWasAnswered,
  noContractorQuestion,
  pinnedContractorId,
  questionsOfTicket,
  ruleLabels,
} from './questions'
import { newQuoteEnquiry, outstandingQuoteEnquiry } from './quote-enquiry'
import { formatMoney, formatWindow } from './time'
import { BACK_OFFICE_LANGUAGE, say, teamWord } from './texts'

const L = BACK_OFFICE_LANGUAGE

/**
 * Sends open and declined tickets to a contractor, through the policy:
 * - available in time: policy subject dispatch; an external firm needs the back office's approval first;
 * - only after hours, with a call-out fee: policy subject contractor_cost; above the limit the back office
 *   chooses between now with the surcharge and the next working slot at the normal rate;
 * - nobody: one exception question per ticket, with the earliest window as the proposal.
 * Work on the building's own systems, office work and tickets that wait for equipment are not dispatched.
 */

export function dispatchPhase(world: WorldState, deps: CoreDeps): NewEvent[] {
  return Object.values(world.tickets)
    .filter((t) => t.status === 'open' || t.status === 'declined')
    .sort(byAge)
    .flatMap((ticket) => dispatchTicket(world, ticket, deps))
}

export function ruleOf(ticket: TicketState, deps: CoreDeps): WorkRule | undefined {
  return deps.playbooks.byId[ticket.derivedFrom.playbookId]?.work.find((rule) => rule.id === ticket.derivedFrom.workRuleId)
}

function goesToCrew(ticket: TicketState, deps: CoreDeps): boolean {
  if (isBuildingSystemWork(ticket)) return false
  if (CREW_TEAMS.has(ticket.team)) return true
  // Property Management does its desk work itself. A job goes out when one of its crew has the skill, and its
  // field work to its own people on site (contractorPool); with nobody for the building, the team is asked.
  return ticket.team === 'local_ops' && (contractorPool(ticket, deps).length > 0 || isFieldWork(ticket))
}

function waitsForEquipment(world: WorldState, ticket: TicketState, deps: CoreDeps): boolean {
  const rule = ruleOf(ticket, deps)
  if (rule?.blockOnMissingEquipment !== true) return false
  return ticket.brief.missingEquipment.some((key) => !keyWasAnswered(world, ticket, key, deps))
}

/**
 * A contractor whose job card for this ticket could not be delivered is skipped like one who declined;
 * otherwise a failing number would be sent the same job again on every run.
 */
export function withoutUnreachable(world: WorldState, ticket: TicketState): TicketState {
  const failed = Object.values(world.effects)
    .filter((e) => e.status === 'failed' && e.request.content.kind === 'job_card' && e.request.content.ticketId === ticket.id)
    .flatMap((e) => (e.request.to.kind === 'contractor' ? [e.request.to.contractorId] : []))
  return failed.length === 0 ? ticket : { ...ticket, declinedBy: [...new Set([...ticket.declinedBy, ...failed])] }
}

function dispatchTicket(world: WorldState, ticket: TicketState, deps: CoreDeps): NewEvent[] {
  if (!goesToCrew(ticket, deps) || waitsForEquipment(world, ticket, deps)) return []
  if (hasOpenQuestion(world, ticket, ['external_contractor', 'contractor_cost', 'no_contractor'])) return []
  const now = deps.clock.now()
  if (!mayDispatchCleaning(world, ticket, now)) {
    const c = primaryCase(world, ticket)
    const window = ticket.brief.access.window
    if (c && window && cleaningVisitConfirmed(c, ticket) && Date.parse(window.to) <= now.getTime()) return clarifyCleaningWindow(world, ticket, deps)
    return []
  }
  const enquiry = outstandingQuoteEnquiry(world, ticket)
  const sourceQuestionId = enquiry?.request.relatesTo.questionId
  const sourceQuestion = sourceQuestionId === undefined ? undefined : world.questions[sourceQuestionId]
  // A legacy unpinned approval may need a replacement question while the firm is still checking.
  const unpinned = sourceQuestion?.status === 'answered' && sourceQuestion.subject.kind === 'contractor_cost' &&
    sourceQuestion.subject.contractorId === undefined
  if (enquiry && !unpinned) return []
  const visitDecisions = [...questionsOfTicket(world, ticket, 'external_contractor'), ...questionsOfTicket(world, ticket, 'contractor_cost')]
    .filter(q => q.status !== 'withdrawn' && (!ticket.dispatchedAt || q.askedAt >= ticket.dispatchedAt))
  if (visitDecisions.some(q => q.subject.kind === 'external_contractor' && q.subject.quote ||
    q.subject.kind === 'contractor_cost' && q.subject.awaitingOffer)) return []
  // The back office said no: the ticket waits for a person instead of being offered around.
  // Choosing the next working slot is a "no" to the fee only: if that slot is gone, the back office is asked again.
  const costRejected = questionsOfTicket(world, ticket, 'contractor_cost').some((q) => q.status === 'answered' && q.answer?.decision === 'reject' && !choseNextSlot(q))
  if (answered(world, ticket, 'external_contractor', 'reject') !== undefined || costRejected) return []
  const choice = pickContractor(world, withoutUnreachable(world, ticket), deps)
  if (choice.reason === 'available' && choice.contractor !== undefined) return viaDispatchPolicy(world, ticket, choice.contractor, choice.earliest, deps)
  if (liveCleaningJob(ticket) && ticket.brief.access.window) return clarifyCleaningWindow(world, ticket, deps)
  if (choice.contractor?.afterHours?.available === true) return afterHours(world, ticket, choice.contractor, deps)
  return nobody(world, ticket, choice, deps)
}

export function policyVerdict(world: WorldState, ticket: TicketState, subject: PolicySubject, deps: CoreDeps): PolicyVerdict | undefined {
  const c = primaryCase(world, ticket)
  const reservation = c === undefined ? undefined : deps.directory.getReservation(c.reservationId)
  if (c === undefined || reservation === undefined) return undefined
  return deps.policy.evaluate({ subject, case: c, reservation, world, rules: deps.policyRules, now: isoTime(deps.clock.now()) })
}

export function dispatchSubject(ticket: TicketState, contractor: Contractor, deps: CoreDeps): PolicySubject {
  return { kind: 'dispatch', workRuleId: ticket.derivedFrom.workRuleId, actFirst: ruleOf(ticket, deps)?.actFirst ?? false, external: contractor.external }
}

function viaDispatchPolicy(world: WorldState, ticket: TicketState, contractor: Contractor, window: TimeWindow | undefined, deps: CoreDeps): NewEvent[] {
  const verdict = policyVerdict(world, ticket, dispatchSubject(ticket, contractor, deps), deps)
  if (verdict === undefined) return []
  switch (verdict.outcome) {
    case 'allow':
    case 'allow_clipped':
      return dispatchEvents(world, ticket, contractor, deps)
    case 'needs_staff_approval':
      if (approvedFor(world, ticket, 'external_contractor', contractor)) return dispatchEvents(world, ticket, contractor, deps)
      return [externalApprovalQuestion(world, ticket, contractor, window, verdict, deps)]
    case 'needs_guest_verification':
    case 'deny':
      return onceNoContractor(world, ticket, undefined, say('whyPolicyDenied', L, { name: contractor.name, rules: ruleLabels(verdict, deps) }), deps)
  }
}

/** An approval counts for the contractor it named (pinnedContractorId), not for the next one after a decline. */
function approvedFor(world: WorldState, ticket: TicketState, kind: 'external_contractor' | 'contractor_cost', contractor: Contractor): boolean {
  const question = answered(world, ticket, kind, 'approve')
  return question !== undefined && pinnedContractorId(question) === contractor.id
}

function sameMoney(a: Money | undefined, b: Money | undefined): boolean {
  return a !== undefined && b !== undefined && a.amountMinor === b.amountMinor && a.currency === b.currency
}

/** A call-out question approves exactly the contractor and the fee it named. */
export function callOutHolds(question: QuestionState, contractor: Contractor, fee: Money | undefined): boolean {
  return pinnedContractorId(question) === contractor.id && sameMoney(question.amount, fee)
}

/**
 * An answered call-out question that no longer applies, so the back office is asked again: it approved the fee
 * of another contractor or another amount, or it chose the next working slot and that slot was not booked (the
 * contractor has no regular hours left, or the booking did not go out). Choosing the slot never approves the fee.
 */
function callOutAnswerLapsed(question: QuestionState, contractor: Contractor, fee: Money): boolean {
  if (question.status !== 'answered') return false
  return choseNextSlot(question) || (authorizesCallOut(question) && !callOutHolds(question, contractor, fee))
}

/**
 * The back office's approval no longer applies (the contractor it named cannot come, or his fee changed): the
 * ticket says so, nobody else is sent on it, and reconcile asks about the contractor who applies now.
 */
export function approvalLapsed(ticket: TicketState, question: QuestionState, why: string, deps: CoreDeps): NewEvent {
  const id = pinnedContractorId(question)
  const name = (id === undefined ? undefined : deps.directory.getContractor(id)?.name) ?? say('theCraftsman', L)
  const approved = question.amount === undefined ? name : `${name} (${formatMoney(question.amount, L)})`
  return { actor: RECONCILER, payload: { type: 'ticket.updated', ticketId: ticket.id, changes: {}, reason: say('reasonApprovalLapsed', L, { approved, why }) } }
}

function afterHours(world: WorldState, ticket: TicketState, contractor: Contractor, deps: CoreDeps): NewEvent[] {
  const fee = contractor.afterHours?.callOutFee
  if (fee === undefined) return viaDispatchPolicy(world, ticket, contractor, undefined, deps)
  const callOuts = callOutQuestions(world, ticket, deps)
  if (callOuts.some((q) => authorizesCallOut(q) && callOutHolds(q, contractor, fee))) return dispatchEvents(world, ticket, contractor, deps, { callOutFee: fee })
  // Asked once per visit; asked again only when every earlier answer no longer applies.
  if (callOuts.some((q) => !callOutAnswerLapsed(q, contractor, fee))) return []
  const verdict = policyVerdict(world, ticket, { kind: 'contractor_cost', ticketId: ticket.id, amount: fee }, deps)
  if (verdict === undefined) return []
  if (verdict.outcome === 'needs_staff_approval') {
    const slot = nextWorkingSlot(contractor, timeZoneOf(ticket, deps), deps.clock.now().getTime())
    const approval = afterHoursCostQuestion(world, ticket, contractor, fee, slot, verdict, deps)
    // The roster and fee are known, but only the firm can confirm its next visit. Asking costs nothing.
    if (!contractor.external || approval.payload.type !== 'question.asked') return [approval]
    if (approval.payload.subject.kind !== 'contractor_cost') return [approval]
    approval.payload.subject = { ...approval.payload.subject, awaitingOffer: true }
    const enquiry = outstandingQuoteEnquiry(world, ticket)
    if (enquiry?.request.to.kind === 'contractor' && enquiry.request.to.contractorId === contractor.id) return [approval]
    return [newQuoteEnquiry(ticket, contractor.id, approval.payload.questionId, deps, RECONCILER), approval]
  }
  if (verdict.outcome === 'allow' || verdict.outcome === 'allow_clipped') return viaDispatchPolicy(world, ticket, contractor, undefined, deps)
  return onceNoContractor(world, ticket, undefined, say('whyFeeDenied', L, { rules: ruleLabels(verdict, deps) }), deps)
}

function nobody(world: WorldState, ticket: TicketState, choice: ContractorChoice, deps: CoreDeps): NewEvent[] {
  const timeZone = timeZoneOf(ticket, deps)
  const earliest = choice.earliest === undefined ? '' : say('whyEarliest', L, { window: formatWindow(choice.earliest, timeZone, L) })
  const why =
    choice.reason === 'none_for_team'
      ? ticket.skill === undefined
        ? say('whyNoneForTeamAnySkill', L, { team: teamWord(ticket.team, L) })
        : say('whyNoneForTeam', L, { team: teamWord(ticket.team, L), skill: ticket.skill })
      : choice.reason === 'all_declined'
        ? say('whyAllDeclined', L)
        : say('whyNoneInTime', L, { earliest })
  return onceNoContractor(world, ticket, choice.earliest, why, deps)
}

function onceNoContractor(world: WorldState, ticket: TicketState, earliest: TimeWindow | undefined, why: string, deps: CoreDeps): NewEvent[] {
  // Once per ticket. A question about a silent contractor or a passed-back job is another matter and does not count.
  if (questionsOfTicket(world, ticket, 'no_contractor').some((q) => isNobodyQuestion(q, ticket, deps))) return []
  const candidate = earliest && earliestContractor(withoutUnreachable(world, ticket), deps)
  return [noContractorQuestion(world, ticket, earliest, why, deps, undefined, candidate?.contractor.id)]
}

/**
 * Dispatch on the back office's say-so (react to an approval of an external firm): exactly the firm the
 * question named, revalidated now. If it can no longer take the job, or someone else could come in time
 * while it cannot, nobody is sent on this approval and reconcile asks again. Only within working hours: if
 * the approval comes when the firm could only come after hours, nothing is sent here and reconcile asks
 * about the call-out fee, because approving the firm is not approving its surcharge.
 */
export function dispatchApproved(world: WorldState, ticket: TicketState, question: QuestionState, deps: CoreDeps): NewEvent[] {
  if (ticket.status !== 'open' && ticket.status !== 'declined') return []
  const reachable = withoutUnreachable(world, ticket)
  const contractor = namedContractor(reachable, pinnedContractorId(question), deps)
  if (contractor === undefined) return [approvalLapsed(ticket, question, say('lapsedUnavailable', L), deps)]
  if (windowInTime(contractor, reachable, deps) !== undefined) return dispatchEvents(world, ticket, contractor, deps)
  const choice = pickContractor(world, reachable, deps)
  if (choice.reason === 'available') return [approvalLapsed(ticket, question, say('lapsedOther', L), deps)]
  if (choice.contractor?.afterHours?.available === true) return []
  // Nobody before the due time any more: the approved firm still gets its earliest working slot.
  const first = earliestContractor(reachable, deps)
  if (first === undefined || first.contractor.id !== contractor.id) return []
  return dispatchEvents(world, ticket, contractor, deps, { window: first.window, windowReason: say('reasonEarliestAgreed', L) })
}

/**
 * The back office agreed to "book the earliest slot" (no_contractor): the contractor who can come first at the
 * normal rate gets the job with that window. The dispatch rule still applies; the answer counts as the
 * approval of an external firm only when it came from the team that approves external firms.
 */
export function dispatchEarliest(world: WorldState, ticket: TicketState, question: QuestionState, deps: CoreDeps): NewEvent[] {
  if (ticket.status !== 'open' && ticket.status !== 'declined' || question.subject.kind !== 'no_contractor') return []
  const reachable = withoutUnreachable(world, ticket)
  const first = earliestContractor(reachable, deps)
  if (!first) return [noContractorQuestion(world, ticket, undefined, say('lapsedUnavailable', L), deps)]
  const subject = question.subject
  const offered = subject.window
  const sameStart = offered && (offered.from === first.window.from ||
    (offered.from < first.window.from && Date.parse(first.window.from) <= deps.clock.now().getTime()))
  if (subject.contractorId !== first.contractor.id || !sameStart || offered?.to !== first.window.to) {
    const zone = timeZoneOf(ticket, deps)
    const latest = formatWindow(first.window, zone, L)
    const why = offered ? say('reasonEarliestChanged', L, { approved: formatWindow(offered, zone, L), latest }) :
      say('reasonEarliestUnbound', L, { latest })
    return [
      { actor: RECONCILER, payload: { type: 'ticket.updated', ticketId: ticket.id, changes: {}, reason: why } },
      noContractorQuestion(world, ticket, first.window, why, deps, undefined, first.contractor.id),
    ]
  }
  const contractor = first.contractor, answeredBy = question.team
  const verdict = policyVerdict(world, ticket, dispatchSubject(ticket, contractor, deps), deps)
  const allowed =
    verdict !== undefined &&
    (verdict.outcome === 'allow' || verdict.outcome === 'allow_clipped' || (verdict.outcome === 'needs_staff_approval' && (verdict.approverTeam ?? deps.policyRules.contractor.approvalTeam) === answeredBy))
  if (!allowed) return verdict?.outcome === 'needs_staff_approval' ? [externalApprovalQuestion(world, ticket, contractor, first?.window, verdict, deps)] : []
  return dispatchEvents(world, ticket, contractor, deps, { window: first.window, windowReason: say('reasonEarliestAgreed', L) })
}

