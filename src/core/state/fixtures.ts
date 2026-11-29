import { asId, isoTime } from '@core/contracts'
import type {
  BuildingId,
  CaseId,
  CaseOpened,
  CaseStatus,
  ContractorId,
  CraftsmanBrief,
  DecisionId,
  EffectId,
  EventEnvelope,
  EventId,
  EventPayload,
  EventType,
  ExternalMessageReceived,
  FactAssertion,
  FactProvenance,
  FactValue,
  GuestMediaReceived,
  GuestId,
  GuestMessageReceived,
  IsoTime,
  IssueDetected,
  KnowledgeId,
  KnowledgeScope,
  KnowledgeStored,
  MediaId,
  MessageId,
  ModelRef,
  Money,
  OutboundRequested,
  PayloadOf,
  PlanId,
  PlanProposed,
  PlannedJob,
  PolicyVerdict,
  QuestionAsked,
  QuestionId,
  Reservation,
  ReservationId,
  RuleProposalId,
  RuleProposed,
  Scope,
  StaffId,
  TicketCreated,
  TicketId,
  TicketStatus,
  TimeWindow,
  UnitId,
  WorldState,
} from '@core/contracts'
import { reduce } from './apply'
import { emptyWorld } from './world'

/** Helpers for the tests of this module. Not part of what index.ts exports. */

// ---------------------------------------------------------------------------------------------------
// Ids, times and small values
// ---------------------------------------------------------------------------------------------------

export const C1 = asId<CaseId>('case_1')
export const C2 = asId<CaseId>('case_2')
export const C3 = asId<CaseId>('case_3')
export const T1 = asId<TicketId>('ticket_1')
export const T2 = asId<TicketId>('ticket_2')
export const T3 = asId<TicketId>('ticket_3')
export const Q1 = asId<QuestionId>('question_1')
export const Q2 = asId<QuestionId>('question_2')
export const K1 = asId<KnowledgeId>('knowledge_1')
export const K2 = asId<KnowledgeId>('knowledge_2')
export const R1 = asId<RuleProposalId>('rule_1')
export const R2 = asId<RuleProposalId>('rule_2')
export const E1 = asId<EffectId>('effect_1')
export const E2 = asId<EffectId>('effect_2')
export const RES1 = asId<ReservationId>('res_1')
export const RES2 = asId<ReservationId>('res_2')
export const U1 = asId<UnitId>('unit_1')
export const U2 = asId<UnitId>('unit_2')
export const B1 = asId<BuildingId>('building_1')
export const CON1 = asId<ContractorId>('contractor_1')
export const CON2 = asId<ContractorId>('contractor_2')
export const S1 = asId<StaffId>('staff_1')
export const M1 = asId<MediaId>('media_1')
export const M2 = asId<MediaId>('media_2')
export const M3 = asId<MediaId>('media_3')
export const P1 = asId<PlanId>('plan_1')
export const D1 = asId<DecisionId>('decision_1')
export const COMP = 'comp_night_without_water'
export const ISSUE1 = 'lock_battery_low|lock_1'
export const ISSUE2 = 'equipment_out_of_order|unit_1|washing_machine'
export const LOCK1 = 'lock_1'
export const X1 = asId<MessageId>('external_1')

export const message = (name: string): MessageId => asId<MessageId>(`message_${name}`)

const START = Date.UTC(2026, 10, 28, 10, 0, 0)

/** Minutes after 2026-11-28T10:00:00.000Z. */
export function time(minutes: number): IsoTime {
  return isoTime(new Date(START + minutes * 60_000))
}

export const eur = (amountMinor: number): Money => ({ amountMinor, currency: 'EUR' })

export const MODEL: ModelRef = { provider: 'mock', model: 'rules' }
export const ALLOW: PolicyVerdict = { outcome: 'allow', ruleIds: ['money.auto_approve'], reasons: [] }
export const UNIT_SCOPE: Scope = { level: 'unit', unitId: U1, buildingId: B1 }
export const BUILDING_SCOPE: Scope = { level: 'building', buildingId: B1 }
export const UNIT_KNOWLEDGE: KnowledgeScope = { level: 'unit', unitId: U1, buildingId: B1 }
export const WINDOW: TimeWindow = { from: time(24 * 60), to: time(26 * 60) }
export const LATER_WINDOW: TimeWindow = { from: time(48 * 60), to: time(50 * 60) }

