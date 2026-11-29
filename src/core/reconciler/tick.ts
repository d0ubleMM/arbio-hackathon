import type { CaseState, CoreDeps, NewEvent, TicketState, TranscriptEntry, WorldState } from '@core/contracts'
import { isGuestTurn } from '../guest-turns'
import { pick } from '@shared/i18n'
import { timeZoneOf } from './contractors'
import { placeLabel, reminderEvents } from './dispatch-events'
import { byAge, isOpenTicket, RECONCILER } from './keys'
import { questionsOfTicket } from './questions'
import { silentContractorQuestion } from './reassign'
import { operatingLanguage } from './brief'
import { say, shortTitle, undash } from './texts'
import { formatClock, formatWindow, HOUR_MS, localMinutes, localTimeOnSameDay, MINUTE_MS, nextLocalClock, sameLocalDay, toMs } from './time'

/**
 * Time-based work, idempotent: everything it sends is visible in the world afterwards (effects, questions,
 * transcript), and that is what it checks before sending again.
 * - A job not accepted after reminderAfterMinutes: one reminder.
 * - Not accepted after escalateAfterMinutes, or once the priority's response target has passed (and the
 *   reminder went out): one question to Property Management.
 * - A visit window that ended more than 30 minutes ago without a report: one status reminder.
 * - Open building emergencies (HOW_WE_WORK #11): a status message to each guest who is in the flat, when the
 *   ticket changed or when the time the last message promised has come (see guestUpdates).
 */

const STATUS_REMINDER_AFTER_MS = 30 * MINUTE_MS
/** HOW_WE_WORK #11: at least every 30 minutes while the emergency lasts. */
const GUEST_UPDATE_EVERY_MS = 30 * MINUTE_MS
/** No regular update between these local times; the guest is assumed to sleep. */
const QUIET_FROM = '22:00'
const QUIET_UNTIL = '07:00'
/** A guest who wrote within this time is awake: regular updates go on, also at night. */
const AWAKE_MS = HOUR_MS
/** A promised time that passed less than this ago is still kept at night (the tick ran late). */
const LATE_PROMISE_MS = HOUR_MS

export function tick(world: WorldState, deps: CoreDeps): NewEvent[] {
  const now = deps.clock.now().getTime()
  const open = Object.values(world.tickets).filter(isOpenTicket).sort(byAge)
  return [
    ...open.flatMap((ticket) => [...silentContractor(world, ticket, now, deps), ...missedReport(world, ticket, now, deps)]),
    ...guestUpdates(world, open, now, deps),
  ]
}

function remindersSince(world: WorldState, ticket: TicketState, sinceMs: number): number {
  return Object.values(world.effects).filter(
    (e) => e.request.content.kind === 'reminder' && e.request.content.ticketId === ticket.id && toMs(e.requestedAt) >= sinceMs,
  ).length
}

/** When the priority's response target ends for a ticket created at `createdMs`. */
function responseDeadline(ticket: TicketState, deps: CoreDeps): number {
  const createdMs = toMs(ticket.createdAt)
  const target = deps.policyRules.responseTargets[ticket.priority]
  if ('withinMinutes' in target) return createdMs + target.withinMinutes * MINUTE_MS
  const office = deps.policyRules.backOffice
  return localTimeOnSameDay(createdMs, office.to, office.timezone)
}

function silentContractor(world: WorldState, ticket: TicketState, now: number, deps: CoreDeps): NewEvent[] {
  if (ticket.status !== 'dispatched' || ticket.contractorId === undefined || ticket.dispatchedAt === undefined) return []
  const sent = toMs(ticket.dispatchedAt)
  const elapsed = now - sent
  const rules = deps.policyRules.contractor
  const events: NewEvent[] = []
  const reminded = remindersSince(world, ticket, sent) > 0
  if (!reminded && elapsed >= rules.reminderAfterMinutes * MINUTE_MS) {
    const language = operatingLanguage(ticket.scope, deps)
    const text = say('reminderAccept', language, { title: shortTitle(ticket.title), unit: placeLabel(world, ticket, deps) })
    events.push(...reminderEvents(world, ticket, ticket.contractorId, text, deps))
  }
  const overdue = elapsed >= rules.escalateAfterMinutes * MINUTE_MS || (elapsed >= rules.reminderAfterMinutes * MINUTE_MS && now > responseDeadline(ticket, deps))
  // Asked about this dispatch already. An answer given before the job went out belongs to an earlier dispatch
  // (it may be the very answer that sent the job to this contractor).
  const escalated = questionsOfTicket(world, ticket, 'no_contractor').some((q) => toMs(q.askedAt) >= sent && !(q.answer !== undefined && toMs(q.answer.at) <= sent))
  // The back office is asked who should take it, with the next qualified people to tap (reassign.ts).
  if (overdue && !escalated) events.push(silentContractorQuestion(world, ticket, sent, deps))
  return events
}

