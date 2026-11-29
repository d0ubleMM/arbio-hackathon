import { describe, expect, it } from 'vitest'
import type { AgentMessageKind, CaseStatus, ContractorOutcome, EventPayload, EventType, QuestionId, TicketStatus, WorldState } from '@core/contracts'
import {
  ALL_CASE_STATUSES,
  ALL_TICKET_STATUSES,
  BUILDING_SCOPE,
  C1,
  C2,
  COMP,
  CON1,
  CON2,
  E2,
  EVENT_TYPES,
  M2,
  P1,
  Q1,
  Q2,
  S1,
  SAMPLES,
  T1,
  T2,
  T3,
  U2,
  WINDOW,
  after,
  baseWorld,
  caseIn,
  eur,
  guestMessage,
  mediaReceived,
  message,
  opened,
  planProposed,
  questionAsked,
  ticketCreated,
  ticketIn,
} from './fixtures'

/**
 * The status tables of contracts/state.ts, written out once more as expectations: every row from every
 * starting status. The expected columns are literal on purpose, so that this file states the table
 * independently of status.ts.
 */

type Column = Record<CaseStatus, CaseStatus>

const TO_OPEN: Column = {
  open: 'open',
  waiting_guest: 'open',
  waiting_staff: 'open',
  waiting_contractor: 'open',
  handed_over: 'handed_over',
  resolved: 'resolved',
}

const TO_WAITING_GUEST: Column = {
  open: 'waiting_guest',
  waiting_guest: 'waiting_guest',
  waiting_staff: 'waiting_guest',
  waiting_contractor: 'waiting_guest',
  handed_over: 'handed_over',
  resolved: 'resolved',
}

const TO_WAITING_STAFF: Column = {
  open: 'waiting_staff',
  waiting_guest: 'waiting_staff',
  waiting_staff: 'waiting_staff',
  waiting_contractor: 'waiting_staff',
  handed_over: 'handed_over',
  resolved: 'resolved',
}

/** "... when the case was open". */
const TO_WAITING_CONTRACTOR: Column = {
  open: 'waiting_contractor',
  waiting_guest: 'waiting_guest',
  waiting_staff: 'waiting_staff',
  waiting_contractor: 'waiting_contractor',
  handed_over: 'handed_over',
  resolved: 'resolved',
}

const TO_HANDED_OVER: Column = {
  open: 'handed_over',
  waiting_guest: 'handed_over',
  waiting_staff: 'handed_over',
  waiting_contractor: 'handed_over',
  handed_over: 'handed_over',
  resolved: 'resolved',
}

const TO_RESOLVED: Column = {
  open: 'resolved',
  waiting_guest: 'resolved',
  waiting_staff: 'resolved',
  waiting_contractor: 'resolved',
  // Staff who took a case over may close it themselves.
  handed_over: 'resolved',
  resolved: 'resolved',
}

/** The two ways out of handed_over and resolved. */
const ALWAYS_OPEN: Column = {
  open: 'open',
  waiting_guest: 'open',
  waiting_staff: 'open',
  waiting_contractor: 'open',
  handed_over: 'open',
  resolved: 'open',
}

const UNCHANGED: Column = {
  open: 'open',
  waiting_guest: 'waiting_guest',
  waiting_staff: 'waiting_staff',
  waiting_contractor: 'waiting_contractor',
  handed_over: 'handed_over',
  resolved: 'resolved',
}

const statusOf = (world: WorldState): CaseStatus => world.cases[C1].status

function agentMessage(kind: AgentMessageKind): EventPayload {
  return { type: 'agent.message_sent', caseId: C1, messageId: message(`agent_${kind}`), kind, text: 'Bitte prüfen Sie den Wasserhahn.' }
}

function workReported(outcome: ContractorOutcome): EventPayload {
  return { type: 'ticket.work_reported', ticketId: T1, contractorId: CON1, outcome, details: {}, sourceMessageId: message(`report_${outcome}`), confidence: 0.9 }
}

interface Row {
  name: string
  events: EventPayload[]
  expected: Column
  /** Open questions of the case before the events. Default: one. */
  openQuestions?: QuestionId[]
}

