import { describe, expect, it } from 'vitest'
import type { CaseStatus, EventPayload, TicketStatus } from '@core/contracts'
import {
  ALLOW,
  B1,
  BUILDING_SCOPE,
  C1,
  C2,
  CON1,
  CON2,
  D1,
  E1,
  K1,
  M1,
  MODEL,
  P1,
  Q1,
  RES1,
  S1,
  T1,
  T2,
  U1,
  U2,
  UNIT_KNOWLEDGE,
  WINDOW,
  after,
  brief,
  deepFreeze,
  eur,
  fact,
  guestMessage,
  history,
  mediaReceived,
  message,
  opened,
  outboundRequested,
  planProposed,
  questionAsked,
  ticketCreated,
  time,
} from './fixtures'
import { stateApi } from './index'

/**
 * A dripping tap, from the first message to the resolved case. One line per event: what happens, and the
 * status of the case and of the ticket afterwards.
 */
const DRIPPING_TAP: [EventPayload, CaseStatus, TicketStatus | null][] = [
  [opened(C1), 'open', null],
  [guestMessage(C1, { messageId: message('g1'), text: 'Der Wasserhahn im Bad tropft' }), 'open', null],
  [{ type: 'case.classified', caseId: C1, playbookId: 'tap', category: 'tap', confidence: 0.94, model: MODEL }, 'open', null],
  [
    { type: 'facts.asserted', caseId: C1, assertions: [fact('tap.location', 'bathroom', 'inferred', time(4))], source: 'perception', guestSummary: ['Der Wasserhahn im Bad tropft'], tone: 'calm', wantsHuman: false, model: MODEL },
    'open',
    null,
  ],
  [
    { type: 'decision.recorded', caseId: C1, decisionId: D1, allowed: [{ type: 'instruct_guest', stepId: 'close_fully' }], chosen: { type: 'instruct_guest', stepId: 'close_fully' }, confidence: 0.9, rationale: 'self-help first', model: MODEL, policy: ALLOW, executed: true },
    'open',
    null,
  ],
  [{ type: 'self_help.attempted', caseId: C1, stepId: 'close_fully', attempt: 1, via: 'chat' }, 'open', null],
  [
    { type: 'agent.message_sent', caseId: C1, messageId: message('a1'), kind: 'instruction', text: 'Bitte drehen Sie den Hahn einmal ganz zu.', relatesTo: { stepId: 'close_fully' } },
    'waiting_guest',
    null,
  ],
  [{ type: 'self_help.result', caseId: C1, stepId: 'close_fully', worked: false, observation: 'tropft weiter', via: 'guest_report' }, 'open', null],
  [{ type: 'facts.asserted', caseId: C1, assertions: [fact('tap.drips_after_closing', true, 'inferred', time(9))], source: 'guest_answer' }, 'open', null],
  [mediaReceived(C1, M1), 'open', null],
  [
    { type: 'media.analyzed', caseId: C1, mediaId: M1, purpose: 'damage', verdict: 'significant', sameRoom: null, findings: [{ label: 'drops at the spout', severity: 'defect', mediaId: M1, alsoInReference: null }], comparedWith: [], openPoints: [], model: MODEL },
    'open',
    null,
  ],
  [planProposed(C1), 'waiting_guest', null],
  [{ type: 'plan.confirmed', caseId: C1, planId: P1, version: 1, answers: { access: 'yes' } }, 'open', null],
  [
    {
      type: 'facts.asserted',
      caseId: C1,
      assertions: [fact('tap.drips_after_closing', true, 'guest_confirmed', time(14)), fact('access.mode', 'entry_consented', 'guest_confirmed', time(14))],
      source: 'plan_confirmation',
    },
    'open',
    null,
  ],
  [ticketCreated(T1, [C1]), 'open', 'open'],
  [{ type: 'ticket.dispatch_requested', ticketId: T1, contractorId: CON1, effectId: E1 }, 'open', 'dispatching'],
  [outboundRequested(E1), 'open', 'dispatching'],
  [{ type: 'outbound.delivered', effectId: E1, providerMessageId: 'wamid.job.1' }, 'open', 'dispatching'],
  [{ type: 'ticket.dispatched', ticketId: T1, contractorId: CON1, channelMessageId: 'wamid.job.1' }, 'waiting_contractor', 'dispatched'],
  [
    { type: 'contractor.message_received', contractorId: CON1, messageId: message('c1'), ticketId: T1, text: 'Mache ich, morgen um zehn', wasVoice: true, mediaIds: [], channelMessageId: 'wamid.reply.1', replyToChannelMessageId: 'wamid.job.1' },
    'waiting_contractor',
    'dispatched',
  ],
  [{ type: 'ticket.accepted', ticketId: T1, contractorId: CON1 }, 'waiting_contractor', 'accepted'],
  [{ type: 'ticket.scheduled', ticketId: T1, window: WINDOW, source: 'contractor' }, 'waiting_contractor', 'scheduled'],
  [
    { type: 'agent.message_sent', caseId: C1, messageId: message('a2'), kind: 'status', text: 'Der Installateur kommt morgen zwischen 10 und 12 Uhr.', relatesTo: { ticketId: T1 } },
    'waiting_contractor',
    'scheduled',
  ],
  [
    {
      type: 'ticket.work_reported',
      ticketId: T1,
      contractorId: CON1,
      outcome: 'done',
      details: { cause: 'worn cartridge', workDone: 'cartridge replaced', learned: [{ attributeKey: 'bathroom.tap.model', value: 'Grohe Eurosmart, new cartridge' }] },
      sourceMessageId: message('c2'),
      confidence: 0.93,
      model: MODEL,
    },
    'open',
    'done_unconfirmed',
  ],
  [
    { type: 'knowledge.stored', knowledgeId: K1, kind: 'fact', key: 'bathroom.tap.model', value: 'Grohe Eurosmart, new cartridge', scope: UNIT_KNOWLEDGE, author: { kind: 'contractor', contractorId: CON1 }, trust: 'reported', sourceTicketId: T1 },
    'open',
    'done_unconfirmed',
  ],
  [{ type: 'resolution.check_sent', caseId: C1, ticketIds: [T1] }, 'open', 'done_unconfirmed'],
  [{ type: 'agent.message_sent', caseId: C1, messageId: message('a3'), kind: 'check', text: 'Ist der Wasserhahn jetzt dicht?' }, 'waiting_guest', 'done_unconfirmed'],
  [{ type: 'resolution.reported', caseId: C1, worked: true }, 'open', 'done_unconfirmed'],
  [{ type: 'ticket.closed', ticketId: T1, reason: 'guest_confirmed' }, 'open', 'closed'],
  [{ type: 'case.resolved', caseId: C1, confirmedBy: 'guest' }, 'resolved', 'closed'],
]