export const ALL_CASE_STATUSES: CaseStatus[] = ['open', 'waiting_guest', 'waiting_staff', 'waiting_contractor', 'handed_over', 'resolved']

export const ALL_TICKET_STATUSES: TicketStatus[] = [
  'open',
  'dispatching',
  'dispatched',
  'accepted',
  'scheduled',
  'awaiting_follow_up',
  'done_unconfirmed',
  'declined',
  'closed',
]

// ---------------------------------------------------------------------------------------------------
// Envelopes and folding
// ---------------------------------------------------------------------------------------------------

/** The event with the given seq. Unless a time is given, event n happens n minutes after the start. */
export function envelope<P extends EventPayload>(seq: number, payload: P, at: IsoTime = time(seq)): EventEnvelope<P> {
  return { id: asId<EventId>(`event_${seq}`), seq, at, actor: { kind: 'system', component: 'test' }, payload }
}

/** A log: the payloads numbered from startSeq, one minute apart. */
export function history(payloads: readonly EventPayload[], startSeq = 1): EventEnvelope[] {
  return payloads.map((payload, index) => envelope(startSeq + index, payload))
}

/**
 * The world after further events, numbered on from world.seq. Uses the fold step without the safety net,
 * so that an error inside a handler fails the test instead of being skipped.
 */
export function after(world: WorldState, ...payloads: EventPayload[]): WorldState {
  return payloads.reduce((next, payload) => reduce(next, envelope(next.seq + 1, payload)), world)
}

export function worldOf(...payloads: EventPayload[]): WorldState {
  return after(emptyWorld(), ...payloads)
}

export function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value
  Object.freeze(value)
  const children: unknown[] = Object.values(value)
  for (const child of children) deepFreeze(child)
  return value
}

/** For tests that feed the fold something the types forbid. */
export function unchecked<T>(value: unknown): T {
  return value as T
}

// ---------------------------------------------------------------------------------------------------
// Payload builders
// ---------------------------------------------------------------------------------------------------

export function opened(caseId: CaseId = C1, over: Partial<CaseOpened> = {}): CaseOpened {
  return { type: 'case.opened', caseId, reservationId: RES1, unitId: U1, buildingId: B1, channel: 'web', language: 'de', ...over }
}

export function guestMessage(caseId: CaseId = C1, over: Partial<GuestMessageReceived> = {}): GuestMessageReceived {
  return {
    type: 'guest.message_received',
    caseId,
    messageId: message('guest_1'),
    text: 'Der Wasserhahn im Bad tropft',
    via: 'chat',
    mediaIds: [],
    ...over,
  }
}

export function mediaReceived(caseId: CaseId = C1, mediaId: MediaId = M1, over: Partial<GuestMediaReceived> = {}): GuestMediaReceived {
  return {
    type: 'guest.media_received',
    caseId,
    mediaId,
    kind: 'photo',
    origin: 'guest',
    mime: 'image/jpeg',
    bytes: 120_000,
    sha256: 'a'.repeat(64),
    capturedLive: true,
    label: 'tap',
    ...over,
  }
}

export function fact(key: string, value: FactValue, provenance: FactProvenance = 'inferred', at: IsoTime = time(0)): FactAssertion {
  return { key, value, provenance, at, ...(provenance === 'inferred' ? { confidence: 0.9 } : {}) }
}

export function planProposed(caseId: CaseId = C1, over: Partial<PlanProposed> = {}): PlanProposed {
  return {
    type: 'plan.proposed',
    caseId,
    planId: P1,
    version: 1,
    understanding: ['Der Wasserhahn im Bad tropft auch nach dem Zudrehen'],
    steps: [{ id: 'step_plumber', label: 'Ein Installateur repariert den Wasserhahn', kind: 'dispatch', workRuleId: 'repair_tap' }],
    asks: [
      {
        id: 'access',
        kind: 'entry_consent',
        question: 'Darf der Installateur die Wohnung betreten, wenn Sie nicht da sind?',
        options: [
          { id: 'yes', label: 'Ja' },
          { id: 'no', label: 'Nein' },
        ],
      },
    ],
    basedOnFacts: ['tap.drips_after_closing'],
    findingMediaIds: [M1],
    ...over,
  }
}

