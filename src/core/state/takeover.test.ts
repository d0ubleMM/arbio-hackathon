import { describe, expect, it } from 'vitest'
import type { CaseStatus, EventPayload, TicketStatus } from '@core/contracts'
import {
  C1,
  CON1,
  K1,
  P1,
  T1,
  UNIT_KNOWLEDGE,
  WINDOW,
  deepFreeze,
  fact,
  guestMessage,
  history,
  message,
  opened,
  planProposed,
  ticketCreated,
  time,
} from './fixtures'
import { stateApi } from './index'

/**
 * A conversation taken over at start: the guest wrote to the channel manager before the system ran, the
 * history is imported, and the case runs from there to the confirmed fix.
 */
const TAKEN_OVER: [EventPayload, CaseStatus, TicketStatus | null][] = [
  [opened(C1, { channel: 'channel_manager', source: 'import', language: 'en' }), 'open', null],
  [
    {
      type: 'case.history_imported',
      caseId: C1,
      source: 'channel_manager',
      messages: [
        { at: time(-180), from: 'guest', text: 'The bathroom tap keeps dripping.', attachments: ['tap.jpg'] },
        { at: time(-179), from: 'automation', sentBy: 'Auto-reply', text: 'Thanks, we will get back to you.', attachments: [] },
        { at: time(-90), from: 'staff', sentBy: 'Lena', text: 'We will send someone.', attachments: [] },
      ],
    },
    'open',
    null,
  ],
  [
    {
      type: 'facts.asserted',
      caseId: C1,
      assertions: [fact('tap.location', 'bathroom', 'inferred', time(3)), fact('tap.drips_after_closing', true, 'inferred', time(3))],
      source: 'perception',
      guestSummary: ['The bathroom tap keeps dripping'],
      tone: 'frustrated',
    },
    'open',
    null,
  ],
  [planProposed(C1), 'waiting_guest', null],
  [{ type: 'plan.confirmed', caseId: C1, planId: P1, version: 1, answers: { access: 'yes' } }, 'open', null],
  [
    {
      type: 'facts.asserted',
      caseId: C1,
      assertions: [fact('tap.drips_after_closing', true, 'guest_confirmed', time(6)), fact('access.mode', 'entry_consented', 'guest_confirmed', time(6))],
      source: 'plan_confirmation',
    },
    'open',
    null,
  ],
  [ticketCreated(T1, [C1]), 'open', 'open'],
  [{ type: 'ticket.dispatched', ticketId: T1, contractorId: CON1, channelMessageId: 'wamid.job.1' }, 'waiting_contractor', 'dispatched'],
  [{ type: 'ticket.accepted', ticketId: T1, contractorId: CON1 }, 'waiting_contractor', 'accepted'],
  [
    {
      type: 'ticket.work_reported',
      ticketId: T1,
      contractorId: CON1,
      outcome: 'done',
      details: { workDone: 'cartridge replaced', learned: [{ attributeKey: 'bathroom.tap.model', value: 'Grohe Eurosmart' }] },
      sourceMessageId: message('c1'),
      confidence: 0.9,
    },
    'open',
    'done_unconfirmed',
  ],
  [
    { type: 'knowledge.stored', knowledgeId: K1, kind: 'fact', key: 'bathroom.tap.model', value: 'Grohe Eurosmart', scope: UNIT_KNOWLEDGE, author: { kind: 'contractor', contractorId: CON1 }, trust: 'reported', sourceTicketId: T1 },
    'open',
    'done_unconfirmed',
  ],
  [{ type: 'resolution.check_sent', caseId: C1, ticketIds: [T1] }, 'open', 'done_unconfirmed'],
  [{ type: 'agent.message_sent', caseId: C1, messageId: message('a1'), kind: 'check', text: 'Is the tap fixed now?' }, 'waiting_guest', 'done_unconfirmed'],
  [guestMessage(C1, { messageId: message('g1'), text: 'Yes, it is dry now, thanks!' }), 'open', 'done_unconfirmed'],
  [{ type: 'resolution.reported', caseId: C1, worked: true }, 'open', 'done_unconfirmed'],
  [{ type: 'ticket.closed', ticketId: T1, reason: 'guest_confirmed' }, 'open', 'closed'],
  [{ type: 'case.resolved', caseId: C1, confirmedBy: 'guest' }, 'resolved', 'closed'],
]