describe('a dripping tap, end to end', () => {
  const log = history(DRIPPING_TAP.map(([payload]) => payload))

  it('moves the case and the ticket through the expected statuses', () => {
    let world = stateApi.empty()
    DRIPPING_TAP.forEach(([, caseStatus, ticketStatus], index) => {
      world = stateApi.apply(deepFreeze(world), deepFreeze(log[index]))
      const step = `after event ${index + 1} (${log[index].payload.type})`
      expect(world.seq, step).toBe(index + 1)
      expect(world.cases[C1].status, step).toBe(caseStatus)
      expect(Object.values(world.tickets)[0]?.status ?? null, step).toBe(ticketStatus)
    })
  })

  it('ends with a resolved case that carries the whole story', () => {
    const world = stateApi.replay(log)
    const confirmedDrip = fact('tap.drips_after_closing', true, 'guest_confirmed', time(14))

    expect(world.seq).toBe(30)
    expect(world.cases[C1]).toStrictEqual({
      id: C1,
      reservationId: RES1,
      unitId: U1,
      buildingId: B1,
      channel: 'web',
      source: 'guest',
      language: 'de',
      status: 'resolved',
      owner: { kind: 'agent' },
      playbookId: 'tap',
      category: 'tap',
      classificationConfidence: 0.94,
      facts: {
        'tap.location': fact('tap.location', 'bathroom', 'inferred', time(4)),
        'tap.drips_after_closing': confirmedDrip,
        'access.mode': fact('access.mode', 'entry_consented', 'guest_confirmed', time(14)),
      },
      factHistory: [
        fact('tap.location', 'bathroom', 'inferred', time(4)),
        fact('tap.drips_after_closing', true, 'inferred', time(9)),
        confirmedDrip,
        fact('access.mode', 'entry_consented', 'guest_confirmed', time(14)),
      ],
      guestSummary: ['Der Wasserhahn im Bad tropft'],
      tone: 'calm',
      wantsHuman: false,
      transcript: [
        { id: message('g1'), from: 'guest', text: 'Der Wasserhahn im Bad tropft', at: time(2), via: 'chat', mediaIds: [] },
        { id: message('a1'), from: 'agent', text: 'Bitte drehen Sie den Hahn einmal ganz zu.', at: time(7), kind: 'instruction', mediaIds: [], relatesTo: { stepId: 'close_fully' } },
        { id: message('a2'), from: 'agent', text: 'Der Installateur kommt morgen zwischen 10 und 12 Uhr.', at: time(23), kind: 'status', mediaIds: [], relatesTo: { ticketId: T1 } },
        { id: message('a3'), from: 'agent', text: 'Ist der Wasserhahn jetzt dicht?', at: time(27), kind: 'check', mediaIds: [] },
      ],
      notes: [],
      issueKeys: [],
      media: [
        {
          mediaId: M1,
          kind: 'photo',
          origin: 'guest',
          capturedLive: true,
          at: time(10),
          label: 'tap',
          analysis: {
            purpose: 'damage',
            verdict: 'significant',
            sameRoom: null,
            findings: [{ label: 'drops at the spout', severity: 'defect', mediaId: M1, alsoInReference: null }],
            openPoints: [],
          },
        },
      ],
      plan: { ...planState(), status: 'confirmed', answers: { access: 'yes' }, proposedAt: time(12), confirmedAt: time(13), confirmationEventId: 'event_13' },
      selfHelp: [{ stepId: 'close_fully', attempt: 1, at: time(6), via: 'chat', worked: false, observation: 'tropft weiter' }],
      ticketIds: [T1],
      questionIds: [],
      compensation: [],
      systemActions: [],
      verifications: [],
      signals: [],
      serviceFollowUp: { at: time(30), phase: 'scheduled' },
      resolution: {
        reopenCount: 0, checkSentAt: time(26), reportedWorked: true, resolvedAt: time(30), confirmedBy: 'guest',
        workCheck: { id: 'event_26', jobs: [{ ticketId: T1, reportCount: 1 }], guestInputCount: 2 },
      },
      guestContactCount: 1,
      guestInputsAtDecision: 2,
      lastDecision: { decisionId: D1, chosen: { type: 'instruct_guest', stepId: 'close_fully' }, executed: true, at: time(5) },
      openedAt: time(1),
      lastGuestActivityAt: time(28),
      lastAgentActivityAt: time(27),
      lastSeq: 30,
    })
  })

  it('ends with a closed ticket that tells the craftsman and the back office everything', () => {
    const world = stateApi.replay(log)
    const created = ticketCreated(T1, [C1])

    expect(world.tickets[T1]).toStrictEqual({
      id: T1,
      caseIds: [C1],
      scope: created.scope,
      team: 'maintenance',
      skill: 'plumbing',
      category: 'tap',
      title: created.title,
      guestLabel: created.guestLabel,
      priority: 'normal',
      dueBy: created.dueBy,
      needsAccess: true,
      brief: brief(),
      derivedFrom: created.derivedFrom,
      dedupeKey: created.dedupeKey,
      status: 'closed',
      contractorId: CON1,
      declinedBy: [],
      channelMessageIds: ['wamid.job.1'],
      window: WINDOW,
      reports: [
        {
          at: time(24),
          contractorId: CON1,
          outcome: 'done',
          details: { cause: 'worn cartridge', workDone: 'cartridge replaced', learned: [{ attributeKey: 'bathroom.tap.model', value: 'Grohe Eurosmart, new cartridge' }] },
        },
      ],
      remindersSent: 0,
      closedReason: 'guest_confirmed',
      changes: [],
      createdAt: time(15),
      updatedAt: time(29),
      dispatchedAt: time(19),
      acceptedAt: time(21),
      closedAt: time(29),
    })
    expect(world.effects[E1]).toStrictEqual({ id: E1, request: outboundRequested(E1), status: 'delivered', providerMessageId: 'wamid.job.1', requestedAt: time(17) })
    expect(world.knowledge[K1]).toMatchObject({ key: 'bathroom.tap.model', trust: 'reported', sourceTicketId: T1, retired: false, at: time(25) })
    expect(world.questions).toStrictEqual({})
    expect(world.approvedRules).toStrictEqual([])
  })

  it('answers the selectors from that world', () => {
    const world = stateApi.replay(log)
    expect(stateApi.ticketsOfCase(world, C1)).toStrictEqual([world.tickets[T1]])
    expect(stateApi.openQuestionsOfCase(world, C1)).toStrictEqual([])
    expect(stateApi.casesOfReservation(world, RES1)).toStrictEqual([world.cases[C1]])
    expect(stateApi.compensationGranted(world, { reservationId: RES1 })).toStrictEqual(eur(0))
  })

  it('reopens when the guest reports the same problem again', () => {
    const again = after(
      stateApi.replay(log),
      guestMessage(C1, { messageId: message('g2'), text: 'Es tropft schon wieder' }),
      // A model reads the confirmed fact out of the new message once more: it stays confirmed.
      { type: 'facts.asserted', caseId: C1, assertions: [fact('tap.drips_after_closing', true, 'inferred', time(32))], source: 'perception', tone: 'frustrated' },
    )
    expect(again.cases[C1].status).toBe('resolved')
    expect(again.cases[C1].facts['tap.drips_after_closing'].provenance).toBe('guest_confirmed')

    const reopened = after(
      again,
      { type: 'case.reopened', caseId: C1, reason: 'guest_reported_again' },
      { type: 'signal.raised', caseId: C1, signal: 'reopened_after_done', level: 1, evidence: 'reported again after the repair' },
      { type: 'ticket.reopened', ticketId: T1, reason: 'reported again after the repair' },
    )
    expect(reopened.cases[C1]).toMatchObject({ status: 'open', tone: 'frustrated', guestContactCount: 2, resolution: { reopenCount: 1 } })
    expect(reopened.cases[C1].resolution).toStrictEqual({ reopenCount: 1 })
    expect(reopened.tickets[T1].status).toBe('open')
    expect(reopened.tickets[T1].reports).toHaveLength(1)
    expect('closedAt' in reopened.tickets[T1]).toBe(false)
  })
})

