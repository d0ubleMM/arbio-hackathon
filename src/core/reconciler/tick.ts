import type { CaseState, CoreDeps, NewEvent, TicketState, WorldState } from '@core/contracts'
import { pick } from '@shared/i18n'
import { timeZoneOf } from './contractors'
import { placeLabel, reminderEvents } from './dispatch-events'
import { byAge, isOpenTicket, RECONCILER } from './keys'
import { noContractorQuestion, questionsOfTicket } from './questions'
import { operatingLanguage } from './brief'
import { BACK_OFFICE_LANGUAGE, say, shortTitle, undash } from './texts'
import { formatClock, formatLocal, formatWindow, localTimeOnSameDay, MINUTE_MS, toMs } from './time'

/**
 * Time-based work, idempotent: everything it sends is visible in the world afterwards (effects, questions,
 * transcript), and that is what it checks before sending again.
 * - A job not accepted after reminderAfterMinutes: one reminder.
 * - Not accepted after escalateAfterMinutes, or once the priority's response target has passed (and the
 *   reminder went out): one question to Property Management.
 * - A visit window that ended more than 30 minutes ago without a report: one status reminder.
 * - Open building emergencies (HOW_WE_WORK #11): every 30 minutes a status message to each guest.
 */

const STATUS_REMINDER_AFTER_MS = 30 * MINUTE_MS
const GUEST_UPDATE_EVERY_MS = 30 * MINUTE_MS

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
  const escalated = questionsOfTicket(world, ticket, 'no_contractor').some((q) => toMs(q.askedAt) >= sent)
  if (overdue && !escalated) {
    const L = BACK_OFFICE_LANGUAGE
    const name = deps.directory.getContractor(ticket.contractorId)?.name ?? say('theContractor', L)
    const sentAt = formatLocal(sent, timeZoneOf(ticket, deps), L)
    const why = say('qSilentWhy', L, { name, sent: sentAt, minutes: Math.round(elapsed / MINUTE_MS) })
    const text = say('qSilentText', L, { name, place: placeLabel(world, ticket, deps) })
    events.push(noContractorQuestion(world, ticket, undefined, why, deps, text))
  }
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

function wantsAgentUpdates(c: CaseState | undefined): c is CaseState {
  return c !== undefined && c.status !== 'resolved' && c.status !== 'handed_over' && c.owner.kind === 'agent'
}

/**
 * One status message per guest every 30 minutes while a building emergency of theirs is open, also when
 * several building tickets concern them (the call to the building management and the lead's decision).
 */
function guestUpdates(world: WorldState, open: readonly TicketState[], now: number, deps: CoreDeps): NewEvent[] {
  const emergencies = open.filter(isBuildingEmergency)
  const caseIds = [...new Set(emergencies.flatMap((t) => t.caseIds))]
  return caseIds
    .map((id) => world.cases[id])
    .filter(wantsAgentUpdates)
    .flatMap((c) => {
      const tickets = emergencies.filter((t) => t.caseIds.includes(c.id))
      const lead = tickets[0]
      if (lead === undefined || now - lastUpdateAt(c, tickets) < GUEST_UPDATE_EVERY_MS) return []
      return [statusMessage(c, lead, now, deps)]
    })
}

function lastUpdateAt(c: CaseState, tickets: readonly TicketState[]): number {
  const ids = new Set(tickets.map((t) => t.id))
  const updates = c.transcript.filter((m) => m.from === 'agent' && m.kind === 'status' && m.relatesTo?.ticketId !== undefined && ids.has(m.relatesTo.ticketId))
  const last = updates[updates.length - 1]
  const oldest = Math.min(...tickets.map((t) => toMs(t.createdAt)))
  return last === undefined ? oldest : toMs(last.at)
}

function statusMessage(c: CaseState, ticket: TicketState, now: number, deps: CoreDeps): NewEvent {
  const timeZone = timeZoneOf(ticket, deps)
  const known = ticket.window === undefined ? say('guestKnownNothingYet', c.language) : say('guestKnownWindow', c.language, { window: formatWindow(ticket.window, timeZone, c.language) })
  return {
    actor: RECONCILER,
    payload: {
      type: 'agent.message_sent',
      caseId: c.id,
      messageId: deps.ids.next('message'),
      kind: 'status',
      text: say('guestStatus', c.language, { label: guestLabelFor(ticket, c, deps), known, next: formatClock(now + GUEST_UPDATE_EVERY_MS, timeZone) }),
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