describe('a conversation taken over at start, end to end', () => {
  const log = history(TAKEN_OVER.map(([payload]) => payload))

  it('moves the case and the ticket through the expected statuses, without touching its input', () => {
    let world = stateApi.empty()
    TAKEN_OVER.forEach(([, caseStatus, ticketStatus], index) => {
      world = stateApi.apply(deepFreeze(world), deepFreeze(log[index]))
      const step = `after event ${index + 1} (${log[index].payload.type})`
      expect(world.seq, step).toBe(index + 1)
      expect(world.cases[C1].status, step).toBe(caseStatus)
      expect(world.tickets[T1]?.status ?? null, step).toBe(ticketStatus)
      expect(world.cases[C1].lastSeq, step).toBe(stateApi.refsOf(log[index].payload, world).caseIds.includes(C1) ? index + 1 : world.cases[C1].lastSeq)
    })
  })

  it('ends with a resolved case that keeps the history in front and counts only the live contact', () => {
    const c = stateApi.replay(log).cases[C1]
    expect(c).toMatchObject({
      status: 'resolved',
      source: 'import',
      channel: 'channel_manager',
      tone: 'frustrated',
      guestSummary: ['The bathroom tap keeps dripping'],
      guestContactCount: 1,
      ticketIds: [T1],
      plan: { planId: P1, status: 'confirmed', answers: { access: 'yes' } },
      resolution: { reportedWorked: true, confirmedBy: 'guest', reopenCount: 0, resolvedAt: time(17), checkSentAt: time(12) },
    })
    expect(c.transcript.map((e) => [e.from, e.historical === true])).toStrictEqual([
      ['guest', true],
      ['automation', true],
      ['staff', true],
      ['agent', false],
      ['guest', false],
    ])
    expect(c.facts['tap.drips_after_closing']?.provenance).toBe('guest_confirmed')
    expect(c.facts['tap.location']?.provenance).toBe('inferred')
    // The guest's latest activity is the live report (seq 15), never an imported message.
    expect(c.lastGuestActivityAt).toBe(time(15))
  })

  it('ends with a closed ticket that carries the report and the knowledge it produced', () => {
    const world = stateApi.replay(log)
    expect(world.tickets[T1]).toMatchObject({
      status: 'closed',
      closedReason: 'guest_confirmed',
      contractorId: CON1,
      dispatchedAt: time(8),
      acceptedAt: time(9),
      reports: [{ at: time(10), contractorId: CON1, outcome: 'done', details: { workDone: 'cartridge replaced' } }],
    })
    expect(world.knowledge[K1]).toMatchObject({ trust: 'reported', retired: false, sourceTicketId: T1 })
    expect(stateApi.ticketsOfCase(world, C1).map((t) => t.id)).toStrictEqual([T1])
    expect(stateApi.openQuestionsOfCase(world, C1)).toStrictEqual([])
  })

  it('replays to the same world every time, also after the log went through JSON', () => {
    const first = stateApi.replay(log)
    const second = stateApi.replay(JSON.parse(JSON.stringify(log)))
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
  })

  it('a window from the contractor shows up on the ticket once it is scheduled', () => {
    const world = stateApi.replay([...log.slice(0, 9), ...history([{ type: 'ticket.scheduled', ticketId: T1, window: WINDOW, source: 'contractor' }], 10)])
    expect(world.tickets[T1]).toMatchObject({ status: 'scheduled', window: WINDOW })
    expect(world.cases[C1].status).toBe('waiting_contractor')
  })
})