export function brief(): CraftsmanBrief {
  return {
    problem: ['Tap in the bathroom drips after closing it fully'],
    tried: [{ step: 'close_fully', outcome: 'did_not_work' }],
    equipment: [{ key: 'bathroom.tap.model', label: 'Tap', value: 'Grohe Eurosmart', source: 'unit_data' }],
    missingEquipment: [],
    evidence: [{ mediaId: M1, label: 'dripping tap' }],
    access: { mode: 'guest_present' },
    likelyParts: ['cartridge'],
  }
}

export function ticketCreated(ticketId: TicketId = T1, caseIds: CaseId[] = [C1], over: Partial<TicketCreated> = {}): TicketCreated {
  return {
    type: 'ticket.created',
    ticketId,
    caseIds,
    scope: UNIT_SCOPE,
    team: 'maintenance',
    skill: 'plumbing',
    category: 'tap',
    title: 'Dripping tap, bathroom',
    guestLabel: 'Ein Installateur repariert den Wasserhahn',
    priority: 'normal',
    dueBy: time(3 * 24 * 60),
    needsAccess: true,
    brief: brief(),
    derivedFrom: { playbookId: 'tap', playbookVersion: 1, workRuleId: 'repair_tap' },
    dedupeKey: `unit:${U1}|tap|repair_tap|${ticketId}`,
    ...over,
  }
}

export function questionAsked(questionId: QuestionId = Q1, caseIds: CaseId[] = [C1], over: Partial<QuestionAsked> = {}): QuestionAsked {
  return {
    type: 'question.asked',
    questionId,
    caseIds,
    kind: 'knowledge',
    subject: { kind: 'unit_attribute', attributeKey: 'bathroom.tap.model', unitId: U1 },
    team: 'guest_comms',
    urgency: 'next_shift',
    text: 'Which tap is installed in the bathroom of unit 1?',
    why: 'The plumber needs the model to bring the right cartridge.',
    bundleKey: `knowledge|bathroom.tap.model|${questionId}`,
    knowledgeKey: 'bathroom.tap.model',
    scopeHint: UNIT_KNOWLEDGE,
    ...over,
  }
}

export function knowledgeStored(knowledgeId: KnowledgeId = K1, over: Partial<KnowledgeStored> = {}): KnowledgeStored {
  return {
    type: 'knowledge.stored',
    knowledgeId,
    kind: 'fact',
    key: 'bathroom.tap.model',
    value: 'Grohe Eurosmart',
    scope: UNIT_KNOWLEDGE,
    author: { kind: 'staff', staffId: S1 },
    trust: 'confirmed',
    ...over,
  }
}

export function issueDetected(issueKey: string = ISSUE1, over: Partial<IssueDetected> = {}): IssueDetected {
  return {
    type: 'issue.detected',
    issueKey,
    kind: 'lock_battery_low',
    category: 'access',
    unitId: U2,
    buildingId: B1,
    reservationIds: [RES1],
    priority: 'high',
    summary: 'Lock battery at 9 % will not last until the late arrival.',
    evidence: [`lock:${LOCK1}`, `reservation:${RES1}`],
    actBy: time(6 * 60),
    ...over,
  }
}

export function externalMessage(over: Partial<ExternalMessageReceived> = {}): ExternalMessageReceived {
  return {
    type: 'external.message_received',
    messageId: X1,
    party: { name: 'Hausverwaltung Kranz', role: 'building_management', partyId: 'party_kranz' },
    channel: 'email',
    subject: 'Wasser abgestellt',
    text: 'Am Montag wird das Wasser\n von 8 bis 12 Uhr abgestellt.',
    relatesTo: { buildingId: B1 },
    mediaIds: [],
    ...over,
  }
}