function missedReport(world: WorldState, ticket: TicketState, now: number, deps: CoreDeps): NewEvent[] {
  if (ticket.status !== 'scheduled' || ticket.window === undefined || ticket.contractorId === undefined) return []
  const end = toMs(ticket.window.to)
  if (now - end <= STATUS_REMINDER_AFTER_MS || remindersSince(world, ticket, end) > 0) return []
  const language = operatingLanguage(ticket.scope, deps)
  const text = say('reminderReport', language, { unit: placeLabel(world, ticket, deps), window: formatWindow(ticket.window, timeZoneOf(ticket, deps), language) })
  return reminderEvents(world, ticket, ticket.contractorId, text, deps)
}

function isBuildingEmergency(ticket: TicketState): boolean {
  return ticket.scope.level === 'building' && (ticket.priority === 'emergency' || ticket.priority === 'high')
}

/** Work reported done waits for the guest's own answer ("does it work again?"): no status updates about it. */
function needsGuestUpdates(ticket: TicketState): boolean {
  return isBuildingEmergency(ticket) && ticket.status !== 'done_unconfirmed'
}

function wantsAgentUpdates(c: CaseState | undefined): c is CaseState {
  return c !== undefined && c.status !== 'resolved' && c.status !== 'handed_over' && c.owner.kind === 'agent'
}

/**
 * Since when the guest of the case is in the flat: in house, or the check-in time has passed and the stay has
 * not ended. undefined for a guest who has not arrived (the proactive layer tells them once, when it matters
 * for the arrival), who has left, or whose booking is not known.
 */
function inFlatSince(world: WorldState, c: CaseState, now: number, timeZone: string, deps: CoreDeps): number | undefined {
  const reservation = deps.directory.getReservation(c.reservationId)
  if (reservation === undefined || reservation.status === 'cancelled' || reservation.status === 'checked_out') return undefined
  if (toMs(reservation.checkOut) <= now) return undefined
  const checkIn = toMs(reservation.checkIn)
  if (reservation.status === 'in_house') return Math.min(checkIn, now)
  // Not marked as arrived: the check-in time counts, or the later time the guest named for the arrival.
  const arrival = Math.max(checkIn, statedArrival(world, c, checkIn, timeZone) ?? checkIn)
  return arrival <= now ? arrival : undefined
}

/** An arrival at or after this local time is "late" (the playbooks' fact stay.late_arrival: after 22:00). */
const LATE_ARRIVAL_FROM = '22:00'
/** A stated arrival time before this local time means after midnight, not the morning of the check-in day. */
const AFTER_MIDNIGHT_UNTIL = '06:00'

/**
 * When the guest said they arrive, from the cases of the stay (facts stay.arrival_time "HH:mm" and
 * stay.late_arrival): a guest who lands at 23:40 is not in the flat at the 15:00 check-in time, and a message
 * "we will write again by 19:00" is of no use to them. undefined when nothing was said.
 */
function statedArrival(world: WorldState, c: CaseState, checkIn: number, timeZone: string): number | undefined {
  const facts = casesOfStay(world, c).map((other) => other.facts)
  const clock = facts.map((set) => set['stay.arrival_time']?.value).find((value): value is string => typeof value === 'string' && /^\d{1,2}:\d{2}$/.test(value.trim()))
  const late = facts.some((set) => set['stay.late_arrival']?.value === true)
  const times: number[] = []
  if (clock !== undefined) {
    const sameDay = localTimeOnSameDay(checkIn, clock.trim(), timeZone)
    times.push(minutesOf(clock.trim()) < minutesOf(AFTER_MIDNIGHT_UNTIL) ? sameDay + DAY_MS : sameDay)
  }
  if (late) times.push(localTimeOnSameDay(checkIn, LATE_ARRIVAL_FROM, timeZone))
  return times.length === 0 ? undefined : Math.max(...times)
}

