import type { NewEvent, QuestionAsked, Team, TicketPriority } from '@core/contracts'
import type { CaseView } from './case-view'
import { guestUnaware, higherPriority, isUrgentPriority, ticketsOf } from './case-view'
import { effectiveFacts } from './facts'
import { GUEST_TEXT, say } from './messages'
import { guestMessage } from './say'
import { formatClock, nextShiftStart, withinBackOfficeHours } from './time'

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
  if (guestBlocked || isUrgentPriority(casePriority(view))) return 'now'
  return withinBackOfficeHours(view.deps.clock.now(), view.deps.policyRules) ? 'now' : 'next_shift'
}

/** Until when the guest hears from us: minutes during the back office's hours or when urgent, else the next shift. */
export function untilWhen(view: CaseView, urgency: Urgency): { soon: true; minutes: number } | { soon: false; day: string; time: string } {
  const rules = view.deps.policyRules
  const now = view.deps.clock.now()
  if (urgency === 'now' || withinBackOfficeHours(now, rules)) return { soon: true, minutes: rules.signals.longWaitMinutes }
  const next = nextShiftStart(now, rules)
  const language = view.case.language
  return {
    soon: false,
    day: say(next.today ? GUEST_TEXT.dayToday : GUEST_TEXT.dayTomorrow, language),
    time: formatClock(new Date(next.at), rules.backOffice.timezone),
  }
}

/**
 * The message that tells a waiting guest until when they hear from us. Nothing is said to a guest who does
 * not know about the issue yet (a proactive case the guest has not written in).
 */
export function holdingMessage(view: CaseView, urgency: Urgency, kind: 'office' | 'handover', prefix?: string): NewEvent[] {
  if (guestUnaware(view.case)) return []
  const when = untilWhen(view, urgency)
  const language = view.case.language
  const text = when.soon
    ? say(kind === 'office' ? GUEST_TEXT.holdingSoon : GUEST_TEXT.handoverSoon, language, { minutes: when.minutes })
    : say(kind === 'office' ? GUEST_TEXT.holdingNextShift : GUEST_TEXT.handoverNextShift, language, { day: when.day, time: when.time })
  return [guestMessage(view, 'holding', prefix === undefined ? text : `${prefix} ${text}`)]
}
