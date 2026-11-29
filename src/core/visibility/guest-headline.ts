import type { CaseState, GuestAsk, HandoverReason, IsoTime, LanguageTag, Playbook, PolicyRules, Team, TicketState, WorldState } from '@core/contracts'
import { WIFI_CHECK } from '../wifi'
import { isOfficeJob, text } from './labels'
import type { TextKey } from './labels'
import { handedToTeam, isActiveTicket, latestIso, longWaitMinutes, openQuestionsOf, takenOverByStaff } from './shared'
import { addMinutes, backOfficeOpen, clockText, dayPrefix, nextShiftStart, roundUpToFiveMinutes } from './time'

/**
 * One sentence for what is happening now. Whenever the guest waits for people, it says until when:
 * the back office answers within longWaitMinutes while it is open, from the next shift while it is closed
 * (unless the matter is urgent: then the night phone answers), a craftsman comes in the ticket's window.
 */

export interface HeadlineContext {
  world: WorldState
  case: CaseState
  tickets: TicketState[]
  ask: GuestAsk | undefined
  playbook: Playbook | undefined
  rules: PolicyRules
  now: Date
  timeZone: string
  language: LanguageTag
}

/** Handover reasons that cannot wait for the morning. */
const URGENT_HANDOVERS: readonly HandoverReason[] = ['safety', 'guest_distress']

function promise(now: Date, startedAt: IsoTime | undefined, minutes: number): Date {
  const fromStart = startedAt === undefined ? undefined : addMinutes(startedAt, minutes)
  const deadline = fromStart !== undefined && fromStart.getTime() > now.getTime() ? fromStart : addMinutes(now, minutes)
  return roundUpToFiveMinutes(deadline)
}

/** Matters that cannot wait for the morning: the night phone takes them. */
function isUrgent(ctx: HeadlineContext): boolean {
  const c = ctx.case
  if (ctx.playbook?.safety.emergency === true) return true
  if (c.handover !== undefined && URGENT_HANDOVERS.includes(c.handover.reason)) return true
  if (ctx.tickets.some((t) => isActiveTicket(t) && t.priority === 'emergency')) return true
  return openQuestionsOf(ctx.world, c).some((q) => q.urgency === 'now')
}

/**
 * A promise that people keep: within the given minutes, unless nobody is in the office by then and the
 * matter can wait; then the promise moves to the next shift (Arbio: at night messages wait until 07:00).
 */
type PeoplePromise = { kind: 'by'; at: Date } | { kind: 'shift'; at: Date }

function peoplePromise(ctx: HeadlineContext, startedAt: IsoTime | undefined, minutes: number): PeoplePromise {
  const { now, rules } = ctx
  const urgent = isUrgent(ctx)
  if (!urgent && !backOfficeOpen(now, rules)) return { kind: 'shift', at: nextShiftStart(now, rules) }
  const by = promise(now, startedAt, minutes)
  // The minute before the deadline must still be inside the office hours.
  const lastMinute = addMinutes(by, -1)
  if (!urgent && !backOfficeOpen(lastMinute, rules)) return { kind: 'shift', at: nextShiftStart(lastMinute, rules) }
  return { kind: 'by', at: by }
}

/** When the guest started waiting for the back office. */
function teamWaitStart(ctx: HeadlineContext): IsoTime | undefined {
  const asked = openQuestionsOf(ctx.world, ctx.case).map((q) => q.askedAt)
  const candidates = [...asked, ctx.case.handover?.at].filter((v): v is NonNullable<typeof v> => v !== undefined)
  return candidates.sort()[0]
}

function teamHeadline(ctx: HeadlineContext): string {
  const { now, rules, timeZone, language } = ctx
  const kept = peoplePromise(ctx, teamWaitStart(ctx), longWaitMinutes(rules))
  const params = { day: dayPrefix(kept.at, now, timeZone, language), time: clockText(kept.at, timeZone) }
  // Handed over but nobody has taken it yet: the guest must not read that a person is already on it.
  const waiting = ctx.case.status === 'handed_over' && !takenOverByStaff(ctx.case)
  if (kept.kind === 'by') return text(waiting ? 'headline.handoverReplyBy' : 'headline.teamReplyBy', language, params)
  if (!backOfficeOpen(now, rules)) return text('headline.teamFromShift', language, params)
  return text(waiting ? 'headline.handoverNextShift' : 'headline.teamNextShift', language, params)
}