const DAY_MS = 24 * HOUR_MS

/** The open cases of the same stay: what the guest said about the arrival may sit on another case. */
function casesOfStay(world: WorldState, c: CaseState): CaseState[] {
  return Object.values(world.cases).filter((other) => other.reservationId === c.reservationId && other.status !== 'resolved')
}

function minutesOf(clock: string): number {
  const [hours, minutes] = clock.split(':').map(Number)
  return (hours ?? 0) * 60 + (minutes ?? 0)
}

function isQuiet(ms: number, timeZone: string): boolean {
  const minutes = localMinutes(ms, timeZone)
  return minutes >= minutesOf(QUIET_FROM) || minutes < minutesOf(QUIET_UNTIL)
}

/** When the guest last wrote, as of `at`. */
function guestWroteBefore(c: CaseState, at: number): number | undefined {
  let last: number | undefined
  for (const entry of c.transcript) {
    if (!isGuestTurn(entry) || entry.historical === true) continue
    const ms = toMs(entry.at)
    if (ms <= at && (last === undefined || ms > last)) last = ms
  }
  return last
}

/**
 * The time a status message sent at `sentAt` names for the next one, and the time the next regular update is
 * due: 30 minutes later; if that falls into the night and the guest will not have written within the hour
 * before it, the next morning at 07:00 instead. A pure function of the send time and of what the guest had
 * written by then, so that the tick can work out later what an earlier message promised.
 */
function promiseAfter(sentAt: number, guestWroteAt: number | undefined, timeZone: string): number {
  const regular = sentAt + GUEST_UPDATE_EVERY_MS
  if (!isQuiet(regular, timeZone)) return regular
  if (guestWroteAt !== undefined && regular - guestWroteAt < AWAKE_MS) return regular
  return nextLocalClock(sentAt, QUIET_UNTIL, timeZone)
}

/** The promised time has come; at night only for a guest who is awake, or while the promise is fresh. */
function promiseDue(c: CaseState, promised: number, now: number, timeZone: string): boolean {
  if (now < promised) return false
  if (!isQuiet(now, timeZone)) return true
  const wrote = guestWroteBefore(c, now)
  return (wrote !== undefined && now - wrote < AWAKE_MS) || now - promised < LATE_PROMISE_MS
}

function statusMessagesAbout(c: CaseState, ticketIds: ReadonlySet<string>): TranscriptEntry[] {
  return c.transcript.filter((m) => m.from === 'agent' && m.kind === 'status' && m.relatesTo?.ticketId !== undefined && ticketIds.has(m.relatesTo.ticketId))
}

function latest(entries: readonly TranscriptEntry[]): TranscriptEntry | undefined {
  return entries[entries.length - 1]
}

/**
 * Something the guest has not been told about the ticket: a visit window that the last status message about
 * the ticket does not name (ours or the decision module's: both write the window's clock times), someone who
 * took the job since the last status message, or a visit that ended without the work being finished.
 */
function hasNews(c: CaseState, ticket: TicketState, since: number, timeZone: string): boolean {
  if (ticket.window !== undefined) {
    const said = latest(statusMessagesAbout(c, new Set([ticket.id])))?.text
    const clocks = [formatClock(ticket.window.from, timeZone), formatClock(ticket.window.to, timeZone)]
    return said === undefined || !clocks.every((clock) => said.includes(clock))
  }
  if (ticket.status === 'accepted' && ticket.acceptedAt !== undefined) return toMs(ticket.acceptedAt) > since
  if (ticket.status === 'awaiting_follow_up') return ticket.reports.some((r) => toMs(r.at) > since)
  return false
}