export function reservation(over: Partial<Reservation> = {}): Reservation {
  return {
    id: RES2,
    unitId: U1,
    guestId: asId<GuestId>('guest_2'),
    checkIn: time(24 * 60),
    checkOut: time(4 * 24 * 60),
    channel: 'airbnb',
    status: 'upcoming',
    guestCount: 2,
    nights: 3,
    totalPrice: eur(45_000),
    ...over,
  }
}

export function plannedJob(over: Partial<PlannedJob> = {}): PlannedJob {
  return {
    id: 'job_31917320',
    unitId: U1,
    reservationId: RES1,
    department: 'housekeeping',
    name: 'Departure cleaning',
    status: 'not_started',
    scheduledAt: time(2 * 24 * 60),
    assignees: ['CleanCrew Berlin'],
    ...over,
  }
}

export function ruleProposed(ruleProposalId: RuleProposalId = R1, over: Partial<RuleProposed> = {}): RuleProposed {
  return {
    type: 'rule.proposed',
    ruleProposalId,
    basedOn: [K1],
    text: 'Shall I approve up to 30 EUR for a night without hot water myself from now on?',
    effect: { kind: 'auto_approve_compensation', category: 'hot_water', max: eur(3000) },
    ...over,
  }
}

export function outboundRequested(effectId: EffectId = E1, over: Partial<OutboundRequested> = {}): OutboundRequested {
  return {
    type: 'outbound.requested',
    effectId,
    to: { kind: 'contractor', contractorId: CON1 },
    channel: 'whatsapp',
    content: { kind: 'job_card', ticketId: T1, text: 'Neuer Auftrag: tropfender Wasserhahn', mediaIds: [M1], quickReplies: [{ id: 'accept', label: 'Annehmen' }] },
    relatesTo: { ticketId: T1 },
    ...over,
  }
}

// ---------------------------------------------------------------------------------------------------
// Worlds
// ---------------------------------------------------------------------------------------------------

/**
 * A world in which everything exists that the samples below refer to: two cases of one reservation, a
 * ticket for each, an open question, stored knowledge, a rule proposal, a pending side effect and an open
 * proactive issue (ISSUE1) that C2 handles. Afterwards C1 waits for the back office (seq 11) and C2 is open.
 */
export function baseLog(): EventPayload[] {
  return [
    opened(C1),
    // C2 is the proactive case for ISSUE1; the issue itself is detected last (seq 15) and finds C2 naming it.
    opened(C2, { unitId: U2, channel: 'system', source: 'proactive', issueKey: ISSUE1 }),
    guestMessage(C1),
    mediaReceived(C1, M1),
    { type: 'self_help.attempted', caseId: C1, stepId: 'close_fully', attempt: 1, via: 'chat' },
    planProposed(C1),
    { type: 'human.offered', caseId: C1, reason: 'agent_choice' },
    { type: 'compensation.proposed', caseId: C1, ruleId: COMP, kind: 'refund', requested: eur(2000), policy: ALLOW },
    ticketCreated(T1, [C1]),
    ticketCreated(T2, [C2], { scope: { level: 'unit', unitId: U2, buildingId: B1 } }),
    questionAsked(Q1, [C1]),
    knowledgeStored(K1),
    ruleProposed(R1),
    outboundRequested(E1),
    issueDetected(ISSUE1),
  ]
}

export function baseWorld(): WorldState {
  return worldOf(...baseLog())
}

