import type {
  CaseState,
  EventPayload,
  NewEvent,
  TicketAccepted,
  TicketDispatchFailed,
  TicketId,
  TicketMerged,
  TicketPriority,
  TicketScheduled,
  TicketState,
  TicketWorkReported,
  TimeWindow,
} from '@core/contracts'
import { fieldWorkComplete } from '@core/ticket-desk'
import { agentMaySpeak, alreadySaid, caseOf, emit, guestMessage, nowOf, timeZoneOf, type ReactionInput } from './context'
import { asLead, local, say, type MessageKey } from './messages'
import { describeDeadline, describeWindow, isValidWindow, replyBy, type OutOfHours } from './time'

/**
 * What the guest hears when a ticket of their case moves. Times only ever come from the ticket's window, which
 * the system holds; what a technician said about dates never reaches a guest directly.
 */

const FOLLOW_UP: Record<TicketPriority, { minutes: number; outOfHours: OutOfHours }> = {
  emergency: { minutes: 30, outOfHours: 'night_phone' },
  high: { minutes: 60, outOfHours: 'night_phone' },
  normal: { minutes: 120, outOfHours: 'next_shift' },
  low: { minutes: 120, outOfHours: 'next_shift' },
}

function ticketOf(input: ReactionInput, ticketId: TicketId): TicketState | undefined {
  return Object.hasOwn(input.world.tickets, ticketId) ? input.world.tickets[ticketId] : undefined
}

/** The playbook's guest label in the guest's language; the ticket's own label if the rule is gone. */
function labelFor(input: ReactionInput, ticket: TicketState, c: CaseState): string {
  const { playbookId, workRuleId } = ticket.derivedFrom
  const playbook = Object.hasOwn(input.deps.playbooks.byId, playbookId) ? input.deps.playbooks.byId[playbookId] : undefined
  const rule = playbook?.work.find((w) => w.id === workRuleId)
  const label = rule === undefined ? ticket.guestLabel : local(rule.guestLabel, c.language)
  return asLead(label === '' ? say('ticketFallbackLabel', c.language) : label)
}

function casesOf(input: ReactionInput, ticket: TicketState): CaseState[] {
  // A confirmed appointment or field report is also visible during a WhatsApp handover.
  const operationalUpdate = ['ticket.scheduled','ticket.accepted','ticket.work_reported'].includes(input.event.payload.type)
  return ticket.caseIds.map(id => caseOf(input.world,id)).filter((c): c is CaseState =>
    !!c && (agentMaySpeak(c) || operationalUpdate && c.channel === 'whatsapp' && c.status !== 'resolved' && (c.owner.kind === 'staff' || c.status === 'handed_over')))
}

interface WordingResult {
  key: MessageKey
  params: Record<string, string>
}
type Wording = (c: CaseState) => WordingResult

/** One status message per affected case, never the same one twice. */
function tellCases(input: ReactionInput, ticket: TicketState, wording: Wording, toldBefore: (c: CaseState) => boolean = () => false): NewEvent[] {
  const payloads: EventPayload[] = []
  for (const c of casesOf(input, ticket).filter((c) => !toldBefore(c))) {
    const { key, params } = wording(c)
    const text = say(key, c.language, { label: labelFor(input, ticket, c), ...params })
    if (alreadySaid(c, text, ticket.id)) continue
    payloads.push(guestMessage(input.deps, c, 'status', text, { ticketId: ticket.id }))
  }
  return emit(input, payloads)
}

function when(input: ReactionInput, c: CaseState, window: TimeWindow): string {
  return describeWindow(window, nowOf(input.deps), timeZoneOf(c, input.deps), c.language)
}

function by(input: ReactionInput, c: CaseState, ticket: TicketState): string {
  const now = nowOf(input.deps)
  const plan = FOLLOW_UP[ticket.priority]
  return describeDeadline(replyBy(now, input.deps.policyRules, plan.minutes, plan.outOfHours), now, timeZoneOf(c, input.deps), c.language)
}

function announceWindow(input: ReactionInput, ticket: TicketState, window: TimeWindow): NewEvent[] {
  if (!isValidWindow(window)) return []
  const key: MessageKey = ticket.needsAccess ? 'visitScheduled' : 'workScheduled'
  return tellCases(input, ticket, (c) => ({ key, params: { when: when(input, c, window) } }))
}

export function onTicketScheduled(input: ReactionInput<TicketScheduled>): NewEvent[] {
  const ticket = ticketOf(input, input.event.payload.ticketId)
  return ticket === undefined ? [] : announceWindow(input, ticket, input.event.payload.window)
}

export function onTicketAccepted(input: ReactionInput<TicketAccepted>): NewEvent[] {
  if (input.event.payload.includesArrival) return []
  const ticket = ticketOf(input, input.event.payload.ticketId)
  return ticket?.window === undefined ? [] : announceWindow(input, ticket, ticket.window)
}

