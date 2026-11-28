/**
 * Local types of the day replayer. Wire types come from the shared contract src/core/contracts/sim.ts.
 */
import type { SIM_ROUTES, SimObservation, SimWorldEvent } from '../../src/core/contracts/sim.ts'

export type * from '../../src/core/contracts/sim.ts'

/** Same paths as the contract's SIM_ROUTES (copied as values; the contract is imported type-only). */
export const ROUTES = {
  clock: { method: 'POST', path: '/api/dev/sim/clock' },
  event: { method: 'POST', path: '/api/dev/sim/event' },
  observe: { method: 'GET', path: '/api/dev/sim/observe' },
  reset: { method: 'POST', path: '/api/dev/sim/reset' },
} as const satisfies typeof SIM_ROUTES

/** One event of the day: the contract event plus what the replayer needs to show and decide. */
export interface TimelineEvent extends SimWorldEvent {
  /** Position in situations.json, the "<index>" of the id. */
  index: number
  situationTitle: string
  /** The "If ..." clause without "If" and without the colon, e.g. "someone calls Haustechnik Kowalczyk". */
  condition: string | null
  /** The original sentence from the pack, unchanged (shown next to the rule). */
  original: string
}

export interface Situation {
  id: string
  title: string
  whatIsGoingOn: string
  unitResourceIds: string[]
  reservationResourceIds: string[]
  events: TimelineEvent[]
}

export interface Timeline {
  snapshot: string
  situations: Situation[]
  /** All events, sorted by time (then situation, then index). */
  events: TimelineEvent[]
  clusters: { id: string; label: string; situationIds: string[] }[]
}

// ---------------------------------------------------------------------------------------------
// Conditions
// ---------------------------------------------------------------------------------------------

/**
 * fire: deliver now; skip: will not happen; wait: not (yet) true, look again later until the deadline;
 * ask: cannot be decided from the observation, the operator decides.
 */
export type Verdict = 'fire' | 'skip' | 'wait' | 'ask'

export interface RuleDecision {
  verdict: Verdict
  reason: string
}

export interface RuleContext {
  event: TimelineEvent
  /** Current simulated time (ms since epoch). */
  now: number
  timeline: Timeline
  /** Ids of events already delivered. */
  delivered: ReadonlySet<string>
}

export interface ConditionRule {
  eventId: string
  /** The original "If ...:" sentence, kept next to the rule on purpose. */
  sentence: string
  /** What the rule checks, in plain words (shown on the replay screen). */
  explains: string
  /** After this instant a "wait" becomes "skip". */
  deadline?: string
  decide(obs: SimObservation, ctx: RuleContext): RuleDecision
}

// ---------------------------------------------------------------------------------------------
// Replay state
// ---------------------------------------------------------------------------------------------

export type EventStatus = 'pending' | 'waiting' | 'asking' | 'delivered' | 'skipped' | 'failed'

export interface Change {
  kind: 'ticket_new' | 'ticket_changed' | 'case_new' | 'case_changed' | 'message' | 'contacted' | 'question_new' | 'question_changed'
  /** ticketId, caseId, questionId, or a derived key for messages and contacts. */
  key: string
  summary: string
  fields?: string[]
  reason?: string
}

export interface EventView {
  event: TimelineEvent
  status: EventStatus
  decision: RuleDecision | null
  override: 'fire' | 'skip' | null
  /** Simulated instant the event was delivered (can be later than event.at if a condition waited). */
  deliveredAt: string | null
  response: { ok: boolean; reason?: string; caseIds: string[] } | null
  changes: Change[]
}

export interface ReplaySnapshot {
  now: string
  running: boolean
  /** Simulated minutes per real second. */
  speed: number
  selected: string[]
  target: string
  events: EventView[]
  observation: SimObservation | null
  /** Changes caused by the most recent delivery (to highlight on screen). */
  lastChanges: Change[]
  lastEventId: string | null
  log: { at: string; text: string }[]
  error: string | null
}
