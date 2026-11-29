import { liveCleaningJob, mayDispatchCleaning, mayScheduleCleaning } from '../live-cleanliness'
import type {
  CaseId,
  CaseState,
  Contractor,
  ContractorId,
  CoreDeps,
  LanguageTag,
  Money,
  NewEvent,
  OutboundContent,
  TicketState,
  TimeWindow,
  WorldState,
} from '@core/contracts'
import { accessLine, isMarkedConfirmed, operatingLanguage, ticketCleaner, type Cleaner } from './brief'
import { timeZoneOf, windowInTime } from './contractors'
import { clarifyCleaningWindow, withdrawCleaningWindowQuestions } from './questions'
import { RECONCILER, unique, unitOf } from './keys'
import { BACK_OFFICE_LANGUAGE, priorityWord, say, shortTitle, undash } from './texts'
import { formatLocal, formatMoney, formatWindow } from './time'

/**
 * The events that reach a craftsman: job cards, reminders and cancellations. Recipients are contractor ids;
 * the phone number is resolved only at delivery. Job cards carry the brief and the address of the flat,
 * never the guest's name or contact data, and remind the craftsman not to promise dates or money.
 */

const ACTIVE_JOB: ReadonlySet<TicketState['status']> = new Set(['dispatching', 'dispatched', 'accepted', 'scheduled', 'awaiting_follow_up'])

/** The case a ticket is mainly about: its first unresolved case, else its first case. */
export function primaryCase(world: WorldState, ticket: TicketState): CaseState | undefined {
  const linked = ticket.caseIds.map((id) => world.cases[id]).filter((c): c is CaseState => c !== undefined)
  return linked.find((c) => c.status !== 'resolved') ?? linked[0]
}

/** "Lindenhof Loft 31" for a flat, the building name for a building ticket. */
export function placeLabel(world: WorldState, ticket: TicketState, deps: Pick<CoreDeps, 'directory'>): string {
  const unitId = unitOf(ticket.scope) ?? primaryCase(world, ticket)?.unitId
  const building = deps.directory.getBuilding(ticket.scope.buildingId)
  if (ticket.scope.level === 'building') return building?.name ?? ticket.scope.buildingId
  const unit = unitId === undefined ? undefined : deps.directory.getUnit(unitId)
  return unit?.label ?? building?.name ?? ticket.scope.buildingId
}

function bullet(lines: readonly string[]): string[] {
  return lines.map((line) => `- ${line}`)
}

/** The spots the guest confirmed, named on the card so that the craftsman knows where to look first. */
function confirmedSpotsLine(brief: TicketState['brief'], language: LanguageTag, clean: Cleaner): string[] {
  const mark = say('confirmedMark', language)
  const spots = brief.evidence.filter((e) => isMarkedConfirmed(e.label, language)).map((e) => clean(e.label.slice(0, -mark.length)))
  return spots.length === 0 ? [] : [say('jobConfirmedSpots', language, { spots: unique(spots).join('; ') })]
}