const REPORT_WORDING = {
  needs_part: { window: 'partNeededWindow', open: 'partNeededOpen' },
  partial: { window: 'partialWindow', open: 'partialOpen' },
  no_access: { window: 'noAccessWindow', open: 'noAccessOpen' },
} as const satisfies Record<string, { window: MessageKey; open: MessageKey }>

function isReportOutcome(outcome: string): outcome is keyof typeof REPORT_WORDING {
  return Object.hasOwn(REPORT_WORDING, outcome)
}

/**
 * The window of the next visit: only the follow-up this report set on the ticket, and only while it lies ahead.
 * The window of the visit that just happened is never the next one, even if the technician came early.
 */
function nextVisit(input: ReactionInput<TicketWorkReported>, ticket: TicketState): TimeWindow | undefined {
  const followUp = input.event.payload.details.followUpWindow
  const window = ticket.window
  if (!isValidWindow(followUp) || !isValidWindow(window) || window.from !== followUp.from || window.to !== followUp.to) return undefined
  return Date.parse(window.from) > nowOf(input.deps).getTime() ? window : undefined
}

export function onTicketWorkReported(input: ReactionInput<TicketWorkReported>): NewEvent[] {
  const outcome = input.event.payload.outcome
  const ticket = ticketOf(input, input.event.payload.ticketId)
  if (!ticket) return []
  if (outcome === 'done') {
    const payloads:EventPayload[]=[]
    for (const c of casesOf(input,ticket)) {
      if (c.channel!=='whatsapp' || agentMaySpeak(c)) continue
      const de=c.language.startsWith('de')
      if (fieldWorkComplete(input.world,c)) {
        if (c.resolution.checkSentAt && c.resolution.reportedWorked===undefined) continue
        payloads.push({type:'resolution.check_sent',caseId:c.id,ticketIds:c.ticketIds.filter(id=>input.world.tickets[id]?.status==='done_unconfirmed')},
          guestMessage(input.deps,c,'check',de?'Das Team meldet die Arbeiten als erledigt. Ist das Problem bei dir behoben?':'The team has finished the work. Has that fixed the problem for you?',{ticketId:ticket.id}))
      } else {
        const line=de?'Ein Auftrag ist erledigt. Das Team kümmert sich weiter um die offenen Punkte.':'The team has finished one job and is following up on the remaining work.'
        if (!alreadySaid(c,line,ticket.id)) payloads.push(guestMessage(input.deps,c,'status',line,{ticketId:ticket.id}))
      }
    }
    return emit(input,payloads)
  }
  if (!isReportOutcome(outcome)) return []
  const wording = REPORT_WORDING[outcome]
  const window = nextVisit(input, ticket)
  const wordingFor = (c: CaseState): WordingResult => {
    const params: Record<string, string> = window === undefined ? { by: by(input, c, ticket) } : { when: when(input, c, window) }
    return { key: window === undefined ? wording.open : wording.window, params }
  }
  return tellCases(input, ticket, wordingFor)
}

/** Merging only changes what the guest should know when several flats share the work. */
function coversSeveralFlats(input: ReactionInput, ticket: TicketState): boolean {
  if (ticket.scope.level === 'building') return true
  const units = new Set(ticket.caseIds.map((id) => caseOf(input.world, id)?.unitId).filter((unit) => unit !== undefined))
  return units.size > 1
}

export function onTicketMerged(input: ReactionInput<TicketMerged>): NewEvent[] {
  const survivor = ticketOf(input, input.event.payload.survivorTicketId)
  if (survivor === undefined || !coversSeveralFlats(input, survivor)) return []
  const window = isValidWindow(survivor.window) && Date.parse(survivor.window.from) > nowOf(input.deps).getTime() ? survivor.window : undefined
  // Waiting always comes with a time: the planned visit if the system holds one, else when the guest hears next.
  const wording: Wording = (c) => {
    const together = say('mergedTogether', c.language)
    const params: Record<string, string> = window === undefined ? { together, by: by(input, c, survivor) } : { together, when: when(input, c, window) }
    return { key: window === undefined ? 'mergedOpen' : 'mergedWindow', params }
  }
  // A case hears about the merge once, however many tickets later join it.
  const toldBefore = (c: CaseState): boolean =>
    c.transcript.some((e) => e.from === 'agent' && e.relatesTo?.ticketId === survivor.id && e.text.includes(say('mergedTogether', c.language)))
  return tellCases(input, survivor, wording, toldBefore)
}

export function onTicketDispatchFailed(input: ReactionInput<TicketDispatchFailed>): NewEvent[] {
  const ticket = ticketOf(input, input.event.payload.ticketId)
  if (ticket === undefined) return []
  return tellCases(input, ticket, (c) => ({ key: 'dispatchFailed', params: { by: by(input, c, ticket) } }))
}