/** One valid event of every type, each applicable to baseWorld(). A new event type does not compile until it has one. */
export const SAMPLES: { [T in EventType]: PayloadOf<T> } = {
  'case.opened': opened(C3, { reservationId: RES2, channel: 'voice', language: 'en' }),
  'guest.message_received': guestMessage(C1, { messageId: message('guest_2'), text: 'Es tropft immer noch', via: 'voice', mediaIds: [M1] }),
  'guest.media_received': mediaReceived(C1, M2, { kind: 'video', capturedLive: false, durationSeconds: 12, label: 'tap video' }),
  'case.classified': { type: 'case.classified', caseId: C1, playbookId: 'tap', category: 'tap', confidence: 0.92, model: MODEL },
  'facts.asserted': {
    type: 'facts.asserted',
    caseId: C1,
    assertions: [fact('tap.drips_after_closing', true), fact('tap.location', 'bathroom')],
    source: 'perception',
    guestSummary: ['Der Wasserhahn im Bad tropft'],
    tone: 'frustrated',
    wantsHuman: true,
    model: MODEL,
  },
  'media.analyzed': {
    type: 'media.analyzed',
    caseId: C1,
    mediaId: M1,
    purpose: 'damage',
    verdict: 'significant',
    sameRoom: true,
    findings: [{ label: 'water dripping from the spout', room: 'bathroom', severity: 'defect', mediaId: M1, alsoInReference: false }],
    comparedWith: [M3],
    openPoints: ['model of the tap not visible'],
    model: MODEL,
  },
  'finding.confirmed': { type: 'finding.confirmed', caseId: C1, mediaId: M1, index: 0, confirmed: true },
  'decision.recorded': {
    type: 'decision.recorded',
    caseId: C1,
    decisionId: D1,
    allowed: [{ type: 'propose_plan' }, { type: 'offer_human' }],
    chosen: { type: 'propose_plan' },
    confidence: 0.8,
    rationale: 'all facts for the plan are known',
    model: MODEL,
    policy: ALLOW,
    executed: true,
  },
  'agent.message_sent': {
    type: 'agent.message_sent',
    caseId: C1,
    messageId: message('agent_1'),
    kind: 'question',
    text: 'Tropft der Wasserhahn auch, wenn Sie ihn ganz zudrehen?',
    relatesTo: { factKey: 'tap.drips_after_closing', ticketId: T1 },
  },
  'self_help.attempted': { type: 'self_help.attempted', caseId: C1, stepId: 'close_fully', attempt: 2, via: 'live_session' },
  'self_help.result': { type: 'self_help.result', caseId: C1, stepId: 'close_fully', worked: false, observation: 'still dripping after ten seconds', via: 'guest_report' },
  'plan.proposed': planProposed(C1, { version: 2, understanding: ['Der Wasserhahn in der Küche tropft'] }),
  'plan.confirmed': { type: 'plan.confirmed', caseId: C1, planId: P1, version: 1, answers: { access: 'yes' } },
  'plan.correction_requested': { type: 'plan.correction_requested', caseId: C1, planId: P1, version: 1, text: 'Es ist der Hahn in der Küche' },
  'resolution.check_sent': { type: 'resolution.check_sent', caseId: C1, ticketIds: [T1] },
  'resolution.reported': { type: 'resolution.reported', caseId: C1, worked: true, note: 'alles dicht' },
  'case.resolved': { type: 'case.resolved', caseId: C1, confirmedBy: 'guest' },
  'case.reopened': { type: 'case.reopened', caseId: C1, reason: 'guest_reported_again' },
  'signal.raised': { type: 'signal.raised', caseId: C1, signal: 'repeat_contact', level: 1, evidence: '3 contacts about the same problem' },
  'human.offered': { type: 'human.offered', caseId: C1, reason: 'repeat_contact' },
  'human.offer_answered': { type: 'human.offer_answered', caseId: C1, accepted: true },
  'human.requested': { type: 'human.requested', caseId: C1 },
  'case.handed_over': { type: 'case.handed_over', caseId: C1, reason: 'guest_requested', summary: ['Tap drips', 'Guest asked for a person'] },
  'case.taken_over': { type: 'case.taken_over', caseId: C1, staffId: S1 },
  'case.returned_to_agent': { type: 'case.returned_to_agent', caseId: C1, staffId: S1, note: 'plumber is informed' },
  'staff.message_sent': { type: 'staff.message_sent', caseId: C1, staffId: S1, messageId: message('staff_1'), text: 'Wir kümmern uns persönlich darum.' },
  'live.session_offered': { type: 'live.session_offered', caseId: C1, reason: 'media_unclear', openPoints: ['model of the tap not visible'] },
  'live.session_started': { type: 'live.session_started', caseId: C1, sessionId: 'live_1' },
  'live.session_completed': {
    type: 'live.session_completed',
    caseId: C1,
    sessionId: 'live_1',
    endReason: 'complete',
    summary: ['Der Hahn tropft am Auslauf'],
    stillIds: [M2],
    clipIds: [M3],
    missingEvidence: ['type_plate'],
  },
  'ticket.created': ticketCreated(T3, [C1, C2], { scope: BUILDING_SCOPE, priority: 'high' }),
  'ticket.updated': {
    type: 'ticket.updated',
    ticketId: T1,
    changes: { priority: 'high', dueBy: null, title: 'Dripping tap, bathroom (urgent)', window: WINDOW },
    reason: 'next check-in moved forward',
  },
  'ticket.case_linked': { type: 'ticket.case_linked', ticketId: T1, caseId: C2 },
  'ticket.dispatch_requested': { type: 'ticket.dispatch_requested', ticketId: T1, contractorId: CON1, effectId: E1 },
  'ticket.dispatched': { type: 'ticket.dispatched', ticketId: T1, contractorId: CON1, channelMessageId: 'wamid.job.1' },
  'ticket.dispatch_failed': { type: 'ticket.dispatch_failed', ticketId: T1, contractorId: CON1, reason: 'undeliverable' },
  'ticket.accepted': { type: 'ticket.accepted', ticketId: T1, contractorId: CON1 },
  'ticket.declined': { type: 'ticket.declined', ticketId: T1, contractorId: CON1, reason: 'on holiday' },
  'ticket.scheduled': { type: 'ticket.scheduled', ticketId: T1, window: WINDOW, source: 'contractor' },
  'contractor.message_received': {
    type: 'contractor.message_received',
    contractorId: CON1,
    messageId: message('contractor_1'),
    ticketId: T1,
    text: 'Komme morgen um zehn',
    wasVoice: true,
    mediaIds: [],
    channelMessageId: 'wamid.reply.1',
    replyToChannelMessageId: 'wamid.job.1',
  },
  'ticket.work_reported': {
    type: 'ticket.work_reported',
    ticketId: T1,
    contractorId: CON1,
    outcome: 'needs_part',
    details: {
      cause: 'worn cartridge',
      partNeeded: 'Grohe cartridge 46374000',
      followUpWindow: LATER_WINDOW,
      learned: [{ attributeKey: 'bathroom.tap.model', value: 'Grohe Eurosmart' }],
      proofMediaIds: [M3],
    },
    sourceMessageId: message('contractor_1'),
    confidence: 0.86,
    model: MODEL,
  },
  'ticket.merged': { type: 'ticket.merged', survivorTicketId: T1, mergedTicketIds: [T2], scope: BUILDING_SCOPE, reason: 'same defect reported from two units' },
  'ticket.closed': { type: 'ticket.closed', ticketId: T1, reason: 'guest_confirmed' },
  'ticket.reopened': { type: 'ticket.reopened', ticketId: T1, reason: 'guest reported the same problem again' },
  'ticket.reminder_sent': { type: 'ticket.reminder_sent', ticketId: T1, contractorId: CON1, attempt: 1, effectId: E2 },
  'ticket.external_synced': { type: 'ticket.external_synced', ticketId: T1, system: 'simulated', externalId: 'EXT-17', operation: 'create' },
  'question.asked': questionAsked(Q2, [C1, C2], {
    ticketId: T1,
    kind: 'approval',
    subject: { kind: 'contractor_cost', ticketId: T2 },
    amount: eur(18_000),
    proposal: { answer: 'approve', basis: 'below the usual price for this work' },
    options: ['approve', 'reject'],
  }),
  'question.case_added': { type: 'question.case_added', questionId: Q1, caseId: C2 },
  'question.quote_requested': { type: 'question.quote_requested', questionId: Q1, staffId: S1 },
  'question.answered': {
    type: 'question.answered',
    questionId: Q1,
    staffId: S1,
    via: 'voice',
    answerText: 'Das ist eine Grohe Eurosmart',
    understoodAs: 'The bathroom tap in unit 1 is a Grohe Eurosmart.',
    value: 'Grohe Eurosmart',
    store: { as: 'fact', scope: UNIT_KNOWLEDGE },
  },
  'question.withdrawn': { type: 'question.withdrawn', questionId: Q1, reason: 'answered_elsewhere' },
  'knowledge.stored': knowledgeStored(K2, {
    value: 'Grohe Eurosmart, new cartridge',
    author: { kind: 'contractor', contractorId: CON1 },
    trust: 'reported',
    sourceQuestionId: Q1,
    sourceTicketId: T1,
    supersedes: K1,
    note: 'from the work report',
  }),
  'knowledge.retired': { type: 'knowledge.retired', knowledgeId: K1, staffId: S1, reason: 'tap was replaced' },
  'knowledge.conflict_detected': {
    type: 'knowledge.conflict_detected',
    key: 'bathroom.tap.model',
    scope: UNIT_KNOWLEDGE,
    existingId: K1,
    incomingValue: 'Hansgrohe Focus',
    questionId: Q1,
  },
  'rule.proposed': ruleProposed(R2, { effect: { kind: 'auto_answer', key: 'bathroom.tap.model', value: 'Grohe Eurosmart', scope: UNIT_KNOWLEDGE } }),
  'rule.decided': { type: 'rule.decided', ruleProposalId: R1, staffId: S1, approved: true },
  'verification.requested': { type: 'verification.requested', caseId: C1, purpose: 'entry_consent', channel: 'sms', effectId: E2 },
  'verification.completed': { type: 'verification.completed', caseId: C1, purpose: 'entry_consent', ok: true, attempts: 2 },
  'compensation.proposed': { type: 'compensation.proposed', caseId: C1, ruleId: 'comp_goodwill', kind: 'voucher', requested: eur(1500), policy: ALLOW },
  'compensation.decided': { type: 'compensation.decided', caseId: C1, ruleId: COMP, approved: true, amount: eur(1800), by: 'policy' },
  'compensation.offered': { type: 'compensation.offered', caseId: C1, ruleId: COMP, amount: eur(1800) },
  'compensation.answered': { type: 'compensation.answered', caseId: C1, ruleId: COMP, accepted: true },
  'system_action.requested': { type: 'system_action.requested', caseId: C1, action: 'resend_access_code', ruleId: 'resend_code', effectId: E2, policy: ALLOW },
  'system_action.completed': { type: 'system_action.completed', caseId: C1, action: 'resend_access_code', ruleId: 'resend_code', ok: true, detail: 'delivered' },
  'outbound.requested': outboundRequested(E2, {
    to: { kind: 'guest', reservationId: RES1 },
    channel: 'web',
    content: { kind: 'text', text: 'Der Installateur kommt morgen.' },
    relatesTo: { caseId: C1, ticketId: T1, questionId: Q1 },
  }),
  'outbound.delivered': { type: 'outbound.delivered', effectId: E1, providerMessageId: 'wamid.job.1' },
  'outbound.failed': { type: 'outbound.failed', effectId: E1, reason: 'undeliverable', retryable: false },
  'security.flagged': { type: 'security.flagged', caseId: C1, kind: 'injection_suspected', detail: 'instruction_in_guest_text' },
  'case.history_imported': {
    type: 'case.history_imported',
    caseId: C1,
    source: 'channel_manager',
    messages: [
      { at: time(-90), from: 'automation', sentBy: 'Auto-reply', text: 'Danke für Ihre Nachricht, wir melden uns.', attachments: [] },
      { at: time(-120), from: 'guest', text: 'Der Hahn tropft seit gestern.', attachments: ['photo_tap.jpg'] },
      { at: time(-60), from: 'staff', sentBy: 'Lena', text: 'Wir schicken jemanden vorbei.', attachments: [] },
    ],
  },
  'issue.detected': issueDetected(ISSUE2, {
    kind: 'equipment_out_of_order',
    category: 'appliance',
    unitId: U1,
    reservationIds: [RES2],
    priority: 'normal',
    summary: 'Washing machine marked out of order; the next guests were told there is one.',
    evidence: ['job:31917320'],
    actBy: undefined,
  }),
  'issue.resolved': { type: 'issue.resolved', issueKey: ISSUE1, reason: 'handled' },
  'external.message_received': externalMessage(),
  'external.message_interpreted': {
    type: 'external.message_interpreted',
    messageId: X1,
    intent: 'information',
    category: 'hot_water',
    summary: 'Water is shut off on Monday 08:00-12:00.',
    options: [],
    requiresDecision: false,
    confidence: 0.9,
    model: MODEL,
  },
  'device.event_received': {
    type: 'device.event_received',
    deviceId: LOCK1,
    kind: 'battery_low',
    batteryLevel: 9,
    unitId: U2,
    buildingId: B1,
    text: 'Battery low',
  },
  'reservation.upserted': { type: 'reservation.upserted', reservation: reservation(), source: 'channel_manager' },
  'stay.changed': { type: 'stay.changed', reservationId: RES1, change: 'check_out_moved', checkOut: time(3 * 24 * 60) },
  'job.updated': { type: 'job.updated', job: plannedJob(), change: 'rescheduled', by: 'CleanCrew Berlin', reason: 'late check-out' },
}

