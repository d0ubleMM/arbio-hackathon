import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { EventEnvelope, EventType, IsoTime, MessageId, WorldState } from '@core/contracts'
import { reduce } from './apply'
import {
  ALLOW,
  B1,
  BUILDING_SCOPE,
  C1,
  C2,
  C3,
  COMP,
  CON1,
  D1,
  E1,
  E2,
  EVENT_TYPES,
  ISSUE1,
  ISSUE2,
  K1,
  K2,
  LATER_WINDOW,
  LOCK1,
  M1,
  M2,
  M3,
  P1,
  Q1,
  Q2,
  R1,
  R2,
  RES1,
  RES2,
  S1,
  SAMPLES,
  T1,
  T2,
  T3,
  U1,
  UNIT_KNOWLEDGE,
  WINDOW,
  X1,
  baseWorld,
  brief,
  envelope,
  eur,
  message,
  time,
} from './fixtures'
import { stateApi } from './index'

/**
 * Every event type is applied once to baseWorld() (seq 15, C1 waiting for the back office, C2 open) and its
 * field rules are checked. CHECKS is keyed by EventType, so a new event type does not compile until it has
 * a check.
 */

interface Ctx {
  before: WorldState
  next: WorldState
  /** Time of the applied event. */
  at: IsoTime
  eventId: EventEnvelope['id']
}

const SEQ = 16