function capitalized(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`
}

/**
 * callOutFee: the after-hours call-out fee the back office approved for this visit. The brief's free text
 * (problem lines, tried steps, marked spots) passes the cleaner once more here, so that a brief stored before a
 * cleaning rule existed never goes out as it was written.
 */
export function jobCardText(world: WorldState, ticket: TicketState, deps: CoreDeps, window?: TimeWindow, callOutFee?: Money): string {
  const language = operatingLanguage(ticket.scope, deps)
  const timeZone = timeZoneOf(ticket, deps)
  const building = deps.directory.getBuilding(ticket.scope.buildingId)
  const unitId = unitOf(ticket.scope) ?? primaryCase(world, ticket)?.unitId
  const unit = unitId === undefined ? undefined : deps.directory.getUnit(unitId)
  const address = building === undefined ? '' : `${building.address.street}, ${building.address.postalCode} ${building.address.city}`
  const brief = ticket.brief
  const clean = ticketCleaner(world, ticket, deps, language)
  const outcome = (o: TicketState['brief']['tried'][number]['outcome']): string =>
    say(o === 'worked' ? 'outcomeWorked' : o === 'did_not_work' ? 'outcomeDidNotWork' : 'outcomeUnclear', language)
  const visit = window ?? ticket.window
  const lines = [
    say('jobHeader', language, { priority: priorityWord(ticket.priority, language) }),
    undash(ticket.title),
    say('jobPlace', language, { unit: placeLabel(world, ticket, deps), address }),
    ...(unit?.floor === undefined || ticket.scope.level === 'building' ? [] : [say('jobFloor', language, { floor: unit.floor })]),
    ...(ticket.dueBy === undefined ? [] : [say('jobDue', language, { due: formatLocal(ticket.dueBy, timeZone, language) })]),
    ...(visit === undefined ? [] : [say('jobWindow', language, { window: formatWindow(visit, timeZone, language) })]),
    ...(brief.problem.length === 0 ? [] : [say('jobProblem', language), ...bullet(brief.problem.map(clean))]),
    ...(brief.tried.length === 0 ? [] : [say('jobTried', language), ...bullet(brief.tried.map((t) => `${capitalized(outcome(t.outcome))}: ${clean(t.step)}`))]),
    ...(brief.equipment.length === 0 ? [] : [say('jobEquipment', language), ...bullet(brief.equipment.map((e) => `${e.label}: ${e.value}`))]),
    ...(brief.missingEquipment.length === 0 ? [] : [say('jobMissing', language, { keys: brief.missingEquipment.join(', ') })]),
    ...(brief.evidence.length === 0 ? [] : [say('jobPictures', language, { count: unique(brief.evidence.map((e) => e.mediaId)).length })]),
    ...confirmedSpotsLine(brief, language, clean),
    ...(ticket.needsAccess ? [say('jobAccess', language, { access: accessLine(brief.access, timeZone, language) })] : []),
    ...(brief.likelyParts.length === 0 ? [] : [say('jobParts', language, { parts: brief.likelyParts.join(', ') })]),
    ...(callOutFee === undefined ? [] : [say('jobCallOutApproved', language, { fee: formatMoney(callOutFee, language) })]),
    say('jobReply', language),
    say('jobNoPromises', language),
  ]
  return lines.join('\n')
}

function outbound(contractorId: ContractorId, content: OutboundContent, ticket: TicketState, caseId: CaseId | undefined, deps: CoreDeps): NewEvent {
  return {
    actor: RECONCILER,
    payload: {
      type: 'outbound.requested',
      effectId: deps.ids.next('effect'),
      to: { kind: 'contractor', contractorId },
      channel: 'web',
      content,
      relatesTo: { ticketId: ticket.id, ...(caseId === undefined ? {} : { caseId }) },
    },
  }
}

/**
 * ticket.dispatch_requested and the job card for one contractor. With a window (the slot the back office
 * chose), the ticket gets that window first, with the reason. With a call-out fee (approved after hours),
 * the job card names the approved amount.
 */
export function dispatchEvents(
  world: WorldState,
  ticket: TicketState,
  contractor: Contractor,
  deps: CoreDeps,
  options: { window?: TimeWindow; windowReason?: string; callOutFee?: Money; quoteTerms?: string } = {},
): NewEvent[] {
  const now = deps.clock.now()
  if (!mayDispatchCleaning(world, ticket, now)) return []
  let window = options.window
  const guest = liveCleaningJob(ticket) && ticket.brief.access.window
  if (guest) {
    // An explicit offer is a commitment. Only a contractor's general working hours may be clipped.
    window ??= ticket.window ?? windowInTime(contractor, ticket, deps)
    if (!window) return clarifyCleaningWindow(world, ticket, deps)
  }
  if (window && !mayScheduleCleaning(world, ticket, now, window)) return clarifyCleaningWindow(world, ticket, deps)
  const language = operatingLanguage(ticket.scope, deps)
  const events: NewEvent[] = liveCleaningJob(ticket) ? withdrawCleaningWindowQuestions(world, ticket, deps) : []
  if (window !== undefined) {
    events.push({
      actor: RECONCILER,
      payload: { type: 'ticket.updated', ticketId: ticket.id, changes: { window }, reason: options.windowReason ?? say('reasonWindowChosen', BACK_OFFICE_LANGUAGE) },
    })
  }
  const effectId = deps.ids.next('effect')
  const caseId = primaryCase(world, ticket)?.id
  events.push({ actor: RECONCILER, payload: { type: 'ticket.dispatch_requested', ticketId: ticket.id, contractorId: contractor.id, effectId } })
  events.push({
    actor: RECONCILER,
    payload: {
      type: 'outbound.requested',
      effectId,
      to: { kind: 'contractor', contractorId: contractor.id },
      channel: 'web',
      content: {
        kind: 'job_card',
        ticketId: ticket.id,
        text: [jobCardText(world, ticket, deps, window, options.callOutFee), options.quoteTerms].filter(Boolean).join('\n'),
        mediaIds: unique(ticket.brief.evidence.map((e) => e.mediaId)),
        quickReplies: [
          { id: `accept:${ticket.id}`, label: say('accept', language) },
          { id: `decline:${ticket.id}`, label: say('decline', language) },
        ],
      },
      relatesTo: { ticketId: ticket.id, ...(caseId === undefined ? {} : { caseId }) },
    },
  })
  return events
}

/** Tells the craftsman who holds the job that it is no longer needed. */
export function cancelJob(world: WorldState, ticket: TicketState, deps: CoreDeps, kind: 'jobCancelled' | 'jobMerged' = 'jobCancelled'): NewEvent[] {
  if (ticket.contractorId === undefined || !ACTIVE_JOB.has(ticket.status)) return []
  const language = operatingLanguage(ticket.scope, deps)
  const text = say(kind, language, { title: shortTitle(ticket.title), unit: placeLabel(world, ticket, deps) })
  return [outbound(ticket.contractorId, { kind: 'text', text }, ticket, primaryCase(world, ticket)?.id, deps)]
}

/**
 * The guest took back the consent to enter while a craftsman holds the job: he is told at once, because the
 * job card he already has still says he may go in.
 */
export function entryWithdrawnNote(world: WorldState, ticket: TicketState, nextAccess: TicketState['brief']['access'], deps: CoreDeps): NewEvent[] {
  if (ticket.contractorId === undefined || !ACTIVE_JOB.has(ticket.status)) return []
  if (ticket.brief.access.mode !== 'entry_consented' || nextAccess.mode === 'entry_consented') return []
  const text = say('entryWithdrawn', operatingLanguage(ticket.scope, deps), { title: shortTitle(ticket.title), unit: placeLabel(world, ticket, deps) })
  return [outbound(ticket.contractorId, { kind: 'text', text }, ticket, primaryCase(world, ticket)?.id, deps)]
}

/** ticket.reminder_sent with its reminder message. */
export function reminderEvents(world: WorldState, ticket: TicketState, contractorId: ContractorId, text: string, deps: CoreDeps): NewEvent[] {
  const message = outbound(contractorId, { kind: 'reminder', ticketId: ticket.id, text }, ticket, primaryCase(world, ticket)?.id, deps)
  const effectId = message.payload.type === 'outbound.requested' ? message.payload.effectId : deps.ids.next('effect')
  return [
    { actor: RECONCILER, payload: { type: 'ticket.reminder_sent', ticketId: ticket.id, contractorId, attempt: ticket.remindersSent + 1, effectId } },
    message,
  ]
}

/** A plain message to the craftsman about the ticket (cost approved, please stop). */
export function contractorNote(world: WorldState, ticket: TicketState, contractorId: ContractorId, text: string, deps: CoreDeps): NewEvent {
  return outbound(contractorId, { kind: 'text', text }, ticket, primaryCase(world, ticket)?.id, deps)
}
