import type { NewEvent, TicketPriority, TicketState } from '@core/contracts'
import { pick } from '@shared/i18n'
import type { CaseView } from './case-view'
import { guestUnaware, higherPriority, isUrgentPriority, ticketsOf } from './case-view'
import { GUEST_TEXT, say } from './messages'
import { verificationPending } from './menu'
import { withNightLine } from './night-phone'
import { casePriority, holdingMessage, questionUrgency } from './office'
import { heatingNotice, noticeReply } from './reactions/heating-notice'
import { guestMessage } from './say'
import { asLead } from './reactions/messages'
import { describeDeadline, describeWindow, isValidWindow, replyBy } from './reactions/time'

/**
 * NO SILENCE: a guest who wrote gets an answer in the same turn. When the move the agent made says nothing
 * to the guest (it waits for a technician, for staff or for the guest's own confirmation, or a fallback
 * replaced the model's choice), the guest hears what happens next and until when.
 */

/** Events that already answer the guest, or hand the answer to a reaction that follows at once. */
const ANSWERING = new Set<NewEvent['payload']['type']>([
  'agent.message_sent',
  'plan.proposed',
  'case.handed_over',
  'system_action.requested',
  'verification.requested',
  'case.resolved',
])

/** The guest wrote last: their newest message has no answer from us yet (imported history counts). */
export function guestWaitingForReply(view: CaseView): boolean {
  const last = view.case.transcript.at(-1)
  return last !== undefined && last.from === 'guest' && !guestUnaware(view.case)
}

const FOLLOW_UP_MINUTES: Record<TicketPriority, number> = { emergency: 30, high: 60, normal: 120, low: 120 }

function labelOf(view: CaseView, ticket: TicketState): string {
  const { playbookId, workRuleId } = ticket.derivedFrom
  const playbook = Object.hasOwn(view.deps.playbooks.byId, playbookId) ? view.deps.playbooks.byId[playbookId] : undefined
  const rule = playbook?.work.find(item => item.id === workRuleId)
  const label = rule === undefined ? ticket.guestLabel : pick(rule.guestLabel, view.case.language)
  return asLead(label)
}

function timeZone(view: CaseView): string {
  return view.deps.directory.getBuilding(view.case.buildingId)?.timezone ?? view.deps.policyRules.backOffice.timezone
}

/** Teams that do the work from the office: their tickets never send anyone to the flat. */
const OFFICE_TEAMS: ReadonlySet<string> = new Set(['guest_comms', 'guest_experience', 'central_ops', 'finance'])

const ON_IT = new Set(['open', 'dispatching', 'dispatched', 'accepted', 'scheduled', 'awaiting_follow_up'])

function ticketStatus(view: CaseView, ticket: TicketState): string {
  const now = view.deps.clock.now()
  const language = view.case.language
  const zone = timeZone(view)
  const label = labelOf(view, ticket)
  const window = ticket.window
  if (isValidWindow(window) && Date.parse(window.to) >= now.getTime()) {
    return say(GUEST_TEXT.statusVisit, language, { label, when: describeWindow(window, now, zone, language) })
  }
  const urgent = isUrgentPriority(ticket.priority)
  const by = replyBy(now, view.deps.policyRules, FOLLOW_UP_MINUTES[ticket.priority], urgent ? 'night_phone' : 'next_shift')
  // Work the office does itself (calling the building management, holding a flat): nobody "comes".
  const text = OFFICE_TEAMS.has(ticket.team) ? GUEST_TEXT.statusUpdateBy : GUEST_TEXT.statusArranging
  return say(text, language, { label, by: describeDeadline(by, now, zone, language) })
}

/**
 * The most urgent job of the case that is under way, in one or two sentences for the guest: what it is, and
 * when someone comes or by when the next update follows. undefined when no job is running.
 */
export function runningJobStatus(view: CaseView): { text: string; ticketId: TicketState['id'] } | undefined {
  const running = ticketsOf(view).filter(ticket => ON_IT.has(ticket.status))
  const first = running.reduce<TicketState | undefined>(
    (best, ticket) => (best === undefined || (ticket.priority !== best.priority && higherPriority(ticket.priority, best.priority) === ticket.priority) ? ticket : best),
    undefined,
  )
  return first === undefined ? undefined : { text: ticketStatus(view, first), ticketId: first.id }
}

/** The state of the plan or of the work under way, if there is one to tell. */
function knownStatus(view: CaseView): NewEvent[] | undefined {
  const language = view.case.language
  const notice = heatingNotice(view.case, view.deps)
  if (notice) {
    const ticket = ticketsOf(view).find(t => t.status !== 'closed' && t.scope.level === 'building' && t.skill === 'building_management')
    return [guestMessage(view, 'status', noticeReply(view.case, view.deps, notice), ticket && { ticketId: ticket.id })]
  }
  // Work that is already under way is named first: "as soon as you confirm, we get started" would contradict
  // an emergency job that started without waiting for the plan. The most urgent running job is the one told.
  const running = runningJobStatus(view)
  const planOpen = view.case.plan?.status === 'proposed'
  if (running !== undefined) {
    const text = planOpen ? `${running.text} ${say(GUEST_TEXT.statusRunningPlanOpen, language)}` : running.text
    return [guestMessage(view, 'status', withNightLine(view, text), { ticketId: running.ticketId })]
  }
  if (planOpen) return [guestMessage(view, 'status', withNightLine(view, say(GUEST_TEXT.statusPlanWaiting, language)))]
  return undefined
}

/** What happens next for this case, in one or two sentences, and until when. */
export function statusReply(view: CaseView): NewEvent[] {
  // The one-time code for a secret is out and not typed in yet: that is what the guest is waiting on.
  if (verificationPending(view)) {
    return [guestMessage(view, 'status', withNightLine(view, say(GUEST_TEXT.verificationWaiting, view.case.language), { repeat: true }))]
  }
  const known = knownStatus(view)
  if (known !== undefined) return known
  const open = view.deps.state.openQuestionsOfCase(view.world, view.case.id)
  const urgency = open.some(question => question.urgency === 'now') || isUrgentPriority(casePriority(view)) ? 'now' : questionUrgency(view, false)
  return holdingMessage(view, urgency, 'office')
}

/** The turn only offers a person: a question back, not an answer to what the guest asked. */
function onlyOffers(events: NewEvent[]): boolean {
  const messages = events.flatMap(event => (event.payload.type === 'agent.message_sent' ? [event.payload] : []))
  return messages.length > 0 && messages.every(message => message.kind === 'offer') && events.some(event => event.payload.type === 'human.offered')
}

/**
 * Adds the status reply to a turn whose events would leave a waiting guest without an answer. A turn that
 * only offers a person gets the state of the plan or the work first ("Any news?" is answered, then the
 * offer follows), but no holding promise: nobody is asked anything by an offer.
 */
export function withReply(view: CaseView, events: NewEvent[]): NewEvent[] {
  if (!guestWaitingForReply(view)) return events
  if (onlyOffers(events)) {
    const known = knownStatus(view) ?? [guestMessage(view, 'status', say(GUEST_TEXT.noConfirmedUpdate, view.case.language))]
    const offered = events.findIndex(event => event.payload.type === 'agent.message_sent')
    return [...events.slice(0, offered), ...known, ...events.slice(offered)]
  }
  if (events.some(event => ANSWERING.has(event.payload.type))) return events
  return [...events, ...statusReply(view)]
}