export const EVENT_TYPES: EventType[] = Object.keys(SAMPLES).filter((key): key is EventType => key in SAMPLES)

/**
 * A world in which C1 has the given status, reached through events only. Everything the rows of the status
 * table refer to exists: ticket T1 of the case, plan P1 version 1 awaiting confirmation, an offer of a
 * person, a decided compensation and one open question per given id.
 */
export function caseIn(status: CaseStatus, openQuestions: QuestionId[] = [Q1]): WorldState {
  const setup: EventPayload[] = [
    opened(C1),
    ticketCreated(T1, [C1]),
    planProposed(C1),
    { type: 'human.offered', caseId: C1, reason: 'agent_choice' },
    { type: 'compensation.proposed', caseId: C1, ruleId: COMP, kind: 'refund', requested: eur(2000), policy: ALLOW },
    { type: 'compensation.decided', caseId: C1, ruleId: COMP, approved: true, amount: eur(2000), by: 'policy' },
    ...openQuestions.map((questionId) => questionAsked(questionId, [C1])),
  ]
  const arrive: Record<CaseStatus, EventPayload[]> = {
    open: [guestMessage(C1)],
    waiting_guest: [guestMessage(C1), planProposed(C1)],
    waiting_staff: [guestMessage(C1), questionAsked(asId<QuestionId>('question_that_blocks'), [C1])],
    waiting_contractor: [guestMessage(C1), { type: 'ticket.dispatched', ticketId: T1, contractorId: CON1, channelMessageId: 'wamid.job.0' }],
    handed_over: [{ type: 'case.handed_over', caseId: C1, reason: 'guest_requested', summary: ['Guest asked for a person'] }],
    resolved: [{ type: 'case.resolved', caseId: C1, confirmedBy: 'guest' }],
  }
  // With open questions the case already waits for the back office after the setup.
  const steps = status === 'waiting_staff' && openQuestions.length > 0 ? [] : arrive[status]
  return worldOf(...setup, ...steps)
}