const CASE_ROWS: Row[] = [
  // -> open (the agent's turn)
  { name: 'guest.message_received', events: [guestMessage(C1, { messageId: message('guest_row') })], expected: TO_OPEN },
  { name: 'guest.media_received', events: [mediaReceived(C1, M2)], expected: TO_OPEN },
  { name: 'plan.confirmed', events: [{ type: 'plan.confirmed', caseId: C1, planId: P1, version: 1, answers: {} }], expected: TO_OPEN },
  { name: 'plan.correction_requested', events: [{ type: 'plan.correction_requested', caseId: C1, planId: P1, version: 1, text: 'Küche, nicht Bad' }], expected: TO_OPEN },
  { name: 'resolution.reported (worked)', events: [{ type: 'resolution.reported', caseId: C1, worked: true }], expected: TO_OPEN },
  { name: 'resolution.reported (did not work)', events: [{ type: 'resolution.reported', caseId: C1, worked: false }], expected: TO_OPEN },
  { name: 'self_help.result', events: [{ type: 'self_help.result', caseId: C1, stepId: 'close_fully', worked: null, via: 'live_session' }], expected: TO_OPEN },
  { name: 'human.offer_answered (accepted)', events: [{ type: 'human.offer_answered', caseId: C1, accepted: true }], expected: TO_OPEN },
  { name: 'human.offer_answered (declined)', events: [{ type: 'human.offer_answered', caseId: C1, accepted: false }], expected: TO_OPEN },
  { name: 'compensation.answered', events: [{ type: 'compensation.answered', caseId: C1, ruleId: COMP, accepted: true }], expected: TO_OPEN },
  { name: 'verification.completed (passed)', events: [{ type: 'verification.completed', caseId: C1, purpose: 'entry_consent', ok: true, attempts: 1 }], expected: TO_OPEN },
  { name: 'verification.completed (failed)', events: [{ type: 'verification.completed', caseId: C1, purpose: 'entry_consent', ok: false, attempts: 3 }], expected: TO_OPEN },
  {
    name: 'live.session_completed',
    events: [{ type: 'live.session_completed', caseId: C1, sessionId: 'live_1', endReason: 'guest_ended', summary: [], stillIds: [], clipIds: [], missingEvidence: [] }],
    expected: TO_OPEN,
  },

  // -> waiting_guest
  { name: 'agent.message_sent of kind question', events: [agentMessage('question')], expected: TO_WAITING_GUEST },
  { name: 'agent.message_sent of kind instruction', events: [agentMessage('instruction')], expected: TO_WAITING_GUEST },
  { name: 'agent.message_sent of kind check', events: [agentMessage('check')], expected: TO_WAITING_GUEST },
  { name: 'agent.message_sent of kind offer', events: [agentMessage('offer')], expected: TO_WAITING_GUEST },
  { name: 'plan.proposed', events: [planProposed(C1, { version: 2 })], expected: TO_WAITING_GUEST },
  { name: 'compensation.offered', events: [{ type: 'compensation.offered', caseId: C1, ruleId: COMP, amount: eur(2000) }], expected: TO_WAITING_GUEST },
  { name: 'human.offered', events: [{ type: 'human.offered', caseId: C1, reason: 'negative_tone' }], expected: TO_WAITING_GUEST },
  { name: 'live.session_offered', events: [{ type: 'live.session_offered', caseId: C1, reason: 'agent_suggested', openPoints: [] }], expected: TO_WAITING_GUEST },
  { name: 'verification.requested', events: [{ type: 'verification.requested', caseId: C1, purpose: 'entry_consent', channel: 'sms', effectId: E2 }], expected: TO_WAITING_GUEST },

  // agent messages that ask nothing of the guest are not in the table
  { name: 'agent.message_sent of kind status', events: [agentMessage('status')], expected: UNCHANGED },
  { name: 'agent.message_sent of kind holding', events: [agentMessage('holding')], expected: UNCHANGED },
  { name: 'agent.message_sent of kind closing', events: [agentMessage('closing')], expected: UNCHANGED },
  { name: 'agent.message_sent of kind info', events: [agentMessage('info')], expected: UNCHANGED },
  { name: 'agent.message_sent of kind safety', events: [agentMessage('safety')], expected: UNCHANGED },

  // -> waiting_staff
  { name: 'question.asked that lists the case', events: [questionAsked(Q2, [C1])], expected: TO_WAITING_STAFF },
  { name: 'question.asked that lists the case among others', events: [opened(C2), questionAsked(Q2, [C2, C1])], expected: TO_WAITING_STAFF },
  { name: 'question.asked that lists another case only', events: [opened(C2), questionAsked(Q2, [C2])], expected: UNCHANGED },

  // question.answered / question.withdrawn
  {
    name: 'question.answered, no other open question lists the case',
    events: [{ type: 'question.answered', questionId: Q1, staffId: S1, via: 'tap', answerText: 'ok', understoodAs: 'ok', store: { as: 'none', scope: { level: 'case' } } }],
    expected: TO_OPEN,
  },
  { name: 'question.withdrawn, no other open question lists the case', events: [{ type: 'question.withdrawn', questionId: Q1, reason: 'no_longer_needed' }], expected: TO_OPEN },
  {
    name: 'question.answered while another open question lists the case',
    openQuestions: [Q1, Q2],
    events: [{ type: 'question.answered', questionId: Q1, staffId: S1, via: 'text', answerText: 'ok', understoodAs: 'ok', store: { as: 'none', scope: { level: 'case' } } }],
    expected: UNCHANGED,
  },
  {
    name: 'question.withdrawn while another open question lists the case',
    openQuestions: [Q1, Q2],
    events: [{ type: 'question.withdrawn', questionId: Q2, reason: 'answered_elsewhere' }],
    expected: UNCHANGED,
  },
  {
    name: 'question.withdrawn after the only other question was answered',
    openQuestions: [Q1, Q2],
    events: [
      { type: 'question.answered', questionId: Q2, staffId: S1, via: 'tap', answerText: 'ok', understoodAs: 'ok', store: { as: 'none', scope: { level: 'case' } } },
      { type: 'question.withdrawn', questionId: Q1, reason: 'no_longer_needed' },
    ],
    expected: TO_OPEN,
  },

  // tickets of the case
  { name: 'ticket.dispatched for a ticket of the case', events: [{ type: 'ticket.dispatched', ticketId: T1, contractorId: CON2, channelMessageId: 'wamid.job.row' }], expected: TO_WAITING_CONTRACTOR },
  { name: 'ticket.accepted for a ticket of the case', events: [{ type: 'ticket.accepted', ticketId: T1, contractorId: CON1 }], expected: TO_WAITING_CONTRACTOR },
  { name: 'ticket.scheduled for a ticket of the case', events: [{ type: 'ticket.scheduled', ticketId: T1, window: WINDOW, source: 'contractor' }], expected: TO_WAITING_CONTRACTOR },
  { name: 'ticket.work_reported (done)', events: [workReported('done')], expected: TO_OPEN },
  { name: 'ticket.work_reported (partial)', events: [workReported('partial')], expected: TO_OPEN },
  { name: 'ticket.work_reported (needs_part)', events: [workReported('needs_part')], expected: TO_OPEN },
  { name: 'ticket.work_reported (no_access)', events: [workReported('no_access')], expected: TO_OPEN },
  { name: 'ticket.work_reported (wrong_team)', events: [workReported('wrong_team')], expected: TO_OPEN },
  { name: 'ticket.work_reported (not_done)', events: [workReported('not_done')], expected: TO_OPEN },
  { name: 'ticket.declined', events: [{ type: 'ticket.declined', ticketId: T1, contractorId: CON1 }], expected: TO_OPEN },
  { name: 'ticket.dispatch_failed', events: [{ type: 'ticket.dispatch_failed', ticketId: T1, contractorId: CON1, reason: 'undeliverable' }], expected: TO_OPEN },
  {
    name: 'ticket.accepted for a ticket of another case',
    events: [opened(C2), ticketCreated(T2, [C2]), { type: 'ticket.accepted', ticketId: T2, contractorId: CON1 }],
    expected: UNCHANGED,
  },
  {
    name: 'ticket.declined for a ticket of another case',
    events: [opened(C2), ticketCreated(T2, [C2]), { type: 'ticket.declined', ticketId: T2, contractorId: CON1 }],
    expected: UNCHANGED,
  },
  {
    name: 'ticket.accepted for a ticket the case was linked to later',
    events: [opened(C2), ticketCreated(T2, [C2]), { type: 'ticket.case_linked', ticketId: T2, caseId: C1 }, { type: 'ticket.accepted', ticketId: T2, contractorId: CON1 }],
    expected: TO_WAITING_CONTRACTOR,
  },
  {
    name: 'ticket.work_reported for the survivor of a merge that took in the ticket of the case',
    events: [
      opened(C2),
      ticketCreated(T2, [C2]),
      { type: 'ticket.merged', survivorTicketId: T2, mergedTicketIds: [T1], scope: BUILDING_SCOPE, reason: 'one incident' },
      { type: 'ticket.work_reported', ticketId: T2, contractorId: CON1, outcome: 'done', details: {}, sourceMessageId: message('report_merged'), confidence: 0.9 },
    ],
    expected: TO_OPEN,
  },

  // handover, resolution and the two ways out
  { name: 'case.handed_over', events: [{ type: 'case.handed_over', caseId: C1, reason: 'low_confidence', summary: [] }], expected: TO_HANDED_OVER },
  { name: 'case.taken_over', events: [{ type: 'case.taken_over', caseId: C1, staffId: S1 }], expected: TO_HANDED_OVER },
  { name: 'case.returned_to_agent', events: [{ type: 'case.returned_to_agent', caseId: C1, staffId: S1 }], openQuestions: [Q1], expected: { ...ALWAYS_OPEN, handed_over: 'waiting_staff' } },
  { name: 'case.resolved', events: [{ type: 'case.resolved', caseId: C1, confirmedBy: 'timeout' }], expected: TO_RESOLVED },
  { name: 'case.reopened', events: [{ type: 'case.reopened', caseId: C1, reason: 'staff' }], expected: ALWAYS_OPEN },
]

