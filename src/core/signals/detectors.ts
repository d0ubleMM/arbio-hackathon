import { isConversationTurn } from '../guest-turns'
import type {
  AgentMessageKind,
  CaseState,
  IsoTime,
  QuestionState,
  SignalKind,
  TicketState,
  TicketStatus,
  TranscriptEntry,
} from '@core/contracts'
import { minutesWithinHours } from './office-hours'
import type { SignalThresholds } from './thresholds'

/** The highest level a signal has reached right now, with the internal reason. */
export interface Detection {
  kind: SignalKind
  level: 1 | 2
  evidence: string
}

export interface DetectorInput {
  case: CaseState
  tickets: TicketState[]
  openQuestions: QuestionState[]
  now: Date
  thresholds: SignalThresholds
}

const MINUTE_MS = 60_000

function ms(time: IsoTime | undefined): number | undefined {
  if (time === undefined) return undefined
  const parsed = Date.parse(time)
  return Number.isNaN(parsed) ? undefined : parsed
}

function levelFor(value: number, offer: number, handover: number): 1 | 2 | undefined {
  if (value <= 0) return undefined
  if (value >= handover) return 2
  if (value >= offer) return 1
  return undefined
}

// ---------------------------------------------------------------------------------------------------
// repeat_contact
// ---------------------------------------------------------------------------------------------------

/** Agent messages that wait for the guest: the guest's next message answers them. */
const ASKING_KINDS: readonly AgentMessageKind[] = ['question', 'instruction', 'check', 'offer']
/** Guest messages that are part of a step the agent started, never a new contact. */
const ANSWER_CHANNELS: readonly NonNullable<TranscriptEntry['via']>[] = ['plan_correction', 'live_session']

interface Baseline {
  atMs: number
  label: string
}

/** The latest plan confirmation or resolution check. The check message stays in the transcript after a reopen. */
function baseline(c: CaseState): Baseline | undefined {
  const candidates: Baseline[] = []
  const confirmed = ms(c.plan?.confirmedAt)
  if (confirmed !== undefined) candidates.push({ atMs: confirmed, label: 'the plan was confirmed' })
  const checkSent = ms(c.resolution.checkSentAt)
  if (checkSent !== undefined) candidates.push({ atMs: checkSent, label: 'the resolution check' })
  const lastCheck = c.transcript.findLast((e) => e.from === 'agent' && e.kind === 'check' && e.historical !== true)
  const lastCheckMs = ms(lastCheck?.at)
  if (lastCheckMs !== undefined) candidates.push({ atMs: lastCheckMs, label: 'the resolution check' })
  return candidates.reduce<Baseline | undefined>((latest, b) => (latest === undefined || b.atMs > latest.atMs ? b : latest), undefined)
}

/** Moments the agent asked the guest something outside the transcript: a plan card, an offer of a person. */
function promptsOutsideTranscript(c: CaseState): number[] {
  return [ms(c.plan?.proposedAt), ms(c.humanOffer?.at)].filter((t): t is number => t !== undefined)
}

function isAnswer(entry: TranscriptEntry, previous: TranscriptEntry | undefined, prompts: number[]): boolean {
  if (entry.via !== undefined && ANSWER_CHANNELS.includes(entry.via)) return true
  if (previous?.from === 'agent' && previous.kind !== undefined && ASKING_KINDS.includes(previous.kind)) return true
  const after = ms(previous?.at) ?? Number.NEGATIVE_INFINITY
  const at = ms(entry.at) ?? Number.NEGATIVE_INFINITY
  return prompts.some((p) => p > after && p <= at)
}

/** Guest messages since the baseline that are new contacts. Imported history never counts. */
export function countNewContacts(c: CaseState): { count: number; since: string } {
  const base = baseline(c)
  const prompts = promptsOutsideTranscript(c)
  const live = c.transcript.filter(e => e.historical !== true && isConversationTurn(e))
  let count = 0
  live.forEach((entry, index) => {
    if (entry.from !== 'guest') return
    const at = ms(entry.at)
    if (at === undefined || (base !== undefined && at <= base.atMs)) return
    if (!isAnswer(entry, live[index - 1], prompts)) count += 1
  })
  return { count, since: base?.label ?? 'the case was opened' }
}