function planState() {
  const proposed = planProposed(C1)
  return {
    planId: proposed.planId,
    version: proposed.version,
    understanding: proposed.understanding,
    steps: proposed.steps,
    asks: proposed.asks,
    basedOnFacts: proposed.basedOnFacts,
    findingMediaIds: proposed.findingMediaIds,
  }
}

describe('a question to the back office and a handover', () => {
  it('waits for the answer, then for a person, and comes back to the agent', () => {
    const asked = after(stateApi.empty(), opened(C1), guestMessage(C1), ticketCreated(T1, [C1]), questionAsked(Q1, [C1], { ticketId: T1 }))
    expect(asked.cases[C1].status).toBe('waiting_staff')
    expect(stateApi.openQuestionsOfCase(asked, C1).map((question) => question.id)).toStrictEqual([Q1])
    expect(asked.questions[Q1].ticketId).toBe(T1)

    const answered = after(asked, {
      type: 'question.answered',
      questionId: Q1,
      staffId: S1,
      via: 'voice',
      answerText: 'Grohe Eurosmart',
      understoodAs: 'The tap is a Grohe Eurosmart.',
      value: 'Grohe Eurosmart',
      store: { as: 'fact', scope: UNIT_KNOWLEDGE },
    })
    expect(answered.cases[C1].status).toBe('open')
    expect(stateApi.openQuestionsOfCase(answered, C1)).toStrictEqual([])

    const handed = after(
      answered,
      { type: 'human.requested', caseId: C1 },
      { type: 'case.handed_over', caseId: C1, reason: 'guest_requested', summary: ['Dripping tap', 'Plumber not yet dispatched'] },
      { type: 'case.taken_over', caseId: C1, staffId: S1 },
      { type: 'staff.message_sent', caseId: C1, staffId: S1, messageId: message('s1'), text: 'Guten Tag, ich übernehme das für Sie.' },
      { type: 'ticket.dispatched', ticketId: T1, contractorId: CON1, channelMessageId: 'wamid.job.2' },
    )
    expect(handed.cases[C1]).toMatchObject({ status: 'handed_over', owner: { kind: 'staff', staffId: S1 }, wantsHuman: true })
    expect(handed.tickets[T1].status).toBe('dispatched')

    const returned = after(handed, { type: 'case.returned_to_agent', caseId: C1, staffId: S1, note: 'plumber is on the way' })
    expect(returned.cases[C1]).toMatchObject({ status: 'open', owner: { kind: 'agent' }, wantsHuman: false })

    const waiting = after(returned, { type: 'ticket.accepted', ticketId: T1, contractorId: CON1 })
    expect(waiting.cases[C1].status).toBe('waiting_contractor')
  })
})