describe('fixtures', () => {
  it.each(ALL_CASE_STATUSES)('caseIn(%s) is a case in that status', (status) => {
    expect(statusOf(caseIn(status))).toBe(status)
    expect(statusOf(caseIn(status, [Q1, Q2]))).toBe(status)
    expect(statusOf(caseIn(status, []))).toBe(status)
  })

  it.each(ALL_TICKET_STATUSES)('ticketIn(%s) is a ticket in that status', (status) => {
    expect(ticketIn(status).tickets[T1].status).toBe(status)
  })
})

describe('case status table', () => {
  it('case.opened -> open', () => {
    expect(after(caseIn('resolved'), opened(C2)).cases[C2].status).toBe('open')
  })

  describe.each(CASE_ROWS)('$name', ({ events, expected, openQuestions }) => {
    it.each(ALL_CASE_STATUSES)('from %s', (from) => {
      const world = caseIn(from, openQuestions)
      expect(statusOf(after(world, ...events))).toBe(expected[from])
    })
  })

  it('a handed-over case only leaves through case.returned_to_agent, case.resolved or case.reopened; a resolved case only through case.reopened', () => {
    const outOfHandover = CASE_ROWS.filter((row) => row.expected.handed_over !== 'handed_over')
    expect(outOfHandover.map((row) => row.name)).toStrictEqual(['case.returned_to_agent', 'case.resolved', 'case.reopened'])
    const outOfResolved = CASE_ROWS.filter((row) => row.expected.resolved !== 'resolved')
    expect(outOfResolved.map((row) => row.name)).toStrictEqual(['case.returned_to_agent', 'case.reopened'])
  })

  it('keeps a case handed over or resolved through a whole conversation', () => {
    const conversation: EventPayload[] = [
      guestMessage(C1, { messageId: message('held_1') }),
      agentMessage('question'),
      questionAsked(Q2, [C1]),
      { type: 'question.withdrawn', questionId: Q2, reason: 'no_longer_needed' },
      { type: 'ticket.accepted', ticketId: T1, contractorId: CON1 },
      workReported('done'),
      { type: 'resolution.reported', caseId: C1, worked: true },
    ]
    expect(statusOf(after(caseIn('handed_over'), ...conversation))).toBe('handed_over')
    expect(statusOf(after(caseIn('handed_over'), ...conversation, { type: 'case.resolved', caseId: C1, confirmedBy: 'guest' }))).toBe('resolved')
    expect(statusOf(after(caseIn('resolved'), ...conversation, { type: 'case.handed_over', caseId: C1, reason: 'safety', summary: [] }))).toBe('resolved')
  })
})