type RoleGroup = 'maintenance' | 'cleaning' | 'local' | 'other'

function roleGroup(team: Team): RoleGroup {
  if (team === 'maintenance' || team === 'cleaning') return team
  return team === 'local_ops' ? 'local' : 'other'
}

const ticketOrder: Record<TicketState['priority'], number> = { emergency: 0, high: 1, normal: 2, low: 3 }

function leadingTicket(tickets: TicketState[]): TicketState | undefined {
  return tickets.filter(isActiveTicket).sort((a, b) => ticketOrder[a.priority] - ticketOrder[b.priority])[0]
}

function ticketHeadline(ctx: HeadlineContext, ticket: TicketState): string {
  const { now, rules, timeZone, language } = ctx
  const group = roleGroup(ticket.team)
  if (ticket.status === 'done_unconfirmed') return text('headline.workDone', language)
  if (ticket.window !== undefined && Date.parse(ticket.window.to) > now.getTime()) {
    const from = new Date(ticket.window.from)
    return text('headline.window', language, {
      role: text(`role.${group}`, language),
      day: dayPrefix(from, now, timeZone, language),
      from: clockText(from, timeZone),
      to: clockText(new Date(ticket.window.to), timeZone),
    })
  }
  // A job the back office does itself: no craftsman is arranged, the team answers like on any question to it.
  if (isOfficeJob(ticket)) {
    const kept = peoplePromise(ctx, ticket.createdAt, longWaitMinutes(rules))
    const params = { day: dayPrefix(kept.at, now, timeZone, language), time: clockText(kept.at, timeZone) }
    return text(ticket.derivedFrom.workRuleId === WIFI_CHECK ? 'headline.remoteCheck' : 'headline.officeJob', language, params)
  }
  // No time yet: we promise the next update, never a date for the work itself. If nobody would be there to
  // chase the craftsman by then, the update comes once the next shift had the same time to chase.
  const minutes = rules.contractor.escalateAfterMinutes
  const kept = peoplePromise(ctx, ticket.dispatchedAt ?? ticket.createdAt, minutes)
  const by = kept.kind === 'by' ? kept.at : roundUpToFiveMinutes(addMinutes(kept.at, minutes))
  const params = { day: dayPrefix(by, now, timeZone, language), time: clockText(by, timeZone) }
  if (ticket.status === 'awaiting_follow_up') return text('headline.followUp', language, params)
  return text('headline.arranging', language, { role: text(`roleObject.${group}`, language), ...params })
}

function askHeadline(ask: GuestAsk, language: LanguageTag): string {
  const key: TextKey = `headline.ask.${ask.kind}`
  return text(key, language)
}

export function headline(ctx: HeadlineContext): string {
  const c = ctx.case
  if (c.status === 'resolved') return text('headline.resolved', ctx.language)
  if (handedToTeam(c) || c.status === 'waiting_staff') return teamHeadline(ctx)
  if (c.status === 'waiting_guest' || (ctx.ask !== undefined && c.status !== 'waiting_contractor')) {
    return ctx.ask === undefined ? text('headline.waitingGuest', ctx.language) : askHeadline(ctx.ask, ctx.language)
  }
  const ticket = leadingTicket(ctx.tickets)
  if (ticket !== undefined) return ticketHeadline(ctx, ticket)
  // The agent answers day and night. The promise counts from the guest's last word, so it does not move on refresh.
  const by = promise(ctx.now, latestIso([c.openedAt, c.lastGuestActivityAt]), longWaitMinutes(ctx.rules))
  return text('headline.working', ctx.language, { day: dayPrefix(by, ctx.now, ctx.timeZone, ctx.language), time: clockText(by, ctx.timeZone) })
}