describe('one incident, two apartments', () => {
  it('merges two tickets into one for the building and keeps both cases informed', () => {
    const reported = after(
      stateApi.empty(),
      opened(C1),
      opened(C2, { unitId: U2 }),
      ticketCreated(T1, [C1]),
      ticketCreated(T2, [C2], { scope: { level: 'unit', unitId: U2, buildingId: B1 } }),
      { type: 'ticket.dispatched', ticketId: T1, contractorId: CON1, channelMessageId: 'wamid.job.1' },
    )
    expect(reported.cases[C1].status).toBe('waiting_contractor')
    expect(reported.cases[C2].status).toBe('open')

    const merged = after(reported, { type: 'ticket.merged', survivorTicketId: T1, mergedTicketIds: [T2], scope: BUILDING_SCOPE, reason: 'two reports of no hot water within an hour' })
    expect(merged.tickets[T1]).toMatchObject({ status: 'dispatched', scope: BUILDING_SCOPE, caseIds: [C1, C2] })
    expect(merged.tickets[T2]).toMatchObject({ status: 'closed', mergedInto: T1, closedReason: 'merged' })
    expect(stateApi.ticketsOfCase(merged, C2).map((ticket) => ticket.id)).toStrictEqual([T2, T1])

    const declined = after(merged, { type: 'ticket.declined', ticketId: T1, contractorId: CON1, reason: 'not today' })
    expect(declined.cases[C1].status).toBe('open')
    expect(declined.cases[C2].status).toBe('open')

    const accepted = after(
      declined,
      { type: 'ticket.dispatch_requested', ticketId: T1, contractorId: CON2, effectId: E1 },
      { type: 'ticket.dispatched', ticketId: T1, contractorId: CON2, channelMessageId: 'wamid.job.2' },
      { type: 'ticket.accepted', ticketId: T1, contractorId: CON2 },
    )
    expect(accepted.tickets[T1]).toMatchObject({ status: 'accepted', contractorId: CON2, declinedBy: [CON1], channelMessageIds: ['wamid.job.1', 'wamid.job.2'] })
    expect(accepted.cases[C1].status).toBe('waiting_contractor')
    expect(accepted.cases[C2].status).toBe('waiting_contractor')

    const done = after(accepted, { type: 'ticket.work_reported', ticketId: T1, contractorId: CON2, outcome: 'done', details: { workDone: 'boiler restarted' }, sourceMessageId: message('c9'), confidence: 0.9 })
    expect(done.cases[C1].status).toBe('open')
    expect(done.cases[C2].status).toBe('open')
    expect([done.cases[C1].lastSeq, done.cases[C2].lastSeq]).toStrictEqual([done.seq, done.seq])
  })
})