export function repeatContact(input: DetectorInput): Detection | undefined {
  const { offer, handover } = input.thresholds.repeatContact
  const { count, since } = countNewContacts(input.case)
  const level = levelFor(count, offer, handover)
  if (level === undefined) return undefined
  const evidence = `${count} new guest messages since ${since} (offer at ${offer}, handover at ${handover})`
  return { kind: 'repeat_contact', level, evidence }
}

// ---------------------------------------------------------------------------------------------------
// reopened_after_done
// ---------------------------------------------------------------------------------------------------

export function reopenedAfterDone(input: DetectorInput): Detection | undefined {
  const { offer, handover } = input.thresholds.reopened
  const reopens = input.case.resolution.reopenCount
  const level = levelFor(reopens, offer, handover)
  if (level === undefined) return undefined
  const evidence = `Reopened ${reopens} ${reopens === 1 ? 'time' : 'times'} after it was marked done`
  return { kind: 'reopened_after_done', level, evidence }
}

// ---------------------------------------------------------------------------------------------------
// window_missed
// ---------------------------------------------------------------------------------------------------

/** A craftsman is expected in these states; afterwards the ticket is done, open again or closed. */
const AWAITING_VISIT: readonly TicketStatus[] = ['dispatched', 'accepted', 'scheduled', 'awaiting_follow_up']

/** Minutes since the window ended without any report from its start on, or undefined if not missed. */
function minutesOverdue(ticket: TicketState, nowMs: number): number | undefined {
  if (ticket.window === undefined || ticket.mergedInto !== undefined || !AWAITING_VISIT.includes(ticket.status)) return undefined
  const from = ms(ticket.window.from)
  const to = ms(ticket.window.to)
  if (from === undefined || to === undefined) return undefined
  const reported = ticket.reports.some((r) => (ms(r.at) ?? Number.NEGATIVE_INFINITY) >= from)
  if (reported) return undefined
  const overdue = (nowMs - to) / MINUTE_MS
  return overdue > 0 ? overdue : undefined
}

export function windowMissed(input: DetectorInput): Detection | undefined {
  const { offerAfterMinutes, handoverAfterMinutes } = input.thresholds.windowMissed
  const nowMs = input.now.getTime()
  let worst: { ticket: TicketState; overdue: number } | undefined
  for (const ticket of input.tickets) {
    const overdue = minutesOverdue(ticket, nowMs)
    if (overdue !== undefined && (worst === undefined || overdue > worst.overdue)) worst = { ticket, overdue }
  }
  if (worst === undefined || worst.overdue <= offerAfterMinutes) return undefined
  const level = worst.overdue >= handoverAfterMinutes ? 2 : 1
  const minutes = Math.floor(worst.overdue)
  const evidence = `Ticket ${worst.ticket.id} (${worst.ticket.team}): window ended ${minutes} min ago, no report from the craftsman`
  return { kind: 'window_missed', level, evidence }
}

// ---------------------------------------------------------------------------------------------------
// negative_tone
// ---------------------------------------------------------------------------------------------------

export function negativeTone(input: DetectorInput): Detection | undefined {
  if (input.case.tone !== 'frustrated') return undefined
  return { kind: 'negative_tone', level: 1, evidence: 'The guest sounds frustrated' }
}

// ---------------------------------------------------------------------------------------------------
// long_wait
// ---------------------------------------------------------------------------------------------------

export function longWait(input: DetectorInput): Detection | undefined {
  if (input.case.status !== 'waiting_staff') return undefined
  const oldest = input.openQuestions.reduce<QuestionState | undefined>(
    (first, q) => (first === undefined || q.askedAt < first.askedAt ? q : first),
    undefined,
  )
  const askedMs = ms(oldest?.askedAt)
  if (oldest === undefined || askedMs === undefined) return undefined
  const { longWaitMinutes, backOffice } = input.thresholds
  const waited = minutesWithinHours(new Date(askedMs), input.now, backOffice)
  if (waited <= longWaitMinutes) return undefined
  const hours = `${backOffice.from}-${backOffice.to} ${backOffice.timezone}`
  const evidence = `Waiting ${Math.floor(waited)} min for the back office on question ${oldest.id} (counted within ${hours}; limit ${longWaitMinutes} min)`
  return { kind: 'long_wait', level: 1, evidence }
}

/** In the order the signals are raised when several fire at once. */
export const DETECTORS: readonly ((input: DetectorInput) => Detection | undefined)[] = [
  repeatContact,
  reopenedAfterDone,
  windowMissed,
  negativeTone,
  longWait,
]