const CHECKS: Record<EventType, (ctx: Ctx) => void> = {
  'case.opened': ({ next, at }) => {
    expect(next.cases[C3]).toStrictEqual({
      id: C3,
      reservationId: RES2,
      unitId: U1,
      buildingId: B1,
      channel: 'voice',
      source: 'guest',
      language: 'en',
      status: 'open',
      owner: { kind: 'agent' },
      playbookId: null,
      category: null,
      facts: {},
      factHistory: [],
      guestSummary: [],
      tone: 'calm',
      wantsHuman: false,
      transcript: [],
      notes: [],
      issueKeys: [],
      media: [],
      selfHelp: [],
      ticketIds: [],
      questionIds: [],
      compensation: [],
      systemActions: [],
      verifications: [],
      signals: [],
      resolution: { reopenCount: 0 },
      guestContactCount: 0,
      openedAt: at,
      lastGuestActivityAt: at,
      lastSeq: SEQ,
    })
  },

  'guest.message_received': ({ before, next, at }) => {
    const c = next.cases[C1]
    expect(c.transcript).toHaveLength(before.cases[C1].transcript.length + 1)
    expect(c.transcript.at(-1)).toStrictEqual({ id: message('guest_2'), from: 'guest', text: 'Es tropft immer noch', at, via: 'voice', mediaIds: [M1] })
    expect(c.guestContactCount).toBe(2)
    expect(c.status).toBe('open')
    expect(c.lastGuestActivityAt).toBe(at)
  },

  'guest.media_received': ({ next, at }) => {
    const c = next.cases[C1]
    expect(c.media).toHaveLength(2)
    expect(c.media[1]).toStrictEqual({ mediaId: M2, kind: 'video', origin: 'guest', capturedLive: false, at, label: 'tap video' })
    expect(c.status).toBe('open')
    expect(c.lastGuestActivityAt).toBe(at)
  },

  'case.classified': ({ before, next }) => {
    const c = next.cases[C1]
    expect(c.playbookId).toBe('tap')
    expect(c.category).toBe('tap')
    expect(c.classificationConfidence).toBe(0.92)
    expect(c.status).toBe(before.cases[C1].status)
  },

  'facts.asserted': ({ before, next }) => {
    const c = next.cases[C1]
    const [drips, location] = SAMPLES['facts.asserted'].assertions
    expect(c.facts).toStrictEqual({ 'tap.drips_after_closing': drips, 'tap.location': location })
    expect(c.factHistory).toStrictEqual([drips, location])
    expect(c.guestSummary).toStrictEqual(['Der Wasserhahn im Bad tropft'])
    expect(c.tone).toBe('frustrated')
    expect(c.wantsHuman).toBe(true)
    expect(c.status).toBe(before.cases[C1].status)
  },

  'media.analyzed': ({ next }) => {
    const sample = SAMPLES['media.analyzed']
    expect(next.cases[C1].media[0].analysis).toStrictEqual({
      purpose: 'damage',
      verdict: 'significant',
      sameRoom: true,
      findings: sample.findings,
      openPoints: ['model of the tap not visible'],
    })
  },

  // Applied to the base world, whose media M1 has no analysis yet: nothing changes. The rules tests cover the
  // confirmation on an analysed picture.
  'finding.confirmed': ({ before, next }) => {
    expect(next.cases[C1].media).toStrictEqual(before.cases[C1].media)
    expect(next.cases[C1].status).toBe(before.cases[C1].status)
  },

  'decision.recorded': ({ before, next, at }) => {
    expect(next.cases[C1].lastDecision).toStrictEqual({ decisionId: D1, chosen: { type: 'propose_plan' }, executed: true, at })
    expect(next.cases[C1].status).toBe(before.cases[C1].status)
    expect(next.cases[C1].lastAgentActivityAt).toBe(before.cases[C1].lastAgentActivityAt)
  },

  'agent.message_sent': ({ next, at }) => {
    const c = next.cases[C1]
    expect(c.transcript.at(-1)).toStrictEqual({
      id: message('agent_1'),
      from: 'agent',
      text: 'Tropft der Wasserhahn auch, wenn Sie ihn ganz zudrehen?',
      at,
      kind: 'question',
      mediaIds: [],
      relatesTo: { factKey: 'tap.drips_after_closing', ticketId: T1 },
    })
    expect(c.status).toBe('waiting_guest')
    expect(c.lastAgentActivityAt).toBe(at)
    expect(c.guestContactCount).toBe(1)
  },

  'self_help.attempted': ({ next, at }) => {
    const c = next.cases[C1]
    expect(c.selfHelp).toHaveLength(2)
    expect(c.selfHelp[1]).toStrictEqual({ stepId: 'close_fully', attempt: 2, at, via: 'live_session' })
    expect(c.lastAgentActivityAt).toBe(at)
  },

  'self_help.result': ({ next, at }) => {
    const c = next.cases[C1]
    expect(c.selfHelp).toStrictEqual([
      { stepId: 'close_fully', attempt: 1, at: time(5), via: 'chat', worked: false, observation: 'still dripping after ten seconds' },
    ])
    expect(c.status).toBe('open')
    expect(c.lastGuestActivityAt).toBe(at)
  },

  'plan.proposed': ({ next, at }) => {
    const sample = SAMPLES['plan.proposed']
    const c = next.cases[C1]
    expect(c.plan).toStrictEqual({
      planId: P1,
      version: 2,
      status: 'proposed',
      understanding: ['Der Wasserhahn in der Küche tropft'],
      steps: sample.steps,
      asks: sample.asks,
      basedOnFacts: ['tap.drips_after_closing'],
      findingMediaIds: [M1],
      answers: {},
      proposedAt: at,
    })
    expect(c.status).toBe('waiting_guest')
    expect(c.lastAgentActivityAt).toBe(at)
  },

  'plan.confirmed': ({ before, next, at, eventId }) => {
    const c = next.cases[C1]
    expect(c.plan).toStrictEqual({ ...before.cases[C1].plan, status: 'confirmed', answers: { access: 'yes' }, confirmedAt: at, confirmationEventId: eventId })
    expect(c.status).toBe('open')
    expect(c.lastGuestActivityAt).toBe(at)
  },

  'plan.correction_requested': ({ before, next, at }) => {
    const c = next.cases[C1]
    expect(c.plan).toStrictEqual({ ...before.cases[C1].plan, status: 'superseded' })
    expect(c.status).toBe('open')
    expect(c.lastGuestActivityAt).toBe(at)
    // The correction text arrives as a guest.message_received of its own.
    expect(c.transcript).toStrictEqual(before.cases[C1].transcript)
  },

  'resolution.check_sent': ({ before, next, at, eventId }) => {
    const c = next.cases[C1]
    expect(c.resolution).toStrictEqual({
      reopenCount: 0, checkSentAt: at,
      workCheck: { id: eventId, jobs: [{ ticketId: T1, reportCount: 0 }], guestInputCount: 2 },
    })
    expect(c.lastAgentActivityAt).toBe(at)
    expect(c.status).toBe(before.cases[C1].status)
  },

  'resolution.reported': ({ next, at }) => {
    const c = next.cases[C1]
    expect(c.resolution).toStrictEqual({ reopenCount: 0, reportedWorked: true })
    expect(c.status).toBe('open')
    expect(c.lastGuestActivityAt).toBe(at)
  },

  'case.resolved': ({ next, at }) => {
    const c = next.cases[C1]
    expect(c.status).toBe('resolved')
    expect(c.resolution).toStrictEqual({ reopenCount: 0, resolvedAt: at, confirmedBy: 'guest' })
  },

  'case.reopened': ({ next }) => {
    const c = next.cases[C1]
    expect(c.status).toBe('open')
    expect(c.resolution).toStrictEqual({ reopenCount: 1 })
  },

  'signal.raised': ({ before, next, at }) => {
    const c = next.cases[C1]
    expect(c.signals).toStrictEqual([{ kind: 'repeat_contact', level: 1, at, evidence: '3 contacts about the same problem' }])
    expect(c.status).toBe(before.cases[C1].status)
  },

  'human.offered': ({ next, at }) => {
    const c = next.cases[C1]
    expect(c.humanOffer).toStrictEqual({ at, reason: 'repeat_contact' })
    expect(c.status).toBe('waiting_guest')
    expect(c.lastAgentActivityAt).toBe(at)
  },

  'human.offer_answered': ({ next, at }) => {
    const c = next.cases[C1]
    expect(c.humanOffer).toStrictEqual({ at: time(7), reason: 'agent_choice', accepted: true })
    expect(c.wantsHuman).toBe(true)
    expect(c.status).toBe('open')
    expect(c.lastGuestActivityAt).toBe(at)
  },

  'human.requested': ({ before, next, at }) => {
    const c = next.cases[C1]
    expect(c.wantsHuman).toBe(true)
    expect(c.lastGuestActivityAt).toBe(at)
    expect(c.status).toBe(before.cases[C1].status)
  },

  'case.handed_over': ({ next, at }) => {
    const c = next.cases[C1]
    expect(c.handover).toStrictEqual({ reason: 'guest_requested', summary: ['Tap drips', 'Guest asked for a person'], at })
    expect(c.status).toBe('handed_over')
    // Nobody has taken the case yet.
    expect(c.owner).toStrictEqual({ kind: 'agent' })
  },

  'case.taken_over': ({ next }) => {
    const c = next.cases[C1]
    expect(c.owner).toStrictEqual({ kind: 'staff', staffId: S1 })
    expect(c.status).toBe('handed_over')
  },

  'case.returned_to_agent': ({ next }) => {
    const c = next.cases[C1]
    expect(c.owner).toStrictEqual({ kind: 'agent' })
    expect(c.status).toBe('open')
    expect(c.wantsHuman).toBe(false)
    expect(c.notes.at(-1)).toMatchObject({ kind: 'staff_return', text: 'plumber is informed' })
  },

  'staff.message_sent': ({ before, next, at }) => {
    const c = next.cases[C1]
    expect(c.transcript.at(-1)).toStrictEqual({ id: message('staff_1'), from: 'staff', text: 'Wir kümmern uns persönlich darum.', at, mediaIds: [] })
    expect(c.status).toBe(before.cases[C1].status)
    expect(c.guestContactCount).toBe(1)
  },

  'live.session_offered': ({ next, at }) => {
    const c = next.cases[C1]
    expect(c.liveSession).toStrictEqual({ status: 'offered', openPoints: ['model of the tap not visible'], missingEvidence: [] })
    expect(c.status).toBe('waiting_guest')
    expect(c.lastAgentActivityAt).toBe(at)
  },

  'live.session_started': ({ before, next, at }) => {
    const c = next.cases[C1]
    expect(c.liveSession).toStrictEqual({ status: 'started', startedAt: at, sessionId: 'live_1', openPoints: [], missingEvidence: [] })
    expect(c.status).toBe(before.cases[C1].status)
    expect(c.lastGuestActivityAt).toBe(at)
  },

  'live.session_completed': ({ before, next, at }) => {
    const c = next.cases[C1]
    expect(c.liveSession).toStrictEqual({
      status: 'completed',
      sessionId: 'live_1',
      openPoints: [],
      endReason: 'complete',
      missingEvidence: ['type_plate'],
    })
    expect(c.media).toStrictEqual([
      ...before.cases[C1].media,
      { mediaId: M2, kind: 'photo', origin: 'live_session', capturedLive: true, at },
      { mediaId: M3, kind: 'video', origin: 'live_session', capturedLive: true, at },
    ])
    expect(c.status).toBe('open')
    expect(c.lastGuestActivityAt).toBe(at)
  },

  'ticket.created': ({ before, next, at }) => {
    expect(next.tickets[T3]).toStrictEqual({
      id: T3,
      caseIds: [C1, C2],
      scope: BUILDING_SCOPE,
      team: 'maintenance',
      skill: 'plumbing',
      category: 'tap',
      title: 'Dripping tap, bathroom',
      guestLabel: 'Ein Installateur repariert den Wasserhahn',
      priority: 'high',
      dueBy: time(3 * 24 * 60),
      needsAccess: true,
      brief: brief(),
      derivedFrom: { playbookId: 'tap', playbookVersion: 1, workRuleId: 'repair_tap' },
      dedupeKey: SAMPLES['ticket.created'].dedupeKey,
      status: 'open',
      declinedBy: [],
      channelMessageIds: [],
      reports: [],
      remindersSent: 0,
      changes: [],
      createdAt: at,
      updatedAt: at,
    })
    expect(next.cases[C1].ticketIds).toStrictEqual([T1, T3])
    expect(next.cases[C2].ticketIds).toStrictEqual([T2, T3])
    expect(next.cases[C1].status).toBe(before.cases[C1].status)
    expect(next.cases[C2].status).toBe(before.cases[C2].status)
  },

  'ticket.updated': ({ before, next, at }) => {
    const previous = before.tickets[T1]
    const { dueBy: _cleared, ...kept } = previous
    expect(previous.dueBy).toBeDefined()
    expect(next.tickets[T1]).toStrictEqual({
      ...kept,
      priority: 'high',
      title: 'Dripping tap, bathroom (urgent)',
      window: WINDOW,
      changes: [{ at, reason: 'next check-in moved forward' }],
      updatedAt: at,
    })
  },

  'ticket.case_linked': ({ next, at }) => {
    expect(next.tickets[T1].caseIds).toStrictEqual([C1, C2])
    expect(next.tickets[T1].updatedAt).toBe(at)
    expect(next.cases[C2].ticketIds).toStrictEqual([T2, T1])
    expect(next.cases[C1].ticketIds).toStrictEqual([T1])
  },

  'ticket.dispatch_requested': ({ before, next, at }) => {
    expect(next.tickets[T1]).toStrictEqual({ ...before.tickets[T1], status: 'dispatching', contractorId: CON1, updatedAt: at })
    expect(next.cases[C1].status).toBe(before.cases[C1].status)
  },

  'ticket.dispatched': ({ before, next, at }) => {
    expect(next.tickets[T1]).toStrictEqual({
      ...before.tickets[T1],
      status: 'dispatched',
      contractorId: CON1,
      channelMessageIds: ['wamid.job.1'],
      dispatchedAt: at,
      updatedAt: at,
    })
    // The case waits for the back office; a dispatch only moves a case whose turn it is.
    expect(next.cases[C1].status).toBe('waiting_staff')
  },

  'ticket.dispatch_failed': ({ before, next, at }) => {
    expect(next.tickets[T1]).toStrictEqual({ ...before.tickets[T1], status: 'open', updatedAt: at })
    expect(next.cases[C1].status).toBe('open')
  },

  'ticket.accepted': ({ before, next, at }) => {
    expect(next.tickets[T1]).toStrictEqual({ ...before.tickets[T1], status: 'accepted', contractorId: CON1, acceptedAt: at, updatedAt: at })
  },

  'ticket.declined': ({ before, next, at }) => {
    expect(next.tickets[T1]).toStrictEqual({ ...before.tickets[T1], status: 'declined', declinedBy: [CON1], updatedAt: at })
    expect(next.cases[C1].status).toBe('open')
  },

  'ticket.scheduled': ({ before, next, at }) => {
    expect(next.tickets[T1]).toStrictEqual({ ...before.tickets[T1], status: 'scheduled', window: WINDOW, updatedAt: at })
  },

  'contractor.message_received': ({ before, next }) => {
    expect(next).toStrictEqual({ ...before, seq: SEQ, cases: { ...before.cases, [C1]: { ...before.cases[C1], lastSeq: SEQ } } })
  },

  'ticket.work_reported': ({ before, next, at }) => {
    const sample = SAMPLES['ticket.work_reported']
    expect(next.tickets[T1]).toStrictEqual({
      ...before.tickets[T1],
      status: 'awaiting_follow_up',
      reports: [{ at, contractorId: CON1, outcome: 'needs_part', details: sample.details }],
      window: LATER_WINDOW,
      updatedAt: at,
    })
    expect(next.cases[C1].status).toBe('open')
  },

  'ticket.merged': ({ before, next, at }) => {
    expect(next.tickets[T2]).toStrictEqual({
      ...before.tickets[T2],
      status: 'closed',
      mergedInto: T1,
      closedReason: 'merged',
      closedAt: at,
      updatedAt: at,
    })
    expect(next.tickets[T1]).toStrictEqual({
      ...before.tickets[T1],
      scope: BUILDING_SCOPE,
      caseIds: [C1, C2],
      changes: [{ at, reason: 'same defect reported from two units' }],
      updatedAt: at,
    })
    expect(next.cases[C1].ticketIds).toStrictEqual([T1])
    expect(next.cases[C2].ticketIds).toStrictEqual([T2, T1])
  },

  'ticket.closed': ({ before, next, at }) => {
    expect(next.tickets[T1]).toStrictEqual({ ...before.tickets[T1], status: 'closed', closedReason: 'guest_confirmed', closedAt: at, updatedAt: at })
    expect(next.cases[C1].status).toBe(before.cases[C1].status)
  },

  'ticket.reopened': ({ before, next, at }) => {
    expect(next.tickets[T1]).toStrictEqual({ ...before.tickets[T1], status: 'open', updatedAt: at })
  },

  'ticket.reminder_sent': ({ before, next, at }) => {
    expect(next.tickets[T1]).toStrictEqual({ ...before.tickets[T1], remindersSent: 1, updatedAt: at })
  },

  'ticket.external_synced': ({ before, next }) => {
    expect(next.tickets[T1]).toStrictEqual({ ...before.tickets[T1], externalId: 'EXT-17' })
  },

  'question.asked': ({ next, at }) => {
    const sample = SAMPLES['question.asked']
    expect(next.questions[Q2]).toStrictEqual({
      id: Q2,
      caseIds: [C1, C2],
      ticketId: T1,
      kind: 'approval',
      subject: { kind: 'contractor_cost', ticketId: T2 },
      team: 'guest_comms',
      urgency: 'next_shift',
      text: sample.text,
      why: sample.why,
      proposal: { answer: 'approve', basis: 'below the usual price for this work' },
      options: ['approve', 'reject'],
      bundleKey: sample.bundleKey,
      knowledgeKey: 'bathroom.tap.model',
      amount: eur(18_000),
      scopeHint: UNIT_KNOWLEDGE,
      status: 'open',
      askedAt: at,
    })
    expect(next.cases[C1].questionIds).toStrictEqual([Q1, Q2])
    expect(next.cases[C2].questionIds).toStrictEqual([Q2])
    expect(next.cases[C1].status).toBe('waiting_staff')
    expect(next.cases[C2].status).toBe('waiting_staff')
  },

  'question.case_added': ({ before, next }) => {
    expect(next.questions[Q1]).toStrictEqual({ ...before.questions[Q1], caseIds: [C1, C2] })
    expect(next.cases[C2].questionIds).toStrictEqual([Q1])
    // Not a row of the status table.
    expect(next.cases[C2].status).toBe('open')
  },

  'question.quote_requested': ({ before, next }) => expect(next.questions[Q1]).toEqual(before.questions[Q1]),
  'question.answered': ({ before, next, at }) => {
    expect(next.questions[Q1]).toStrictEqual({
      ...before.questions[Q1],
      status: 'answered',
      answer: {
        staffId: S1,
        via: 'voice',
        answerText: 'Das ist eine Grohe Eurosmart',
        understoodAs: 'The bathroom tap in unit 1 is a Grohe Eurosmart.',
        value: 'Grohe Eurosmart',
        store: { as: 'fact', scope: UNIT_KNOWLEDGE },
        at,
      },
    })
    expect(next.cases[C1].status).toBe('open')
  },

  'question.withdrawn': ({ before, next }) => {
    expect(next.questions[Q1]).toStrictEqual({ ...before.questions[Q1], status: 'withdrawn' })
    expect(next.cases[C1].status).toBe('open')
  },

  'knowledge.stored': ({ before, next, at }) => {
    expect(next.knowledge[K2]).toStrictEqual({
      id: K2,
      kind: 'fact',
      key: 'bathroom.tap.model',
      value: 'Grohe Eurosmart, new cartridge',
      scope: UNIT_KNOWLEDGE,
      author: { kind: 'contractor', contractorId: CON1 },
      trust: 'reported',
      at,
      sourceQuestionId: Q1,
      sourceTicketId: T1,
      supersedes: K1,
      note: 'from the work report',
      retired: false,
    })
    expect(next.knowledge[K1]).toStrictEqual({ ...before.knowledge[K1], retired: true })
  },

  'knowledge.retired': ({ before, next }) => {
    expect(before.knowledge[K1].retired).toBe(false)
    expect(next.knowledge[K1]).toStrictEqual({ ...before.knowledge[K1], retired: true })
  },

  'knowledge.conflict_detected': ({ before, next }) => {
    expect(next).toStrictEqual({ ...before, seq: SEQ })
  },

  'rule.proposed': ({ next, at }) => {
    expect(next.ruleProposals[R2]).toStrictEqual({
      id: R2,
      basedOn: [K1],
      text: SAMPLES['rule.proposed'].text,
      effect: { kind: 'auto_answer', key: 'bathroom.tap.model', value: 'Grohe Eurosmart', scope: UNIT_KNOWLEDGE },
      status: 'proposed',
      proposedAt: at,
    })
    expect(next.approvedRules).toStrictEqual([])
  },

  'rule.decided': ({ before, next }) => {
    expect(next.ruleProposals[R1]).toStrictEqual({ ...before.ruleProposals[R1], status: 'approved', decidedBy: S1 })
    expect(next.approvedRules).toStrictEqual([{ kind: 'auto_approve_compensation', category: 'hot_water', max: eur(3000) }])
  },

  'verification.requested': ({ next, at }) => {
    const c = next.cases[C1]
    expect(c.verifications).toStrictEqual([{ purpose: 'entry_consent', status: 'requested', attempts: 0, at }])
    expect(c.status).toBe('waiting_guest')
    expect(c.lastAgentActivityAt).toBe(at)
  },

  'verification.completed': ({ next, at }) => {
    const c = next.cases[C1]
    expect(c.verifications).toStrictEqual([{ purpose: 'entry_consent', status: 'passed', attempts: 2, at }])
    expect(c.status).toBe('open')
    expect(c.lastGuestActivityAt).toBe(at)
  },

  'compensation.proposed': ({ before, next, at }) => {
    const c = next.cases[C1]
    expect(c.compensation).toStrictEqual([
      ...before.cases[C1].compensation,
      { ruleId: 'comp_goodwill', kind: 'voucher', requestReference: null, requested: eur(1500), status: 'proposed', at },
    ])
    expect(c.status).toBe(before.cases[C1].status)
  },

  'compensation.decided': ({ before, next, at }) => {
    const c = next.cases[C1]
    expect(c.compensation).toStrictEqual([
      { ruleId: COMP, kind: 'refund', requestReference: null, requested: eur(2000), amount: eur(1800), status: 'approved', decidedBy: 'policy', at },
    ])
    expect(c.status).toBe(before.cases[C1].status)
  },

  'compensation.offered': ({ next, at }) => {
    const c = next.cases[C1]
    expect(c.compensation).toStrictEqual([{ ruleId: COMP, kind: 'refund', requestReference: null, requested: eur(2000), amount: eur(1800), status: 'offered', at }])
    expect(c.status).toBe('waiting_guest')
    expect(c.lastAgentActivityAt).toBe(at)
  },

  'compensation.answered': ({ next, at }) => {
    const c = next.cases[C1]
    expect(c.compensation).toStrictEqual([{ ruleId: COMP, kind: 'refund', requestReference: null, requested: eur(2000), status: 'accepted', at }])
    expect(c.status).toBe('open')
    expect(c.lastGuestActivityAt).toBe(at)
  },

  'system_action.requested': ({ before, next, at }) => {
    const c = next.cases[C1]
    expect(c.systemActions).toStrictEqual([{ ruleId: 'resend_code', action: 'resend_access_code', status: 'requested', at }])
    expect(c.status).toBe(before.cases[C1].status)
  },

  'system_action.completed': ({ next, at }) => {
    expect(next.cases[C1].systemActions).toStrictEqual([
      { ruleId: 'resend_code', action: 'resend_access_code', status: 'done', detail: 'delivered', at },
    ])
  },

  'outbound.requested': ({ next, at }) => {
    expect(next.effects[E2]).toStrictEqual({ id: E2, request: SAMPLES['outbound.requested'], status: 'pending', requestedAt: at })
  },

  'outbound.delivered': ({ before, next }) => {
    expect(before.effects[E1].status).toBe('pending')
    expect(next.effects[E1]).toStrictEqual({ ...before.effects[E1], status: 'delivered', providerMessageId: 'wamid.job.1' })
  },

  'outbound.failed': ({ before, next }) => {
    expect(next.effects[E1]).toStrictEqual({ ...before.effects[E1], status: 'failed', failure: { reason: 'undeliverable', retryable: false } })
  },

  'security.flagged': ({ before, next }) => {
    expect(next).toStrictEqual({ ...before, seq: SEQ, cases: { ...before.cases, [C1]: { ...before.cases[C1], lastSeq: SEQ } } })
  },

  'case.history_imported': ({ before, next }) => {
    const c = next.cases[C1]
    const historical = c.transcript.slice(0, 3)
    expect(historical).toStrictEqual([
      { id: asId<MessageId>(`${C1}:h0`), from: 'guest', text: 'Der Hahn tropft seit gestern.', at: time(-120), historical: true, mediaIds: [] },
      {
        id: asId<MessageId>(`${C1}:h1`),
        from: 'automation',
        text: 'Danke für Ihre Nachricht, wir melden uns.',
        at: time(-90),
        sentBy: 'Auto-reply',
        historical: true,
        mediaIds: [],
      },
      { id: asId<MessageId>(`${C1}:h2`), from: 'staff', text: 'Wir schicken jemanden vorbei.', at: time(-60), sentBy: 'Lena', historical: true, mediaIds: [] },
    ])
    // History goes in front of what the system recorded itself.
    expect(c.transcript.slice(3)).toStrictEqual(before.cases[C1].transcript)
    expect(c.guestContactCount).toBe(before.cases[C1].guestContactCount)
    expect(c.status).toBe(before.cases[C1].status)
    expect(c.lastGuestActivityAt).toBe(before.cases[C1].lastGuestActivityAt)
  },

  'issue.detected': ({ before, next, at }) => {
    expect(next.issues[ISSUE2]).toStrictEqual({
      issueKey: ISSUE2,
      kind: 'equipment_out_of_order',
      category: 'appliance',
      unitId: U1,
      buildingId: B1,
      reservationIds: [RES2],
      priority: 'normal',
      summary: 'Washing machine marked out of order; the next guests were told there is one.',
      evidence: ['job:31917320'],
      status: 'open',
      caseIds: [],
      detectedAt: at,
    })
    expect(next.issues[ISSUE1]).toBe(before.issues[ISSUE1])
    expect(next.cases).toStrictEqual(before.cases)
  },

  'issue.resolved': ({ before, next, at }) => {
    expect(next.issues[ISSUE1]).toStrictEqual({ ...before.issues[ISSUE1], status: 'resolved', resolvedAt: at })
    expect(next.cases[C2].status).toBe(before.cases[C2].status)
    expect(next.cases[C2].notes).toStrictEqual(before.cases[C2].notes)
  },

  'external.message_received': ({ before, next, at }) => {
    const note = {
      at,
      kind: 'external',
      text: 'email: Wasser abgestellt: Am Montag wird das Wasser von 8 bis 12 Uhr abgestellt.',
      partyName: 'Hausverwaltung Kranz',
      partyRole: 'building_management',
      refId: X1,
    }
    // Related to the building only: every open case in it.
    expect(next.cases[C1].notes).toStrictEqual([...before.cases[C1].notes, note])
    expect(next.cases[C2].notes).toStrictEqual([...before.cases[C2].notes, note])
    expect(next.cases[C1].status).toBe(before.cases[C1].status)
  },

  'external.message_interpreted': ({ before, next }) => {
    // No case carries the note of this message in the base world, so nothing changes.
    expect(next.cases).toStrictEqual(before.cases)
  },

  'device.event_received': ({ before, next, at }) => {
    expect(next.devices[LOCK1]).toStrictEqual({ deviceId: LOCK1, lastKind: 'battery_low', batteryLevel: 9, lastEventAt: at })
    expect(next.cases[C2].notes.at(-1)).toStrictEqual({ at, kind: 'device', text: `Lock ${LOCK1} battery_low (battery 9%): Battery low`, refId: LOCK1 })
    expect(next.cases[C1].notes).toStrictEqual(before.cases[C1].notes)
  },

  'reservation.upserted': ({ before, next, at }) => {
    expect(next.cases[C1].notes).toStrictEqual([
      { at, kind: 'stay', text: `Booking ${RES2} (airbnb) upcoming: ${time(24 * 60)} to ${time(4 * 24 * 60)}, 2 guest(s)`, refId: RES2 },
    ])
    // Another unit.
    expect(next.cases[C2].notes).toStrictEqual(before.cases[C2].notes)
  },

  'stay.changed': ({ before, next, at }) => {
    const note = { at, kind: 'stay', text: `Stay check_out_moved, check-out ${time(3 * 24 * 60)}`, refId: RES1 }
    expect(next.cases[C1].notes).toStrictEqual([note])
    expect(next.cases[C2].notes).toStrictEqual([...before.cases[C2].notes, note])
  },

  'job.updated': ({ before, next, at }) => {
    const note = {
      at,
      kind: 'job',
      text: `housekeeping job "Departure cleaning" rescheduled (scheduled ${time(2 * 24 * 60)}): late check-out`,
      partyName: 'CleanCrew Berlin',
      refId: 'job_31917320',
    }
    // The job names reservation RES1, which both cases belong to.
    expect(next.cases[C1].notes).toStrictEqual([note])
    expect(next.cases[C2].notes).toStrictEqual([...before.cases[C2].notes, note])
  },
}