/**
 * Status messages for open building emergencies, one per guest at a time, also when several building tickets
 * concern them (the call to the building management and the lead's decision).
 *
 * - Only to a guest who is in the flat (inFlatSince).
 * - Only when there is something to say: the ticket changed (hasNews: a visit window, someone took the job,
 *   a visit without a finished repair), or the time the last message named for the next update has come.
 *   Without a change, never before that time.
 * - Not between 22:00 and 07:00 local time, unless the ticket changed or the guest wrote within the last hour:
 *   the last message before the night names 07:00 as the next time (promiseAfter).
 * - Every message names the time of the next one, and the next one is due at exactly that time.
 */
function guestUpdates(world: WorldState, open: readonly TicketState[], now: number, deps: CoreDeps): NewEvent[] {
  const emergencies = open.filter(needsGuestUpdates)
  const caseIds = [...new Set(emergencies.flatMap((t) => t.caseIds))]
  return caseIds
    .map((id) => world.cases[id])
    .filter(wantsAgentUpdates)
    .flatMap((c) => {
      const tickets = emergencies.filter((t) => t.caseIds.includes(c.id))
      const lead = tickets[0]
      if (lead === undefined) return []
      const timeZone = timeZoneOf(lead, deps)
      const arrived = inFlatSince(world, c, now, timeZone, deps)
      if (arrived === undefined) return []
      const last = latest(statusMessagesAbout(c, new Set(tickets.map((t) => t.id))))
      // Before the first status message, the clock starts when the guest could first be told: the emergency
      // began, the case joined it, or the guest arrived.
      const since = last === undefined ? Math.max(arrived, toMs(c.openedAt), Math.min(...tickets.map((t) => toMs(t.createdAt)))) : toMs(last.at)
      const changed = tickets.find((t) => hasNews(c, t, since, timeZone))
      if (changed === undefined && !promiseDue(c, promiseAfter(since, guestWroteBefore(c, since), timeZone), now, timeZone)) return []
      // The regular update is about the ticket that has the most to say: a visit window before anything else.
      const subject = changed ?? tickets.find((t) => t.window !== undefined) ?? tickets.find((t) => t.status === 'accepted') ?? lead
      return [statusMessage(c, subject, now, timeZone, deps)]
    })
}

function knownLine(c: CaseState, ticket: TicketState, timeZone: string): string {
  if (ticket.window !== undefined) return say('guestKnownWindow', c.language, { window: formatWindow(ticket.window, timeZone, c.language) })
  if (ticket.status === 'accepted') return say('guestKnownAccepted', c.language)
  if (ticket.status === 'awaiting_follow_up') return say('guestKnownFollowUp', c.language)
  return say('guestKnownNothingYet', c.language)
}

/** "We will write again by 11:00", or for the night "... by 07:00 tomorrow morning". */
function nextLine(c: CaseState, now: number, timeZone: string): string {
  const promised = promiseAfter(now, guestWroteBefore(c, now), timeZone)
  const clock = formatClock(promised, timeZone)
  if (promised - now <= GUEST_UPDATE_EVERY_MS) return say('guestNextBy', c.language, { clock })
  return say('guestNextMorning', c.language, { clock, day: say(sameLocalDay(now, promised, timeZone) ? 'morningToday' : 'morningTomorrow', c.language) })
}

function statusMessage(c: CaseState, ticket: TicketState, now: number, timeZone: string, deps: CoreDeps): NewEvent {
  return {
    actor: RECONCILER,
    payload: {
      type: 'agent.message_sent',
      caseId: c.id,
      messageId: deps.ids.next('message'),
      kind: 'status',
      text: say('guestStatus', c.language, { label: guestLabelFor(ticket, c, deps), known: knownLine(c, ticket, timeZone), next: nextLine(c, now, timeZone) }),
      relatesTo: { ticketId: ticket.id },
    },
  }
}

/** The guest-facing step label, in this guest's language where the rule has it. */
function guestLabelFor(ticket: TicketState, c: CaseState, deps: CoreDeps): string {
  const rule = deps.playbooks.byId[ticket.derivedFrom.playbookId]?.work.find((r) => r.id === ticket.derivedFrom.workRuleId)
  const label = undash(rule === undefined ? ticket.guestLabel : pick(rule.guestLabel, c.language))
  return label.charAt(0).toLowerCase() + label.slice(1)
}