/** The event types that appear in the case status table of contracts/state.ts. */
const IN_CASE_TABLE: EventType[] = [
  'case.opened',
  'guest.message_received',
  'guest.media_received',
  'plan.confirmed',
  'plan.correction_requested',
  'resolution.reported',
  'self_help.result',
  'human.offer_answered',
  'compensation.answered',
  'verification.completed',
  'live.session_completed',
  'agent.message_sent',
  'plan.proposed',
  'compensation.offered',
  'human.offered',
  'live.session_offered',
  'verification.requested',
  'question.asked',
  'question.answered',
  'question.withdrawn',
  'ticket.dispatched',
  'ticket.accepted',
  'ticket.scheduled',
  'ticket.work_reported',
  'ticket.declined',
  'ticket.dispatch_failed',
  'case.handed_over',
  'case.taken_over',
  'case.returned_to_agent',
  'case.resolved',
  'case.reopened',
]

const NOT_IN_CASE_TABLE = EVENT_TYPES.filter((type) => !IN_CASE_TABLE.includes(type))

/** Brings C1 of baseWorld() (waiting for the back office, Q1 open) into the given status. */
function baseWorldWithCaseIn(status: CaseStatus): WorldState {
  const arrive: Record<CaseStatus, EventPayload[]> = {
    open: [guestMessage(C1, { messageId: message('arrive') })],
    waiting_guest: [planProposed(C1)],
    waiting_staff: [],
    waiting_contractor: [guestMessage(C1, { messageId: message('arrive') }), { type: 'ticket.dispatched', ticketId: T1, contractorId: CON1, channelMessageId: 'wamid.job.0' }],
    handed_over: [{ type: 'case.handed_over', caseId: C1, reason: 'guest_requested', summary: [] }],
    resolved: [{ type: 'case.resolved', caseId: C1, confirmedBy: 'guest' }],
  }
  return after(baseWorld(), ...arrive[status])
}