describe('the base world of these tests', () => {
  it('is what the checks below assume', () => {
    const world = baseWorld()
    expect(world.seq).toBe(15)
    expect(world.cases[C1].status).toBe('waiting_staff')
    expect(world.cases[C1].lastSeq).toBe(11)
    expect(world.cases[C2].status).toBe('open')
    expect(world.tickets[T1].status).toBe('open')
    expect(world.questions[Q1].status).toBe('open')
    expect(world.cases[C1].compensation).toStrictEqual([{ ruleId: COMP, kind: 'refund', requestReference: null, requested: eur(2000), status: 'proposed', at: time(8) }])
    expect(ALLOW.outcome).toBe('allow')
    expect(world.issues[ISSUE1].caseIds).toStrictEqual([C2])
    expect(world.cases[C2].issueKeys).toStrictEqual([ISSUE1])
    expect(world.cases[C2].notes).toHaveLength(1)
  })

  it('has a sample for each of the 76 event types', () => {
    expect(EVENT_TYPES).toHaveLength(76)
    for (const type of EVENT_TYPES) expect(SAMPLES[type].type).toBe(type)
  })
})

describe('apply, once for every event type', () => {
  it.each(EVENT_TYPES)('%s', (type) => {
    const before = baseWorld()
    const event = envelope(before.seq + 1, SAMPLES[type])
    const next = reduce(before, event)

    expect(next.seq).toBe(SEQ)
    CHECKS[type]({ before, next, at: event.at, eventId: event.id })
    expect(stateApi.apply(before, event)).toStrictEqual(next)
  })

  it.each(EVENT_TYPES)('%s sets lastSeq on the cases it touches and on no other', (type) => {
    const before = baseWorld()
    const next = reduce(before, envelope(before.seq + 1, SAMPLES[type]))
    const touched = stateApi.refsOf(SAMPLES[type], next).caseIds

    for (const c of Object.values(next.cases)) {
      const previous = Object.values(before.cases).find((known) => known.id === c.id)
      expect(c.lastSeq).toBe(touched.includes(c.id) ? SEQ : previous?.lastSeq)
    }
  })
})
