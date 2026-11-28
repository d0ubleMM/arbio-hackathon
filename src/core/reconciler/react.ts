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
import { operatingLanguage } from './brief'
import { namedContractor, nextWorkingSlot, pickContractor, timeZoneOf, windowInTime } from './contractors'
import { contractorNote, dispatchEvents, placeLabel } from './dispatch-events'
import { approvalLapsed, callOutHolds, dispatchApproved, dispatchEarliest, policyVerdict, withoutUnreachable } from './dispatch'
import { referralKey, RECONCILER, REFERRAL_RULE_ID } from './keys'
import { costEstimateQuestion, isBuildingSystemWork, isCallOutQuestion, noContractorQuestion, pinnedContractorId, questionsOfTicket } from './questions'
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
  const note = [report.details.cause, report.details.partNeeded, report.details.workDone].filter((s): s is string => s !== undefined && s.trim() !== '').join('; ')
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
  const said = payload.understoodAs.trim() === '' ? payload.answerText.trim() : payload.understoodAs.trim()
  switch (question.subject.kind) {
    case 'external_contractor':
      if (payload.decision === 'approve') return dispatchApproved(world, ticket, question, deps)
      if (payload.decision === 'reject') return [updated(ticket, {}, say('reasonExternalRejected', L, { said }))]
      return []
    case 'contractor_cost':
      return onCostAnswer(world, ticket, question, payload, said, deps)
    case 'no_contractor':
      if (payload.decision === 'approve') return dispatchEarliest(world, ticket, question.team, say('reasonEarliestAgreed', L), deps)
      return [updated(ticket, {}, say('reasonNoContractorAnswer', L, { said }))]
    case 'free':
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
  const option = chosenOption(question, payload)
  const now = option === 'now' ? payload.decision !== 'reject' : option === undefined && payload.decision === 'approve'
  // Exactly the contractor the question named, revalidated now: nobody else is sent on this answer.
  const contractor = namedContractor(reachable, pinnedContractorId(question), deps)
  if (contractor === undefined) {
    if (pickContractor(world, reachable, deps).contractor === undefined) return [updated(ticket, {}, say('reasonCallOutNobody', L, { said }))]
    return option === 'next' || now ? [approvalLapsed(ticket, question, say('lapsedUnavailable', L), deps)] : [updated(ticket, {}, say('reasonCallOutRejected', L, { said }))]
  }
  if (option === 'next') {
    const slot = nextWorkingSlot(contractor, timeZoneOf(ticket, deps), deps.clock.now().getTime())
    if (slot !== undefined) {
      return dispatchEvents(world, ticket, contractor, deps, { window: slot, windowReason: say('reasonNextSlotChosen', L, { said }) })
    }
  }
  if (!now) return [updated(ticket, {}, say('reasonCallOutRejected', L, { said }))]
  // Within his hours by now: he comes at the normal rate. Otherwise only at the fee the question named.
  if (windowInTime(contractor, reachable, deps) !== undefined) return dispatchEvents(world, ticket, contractor, deps)
  const fee = contractor.afterHours?.available === true ? contractor.afterHours.callOutFee : undefined
  if (!callOutHolds(question, contractor, fee)) {
    const why = fee === undefined ? say('lapsedNoCallOut', L) : say('lapsedFee', L, { fee: formatMoney(fee, L) })
    return [approvalLapsed(ticket, question, why, deps)]
  }
  return dispatchEvents(world, ticket, contractor, deps, { callOutFee: fee })
}

const NEXT_SLOT_WORDS = ['next working slot', 'normal rate', 'regular rate', 'next slot', 'monday', 'montag', 'regulär', 'normalen tarif', 'nächsten werktag', 'nächster regulärer termin']
const NOW_WORDS = /\b(now|right away|immediately|today|tonight|surcharge|call-out fee)\b|sofort|jetzt|heute|zuschlag|anfahrtspauschale/

/**
 * Which option of the after-hours question the answer picked. The option the staff member tapped (value) or
 * restated word for word counts first. Free words count only for an approval, and only when they name the
 * next slot without also naming "now": "now, do not wait until Monday" is the surcharge, not Monday, and a
 * rejection that mentions Monday books nobody.
 */
function chosenOption(question: QuestionState, payload: PayloadOf<'question.answered'>): 'now' | 'next' | undefined {
  const [nowLabel, nextLabel] = (question.options ?? []).map((o) => o.trim().toLowerCase())
  const said = [payload.value, payload.understoodAs, payload.answerText].filter((s): s is string => typeof s === 'string').map((s) => s.trim().toLowerCase())
  const hasNext = question.options !== undefined && question.options.length === 2 && nextLabel !== undefined && !nextLabel.startsWith('reject') && nextLabel !== 'ablehnen'
  if (hasNext && said.includes(nextLabel)) return 'next'
  if (nowLabel !== undefined && said.includes(nowLabel)) return 'now'
  if (payload.decision !== 'approve' || !hasNext) return undefined
  const text = said.join(' ')
  return NEXT_SLOT_WORDS.some((word) => text.includes(word)) && !NOW_WORDS.test(text) ? 'next' : undefined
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