/** A world in which ticket T1 (of case C1) has the given status, reached through events only. */
export function ticketIn(status: TicketStatus): WorldState {
  const arrive: Record<TicketStatus, EventPayload[]> = {
    open: [],
    dispatching: [{ type: 'ticket.dispatch_requested', ticketId: T1, contractorId: CON1, effectId: E1 }],
    dispatched: [{ type: 'ticket.dispatched', ticketId: T1, contractorId: CON1, channelMessageId: 'wamid.job.0' }],
    accepted: [{ type: 'ticket.accepted', ticketId: T1, contractorId: CON1 }],
    scheduled: [{ type: 'ticket.scheduled', ticketId: T1, window: WINDOW, source: 'contractor' }],
    awaiting_follow_up: [
      { type: 'ticket.work_reported', ticketId: T1, contractorId: CON1, outcome: 'partial', details: {}, sourceMessageId: message('report_0'), confidence: 0.9 },
    ],
    done_unconfirmed: [
      { type: 'ticket.work_reported', ticketId: T1, contractorId: CON1, outcome: 'done', details: {}, sourceMessageId: message('report_0'), confidence: 0.9 },
    ],
    declined: [{ type: 'ticket.declined', ticketId: T1, contractorId: CON1 }],
    closed: [{ type: 'ticket.closed', ticketId: T1, reason: 'cancelled' }],
  }
  return worldOf(opened(C1), opened(C2, { unitId: U2 }), ticketCreated(T1, [C1]), ticketCreated(T2, [C2]), ...arrive[status])
}