describe('events that are not in the case status table', () => {
  it('are the other 45 event types', () => {
    expect(NOT_IN_CASE_TABLE).toHaveLength(45)
  })

  describe.each(NOT_IN_CASE_TABLE)('%s', (type) => {
    it.each(ALL_CASE_STATUSES)('leaves a case that is %s as it is', (from) => {
      const world = baseWorldWithCaseIn(from)
      expect(statusOf(world)).toBe(from)

      const next = after(world, SAMPLES[type])
      expect(statusOf(next)).toBe(from)
      expect(next.cases[C2].status).toBe(world.cases[C2].status)
    })
  })
})

// ---------------------------------------------------------------------------------------------------
// Tickets
// ---------------------------------------------------------------------------------------------------

const ticketStatusOf = (world: WorldState): TicketStatus => world.tickets[T1].status

const TICKET_ROWS: { name: string; event: EventPayload; target: TicketStatus }[] = [
  { name: 'ticket.dispatch_requested', event: { type: 'ticket.dispatch_requested', ticketId: T1, contractorId: CON2, effectId: E2 }, target: 'dispatching' },
  { name: 'ticket.dispatched', event: { type: 'ticket.dispatched', ticketId: T1, contractorId: CON2, channelMessageId: 'wamid.job.row' }, target: 'dispatched' },
  { name: 'ticket.dispatch_failed', event: { type: 'ticket.dispatch_failed', ticketId: T1, contractorId: CON2, reason: 'undeliverable' }, target: 'open' },
  { name: 'ticket.accepted', event: { type: 'ticket.accepted', ticketId: T1, contractorId: CON2 }, target: 'accepted' },
  { name: 'ticket.declined', event: { type: 'ticket.declined', ticketId: T1, contractorId: CON2 }, target: 'declined' },
  { name: 'ticket.scheduled', event: { type: 'ticket.scheduled', ticketId: T1, window: WINDOW, source: 'staff' }, target: 'scheduled' },
  { name: 'ticket.work_reported: done', event: workReported('done'), target: 'done_unconfirmed' },
  { name: 'ticket.work_reported: partial', event: workReported('partial'), target: 'awaiting_follow_up' },
  { name: 'ticket.work_reported: needs_part', event: workReported('needs_part'), target: 'awaiting_follow_up' },
  { name: 'ticket.work_reported: no_access', event: workReported('no_access'), target: 'awaiting_follow_up' },
  { name: 'ticket.work_reported: wrong_team', event: workReported('wrong_team'), target: 'open' },
  { name: 'ticket.work_reported: not_done', event: workReported('not_done'), target: 'open' },
  { name: 'ticket.closed', event: { type: 'ticket.closed', ticketId: T1, reason: 'staff_closed' }, target: 'closed' },
  { name: 'ticket.reopened', event: { type: 'ticket.reopened', ticketId: T1, reason: 'reported again' }, target: 'open' },
]

