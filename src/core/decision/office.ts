import type { NewEvent, QuestionAsked, Team, TicketPriority } from '@core/contracts'
import type { CaseView } from './case-view'
import { guestUnaware, higherPriority, isUrgentPriority, ticketsOf } from './case-view'
import { effectiveFacts } from './facts'
import { GUEST_TEXT, say } from './messages'
import { guestLockedOut, withNightLine } from './night-phone'
import { standingPromiseLine } from './promised'
import { guestMessage } from './say'
import { describeDeadline, HANDOVER_REPLY_MINUTES, replyBy } from './reactions/time'
import { formatClock, minutesOf, localParts, zonedInstant, nextShiftStart, withinBackOfficeHours } from './time'

export type Urgency = QuestionAsked['urgency']

/** The most urgent of: the playbook's safety flag, the work its rules call for and the case's open tickets. */
export function casePriority(view: CaseView): TicketPriority {
  let priority: TicketPriority = 'low'
  const playbook = view.playbook
  if (playbook !== null) {
    if (playbook.safety.emergency) return 'emergency'
    const facts = effectiveFacts(view)
    for (const rule of view.deps.playbook.applicableWork(playbook, facts, { confirmedOnly: false })) {
      priority = higherPriority(priority, rule.priority)
    }
  }
  for (const ticket of ticketsOf(view)) {
    if (ticket.status !== 'closed') priority = higherPriority(priority, ticket.priority)
  }
  return priority
}

/** Equipment only the local team knows from being on site. */
const LOCAL_ONLY_WORDS = ['boiler', 'fusebox', 'fuse_box', 'main_valve', 'keybox', 'key_box', 'key_storage', 'lockbox']

export function localTeamKnows(attributeKey: string): boolean {
  const key = attributeKey.toLowerCase()
  return LOCAL_ONLY_WORDS.some(word => key.includes(word)) || key.split(/[._]/).includes('lock')
}

/** Without the answer the guest cannot get in or stay safe. */
export function blocksGuest(topicKey: string): boolean {
  const key = topicKey.toLowerCase()
  return ['lock', 'key', 'door', 'access', 'entry', 'gas', 'water.main_valve'].some(word => key.includes(word))
}

export function questionTeam(input: { approverTeam?: Team; attributeKey?: string }): Team {
  if (input.approverTeam !== undefined) return input.approverTeam
  if (input.attributeKey !== undefined && localTeamKnows(input.attributeKey)) return 'local_ops'
  return 'guest_comms'
}

export function questionUrgency(view: CaseView, guestBlocked: boolean): Urgency {
  // A guest who cannot get in never waits for the next shift, whatever the question is about.
  if (guestBlocked || guestLockedOut(view.case, view.deps) || isUrgentPriority(casePriority(view))) return 'now'
  return withinBackOfficeHours(view.deps.clock.now(), view.deps.policyRules) ? 'now' : 'next_shift'
}

/** A waiting threshold triggers a staff alert. The published response target sets the guest's deadline. */
function holdingText(view: CaseView, urgency: Urgency, kind: 'office' | 'handover'): string {
  const rules = view.deps.policyRules
  const now = view.deps.clock.now()
  const language = view.case.language
  const zone = rules.backOffice.timezone
  // An access emergency: help is asked for now and the guest gets the night number, never "back at 07:00"
  // and never a deadline taken from a low case priority.
  if (guestLockedOut(view.case, view.deps)) {
    // The same reply times as after a handover: a colleague within minutes by day, the night phone at night.
    const by = describeDeadline(replyBy(now, rules, HANDOVER_REPLY_MINUTES, 'night_phone'), now, zone, language)
    const text = say(kind === 'office' ? GUEST_TEXT.holdingLockedOut : GUEST_TEXT.handoverLockedOut, language, { by })
    // One message with everything (S02 at 23:58): who takes over and until when, what the guest can still do
    // on their own (the way to the key box that was promised stays open, promised.ts), and the phone number.
    const standing = kind === 'handover' ? standingPromiseLine(view) : undefined
    return withNightLine(view, standing === undefined ? text : `${text} ${standing}`, { repeat: true })
  }
  if (urgency !== 'now' && !withinBackOfficeHours(now, rules)) {
    const next = nextShiftStart(now, rules)
    return say(kind === 'office' ? GUEST_TEXT.holdingNextShift : GUEST_TEXT.handoverNextShift, language, {
      day: say(next.today ? GUEST_TEXT.dayToday : GUEST_TEXT.dayTomorrow, language),
      time: formatClock(new Date(next.at), zone),
    })
  }
  const target = rules.responseTargets[casePriority(view)]
  if ('withinMinutes' in target && target.withinMinutes === 0) {
    return say(kind === 'office' ? GUEST_TEXT.holdingUrgent : GUEST_TEXT.handoverUrgent, language)
  }
  const deadline = 'withinMinutes' in target
    ? new Date(now.getTime() + target.withinMinutes * 60_000)
    : zonedInstant(localParts(now, zone), minutesOf(rules.backOffice.to), zone)
  const by = describeDeadline(deadline, now, zone, language)
  return say(kind === 'office' ? GUEST_TEXT.holdingSoon : GUEST_TEXT.handoverSoon, language, { by })
}

/**
 * The message that tells a waiting guest until when they hear from us. Nothing is said to a guest who does
 * not know about the issue yet (a proactive case the guest has not written in).
 */
export function holdingMessage(view: CaseView, urgency: Urgency, kind: 'office' | 'handover', prefix?: string): NewEvent[] {
  if (guestUnaware(view.case)) return []
  const text = holdingText(view, urgency, kind)
  return [guestMessage(view, 'holding', prefix === undefined ? text : `${prefix} ${text}`)]
}