const TICKET_EVENTS_WITHOUT_STATUS: { name: string; event: EventPayload }[] = [
  { name: 'ticket.updated', event: { type: 'ticket.updated', ticketId: T1, changes: { priority: 'emergency' }, reason: 'water damage' } },
  { name: 'ticket.case_linked', event: { type: 'ticket.case_linked', ticketId: T1, caseId: C2 } },
  { name: 'ticket.reminder_sent', event: { type: 'ticket.reminder_sent', ticketId: T1, contractorId: CON1, attempt: 1, effectId: E2 } },
  { name: 'ticket.external_synced', event: { type: 'ticket.external_synced', ticketId: T1, system: 'simulated', externalId: 'EXT-1', operation: 'update' } },
  {
    name: 'contractor.message_received',
    event: { type: 'contractor.message_received', contractorId: CON1, messageId: message('contractor_row'), ticketId: T1, text: 'Bin unterwegs', wasVoice: false, mediaIds: [], channelMessageId: 'wamid.reply.row' },
  },
]

describe('ticket status table', () => {
  it('ticket.created -> open', () => {
    const world = after(ticketIn('closed'), ticketCreated(T3, [C1]))
    expect(world.tickets[T3].status).toBe('open')
    expect(ticketStatusOf(world)).toBe('closed')
  })

  describe.each(TICKET_ROWS)('$name -> $target', ({ event, target }) => {
    it.each(ALL_TICKET_STATUSES)('from %s', (from) => {
      const next = after(ticketIn(from), event)
      expect(ticketStatusOf(next)).toBe(target)
      // Another ticket is never affected.
      expect(next.tickets[T2].status).toBe('open')
    })
  })

  describe.each(TICKET_EVENTS_WITHOUT_STATUS)('$name is not in the table', ({ event }) => {
    it.each(ALL_TICKET_STATUSES)('leaves a ticket that is %s as it is', (from) => {
      expect(ticketStatusOf(after(ticketIn(from), event))).toBe(from)
    })
  })

  describe('ticket.merged', () => {
    it.each(ALL_TICKET_STATUSES)('closes the merged ticket that was %s and sets mergedInto', (from) => {
      const next = after(ticketIn(from), { type: 'ticket.merged', survivorTicketId: T2, mergedTicketIds: [T1], scope: BUILDING_SCOPE, reason: 'one incident' })
      expect(next.tickets[T1].status).toBe('closed')
      expect(next.tickets[T1].mergedInto).toBe(T2)
      expect(next.tickets[T1].closedReason).toBe('merged')
    })

    it.each(ALL_TICKET_STATUSES)('lets a survivor that is %s keep its status', (from) => {
      const next = after(ticketIn(from), { type: 'ticket.merged', survivorTicketId: T1, mergedTicketIds: [T2], scope: BUILDING_SCOPE, reason: 'one incident' })
      expect(ticketStatusOf(next)).toBe(from)
      expect(next.tickets[T1].mergedInto).toBeUndefined()
      expect(next.tickets[T2].status).toBe('closed')
      expect(next.tickets[T2].mergedInto).toBe(T1)
    })
  })

  it('opened(C2) in ticketIn uses another unit', () => {
    expect(ticketIn('open').cases[C2].unitId).toBe(U2)
  })
})
