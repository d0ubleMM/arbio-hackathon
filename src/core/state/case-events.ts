import { workCheckReference } from '../guest-turns'
import { compensationRequestTurn, currentCompensationEntry, requestReference } from '../compensation-request'
import { guestInputCount } from '../ticket-desk'
import { scheduleAfterResolution } from '../service-recovery/state'
import { freshWifiEpisode } from '../wifi'
import { isConfirmed, RESERVED_FACTS } from '@core/contracts'
import type {
  CaseId,
  CaseMedia,
  CaseOpened,
  CaseState,
  EventId,
  CompensationState,
  FactAssertion,
  FactSet,
  FactValue,
  IsoTime,
  IssueState,
  LiveSessionCompleted,
  MediaAnalyzed,
  MediaId,
  MediaKind,
  Money,
  SelfHelpAttemptState,
  SelfHelpResult,
  WorldState,
} from '@core/contracts'
import { CASE_STATUS_AFTER, caseStatusAfter, caseStatusAfterAgentMessage } from './status'
import type { CaseStatusEvent } from './status'
import { issueNote, withNote } from './notes'
import { lookup, optional, put, union, upsert } from './util'
import { changeCase } from './world'
import type { Handlers } from './world'

/** Handler for an event about exactly one case. An unknown case leaves the world as it is. */
const GRANTED: readonly CompensationState['status'][] = ['approved', 'offered', 'accepted']

function onCase<P extends { caseId: CaseId }>(change: (current: CaseState, payload: P, at: IsoTime, eventId: EventId) => CaseState) {
  return (world: WorldState, payload: P, at: IsoTime, eventId: EventId): WorldState =>
    changeCase(world, payload.caseId, (current) => change(current, payload, at, eventId))
}

/** A replaced or withdrawn visit plan cannot authorize a technician's next visit. History stays in the log. */
function withoutPlanAccess(c: CaseState): FactSet {
  if (!c.plan?.asks.some(ask => ask.kind === 'entry_consent' || ask.kind === 'presence_window')) return c.facts
  const facts = { ...c.facts }
  for (const key of [RESERVED_FACTS.accessMode, RESERVED_FACTS.accessFrom, RESERVED_FACTS.accessTo]) {
    const fact = facts[key]
    // Old OTP grants can refer to the verification event instead of the plan confirmation.
    // Staff scheduling details can survive a revision, but permission to enter alone never does.
    const independent = fact?.provenance === 'staff_stated' || fact?.provenance === 'system'
    if (!independent || (key === RESERVED_FACTS.accessMode && fact?.value !== 'guest_present')) delete facts[key]
  }
  return facts
}

function waitBeforeHandover(c: CaseState, at: IsoTime): CaseState['waitBeforeHandover'] {
  if (c.status === 'handed_over') return c.waitBeforeHandover
  if (c.status !== 'waiting_guest' && c.status !== 'waiting_contractor') return undefined
  return { on: c.status, since: at, guestMessageId: c.transcript.findLast((entry) => entry.from === 'guest')?.id }
}

function statusAfterReturn(world: WorldState, c: CaseState): CaseState['status'] {
  if (c.status === 'handed_over' && c.questionIds.some((id) => lookup(world.questions, id)?.status === 'open')) return 'waiting_staff'
  const waiting = c.status === 'handed_over' ? c.waitBeforeHandover : undefined
  const guestStillWaiting = waiting !== undefined && c.lastGuestActivityAt <= waiting.since &&
    c.transcript.findLast((entry) => entry.from === 'guest')?.id === waiting.guestMessageId
  if (guestStillWaiting && waiting?.on === 'waiting_guest') return 'waiting_guest'
  if (guestStillWaiting && waiting?.on === 'waiting_contractor' && c.ticketIds.some((id) => {
    const ticket = lookup(world.tickets, id)
    return ticket && ['dispatching', 'dispatched', 'accepted', 'scheduled'].includes(ticket.status)
  })) return 'waiting_contractor'
  return caseStatusAfter(c.status, 'case.returned_to_agent')
}

function newCase(p: CaseOpened, at: IsoTime): CaseState {
  return {
    id: p.caseId,
    reservationId: p.reservationId,
    ...(p.guestId === undefined ? {} : {guestId:p.guestId}),
    unitId: p.unitId,
    buildingId: p.buildingId,
    channel: p.channel,
    source: p.source ?? 'guest',
    language: p.language,
    status: CASE_STATUS_AFTER['case.opened'],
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
    issueKeys: p.issueKey === undefined ? [] : [p.issueKey],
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
    lastSeq: 0,
  }
}

/**
 * A case opened for a known issue joins the issue and gets its note, like the cases that already named the key
 * when the issue was detected. A key the world does not know yet stays on the case; issue.detected links it.
 */
function onCaseOpened(world: WorldState, p: CaseOpened, at: IsoTime): WorldState {
  if (lookup(world.cases, p.caseId) !== undefined) return world
  const issue = p.issueKey === undefined ? undefined : lookup(world.issues, p.issueKey)
  const created = newCase(p, at)
  if (issue === undefined) return { ...world, cases: put(world.cases, p.caseId, created) }
  const linked: IssueState = { ...issue, caseIds: union(issue.caseIds, [created.id]) }
  return {
    ...world,
    cases: put(world.cases, p.caseId, withNote(created, issueNote(issue, at))),
    issues: put(world.issues, issue.issueKey, linked),
  }
}

/** The guest did something. */
function afterGuest(c: CaseState, event: CaseStatusEvent, at: IsoTime): Pick<CaseState, 'status' | 'lastGuestActivityAt'> {
  return { status: caseStatusAfter(c.status, event), lastGuestActivityAt: at }
}

/** The agent asked for a decision. Ticket updates and status messages do not change its position. */
function afterDecisionRequest(c: CaseState, event: CaseStatusEvent, at: IsoTime) {
  return { status: caseStatusAfter(c.status, event), lastAgentActivityAt: at, guestInputsAtDecision: guestInputCount(c) }
}

// ---------------------------------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------------------------------

/** Lists hold the chosen options of a multiple-choice fact, so their order carries no meaning. */
function sameValue(a: FactValue, b: FactValue): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return a === b
  return a.length === b.length && a.every((item) => b.includes(item)) && b.every((item) => a.includes(item))
}

/**
 * The latest assertion wins, with one exception: a model reading the same value out of a later message
 * does not take away a confirmation. Otherwise a follow-up such as "it still drips" would turn a confirmed
 * fact back into a guess, and the work resting on it would lose its basis. A different value always wins:
 * a contradiction has to become visible so that it is confirmed anew.
 */
function restatesConfirmed(current: FactAssertion, incoming: FactAssertion): boolean {
  return isConfirmed(current) && !isConfirmed(incoming) && sameValue(current.value, incoming.value)
}

/** null or blank text: "could not tell" (FactAssertion.value). */
function isUnknownValue(value: FactValue): boolean {
  return value === null || (typeof value === 'string' && value.trim() === '')
}

/**
 * A model that could not tell from a later message does not erase what is already known: the fact would turn
 * unknown and the agent would ask the guest again. Only a confirmed "unknown" (e.g. staff) replaces a value.
 */
function forgetsKnown(current: FactAssertion, incoming: FactAssertion): boolean {
  return isUnknownValue(incoming.value) && !isUnknownValue(current.value) && !isConfirmed(incoming)
}

function withAssertion(facts: FactSet, incoming: FactAssertion): FactSet {
  const current = lookup(facts, incoming.key)
  if (current !== undefined && (restatesConfirmed(current, incoming) || forgetsKnown(current, incoming))) return facts
  return put(facts, incoming.key, incoming)
}

// ---------------------------------------------------------------------------------------------------
// Media
// ---------------------------------------------------------------------------------------------------

/** A second announcement of the same media item replaces the entry but keeps what was found in it. */
function withMedia(media: CaseMedia[], entry: CaseMedia): CaseMedia[] {
  return upsert(
    media,
    (m) => m.mediaId === entry.mediaId,
    (known) => ({ ...entry, ...optional('analysis', known?.analysis) }),
  )
}

function withAnalysis(media: CaseMedia[], p: MediaAnalyzed): CaseMedia[] {
  if (!media.some((m) => m.mediaId === p.mediaId)) return media
  const analysis = { purpose: p.purpose, verdict: p.verdict, sameRoom: p.sameRoom, findings: p.findings, openPoints: p.openPoints }
  return media.map((m) => (m.mediaId === p.mediaId ? { ...m, analysis } : m))
}

/**
 * Stills and clips of a live session belong to the case like uploads do. They are added here unless an
 * earlier guest.media_received already announced them, so that briefs and plan cards can refer to them
 * either way.
 */
function withLiveMedia(media: CaseMedia[], p: LiveSessionCompleted, at: IsoTime): CaseMedia[] {
  const known = new Set(media.map((m) => m.mediaId))
  const added: CaseMedia[] = []
  const add = (mediaIds: readonly MediaId[], kind: MediaKind): void => {
    for (const mediaId of mediaIds) {
      if (known.has(mediaId)) continue
      known.add(mediaId)
      added.push({ mediaId, kind, origin: 'live_session', capturedLive: true, at })
    }
  }
  add(p.stillIds, 'photo')
  add(p.clipIds, 'video')
  return added.length === 0 ? media : [...media, ...added]
}

// ---------------------------------------------------------------------------------------------------
// Self-help
// ---------------------------------------------------------------------------------------------------

/** The result belongs to the latest attempt of the step. A result without a recorded attempt creates one. */
function withSelfHelpResult(attempts: SelfHelpAttemptState[], p: SelfHelpResult, at: IsoTime): SelfHelpAttemptState[] {
  const result = { worked: p.worked, ...optional('observation', p.observation) }
  const latest = attempts.findLastIndex((a) => a.stepId === p.stepId)
  if (latest === -1) {
    const via = p.via === 'live_session' ? 'live_session' : 'chat'
    return [...attempts, { stepId: p.stepId, attempt: 1, at, via, ...result }]
  }
  // Rebuilt field by field so that an observation from an earlier result does not survive.
  return attempts.map((a, i) => (i === latest ? { stepId: a.stepId, attempt: a.attempt, at: a.at, via: a.via, ...result } : a))
}

// ---------------------------------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------------------------------

const sameRule = (ruleId: string) => (entry: { ruleId: string }) => entry.ruleId === ruleId

/**
 * A decision or an offer without a recorded proposal should not happen. If it does, the amount is still
 * kept, so that money that was granted always counts against the limits. The kind is then unknown and
 * recorded as a refund.
 */
function unproposed(c: CaseState, ruleId: string, amount: Money, at: IsoTime): CompensationState {
  const request = compensationRequestTurn(c)
  return { ruleId, kind: 'refund', requested: amount, status: 'proposed', at, requestReference: request ? requestReference(request) : null }
}

// ---------------------------------------------------------------------------------------------------

export const caseHandlers = {
  'case.opened': onCaseOpened,

  'guest.message_received': onCase((c, p, at) => {
    const workCheckKey = workCheckReference(c, p)
    const transcript = p.voiceEmotion && !p.text.trim() ? c.transcript : [...c.transcript, { id: p.messageId, from: 'guest' as const, text: p.text, at, via: p.via, mediaIds: [...p.mediaIds],
      ...(workCheckKey && { relatesTo: { workCheckKey } }) }]
    if (workCheckKey) return { ...c, transcript }
    return { ...c, transcript, guestContactCount: c.guestContactCount + 1, ...afterGuest(c, 'guest.message_received', at) }
  }),

  'guest.media_received': onCase((c, p, at) => ({
    ...c,
    media: withMedia(c.media, {
      mediaId: p.mediaId,
      kind: p.kind,
      origin: p.origin,
      capturedLive: p.capturedLive,
      at,
      ...optional('label', p.label),
    }),
    ...afterGuest(c, 'guest.media_received', at),
  })),

  'case.classified': onCase((c, p) => ({
    ...c,
    playbookId: p.playbookId,
    category: p.category,
    classificationConfidence: p.confidence,
  })),

  'facts.asserted': onCase((c, p) => {
    const latest = c.transcript.at(-1)
    const newOutage = c.playbookId === 'wifi' && c.owner.kind === 'agent' && c.status !== 'handed_over' &&
      c.status !== 'resolved' && c.resolution.reportedWorked !== true && latest?.from === 'guest' && !latest.historical &&
      c.facts['wifi.restored']?.value === true &&
      p.source === 'perception' && p.assertions.some(a => a.key === 'wifi.restored' && a.value === false && (a.confidence ?? 0) >= 0.8)
    const episode = newOutage ? freshWifiEpisode(c) : undefined
    return {
      ...c,
      ...episode,
      facts: p.assertions.reduce(withAssertion, episode?.facts ?? c.facts),
      factHistory: [...c.factHistory, ...p.assertions],
      // An empty summary says nothing about the guest's situation, so it does not replace what is known.
      ...(p.guestSummary !== undefined && p.guestSummary.length > 0 ? { guestSummary: [...p.guestSummary] } : {}),
      ...optional('tone', p.tone),
      ...optional('wantsHuman', p.wantsHuman),
    }
  }),

  'media.analyzed': onCase((c, p) => {
    const media = withAnalysis(c.media, p)
    return media === c.media ? c : { ...c, media }
  }),

  // The guest's "Ist es das?" for one finding. Unknown media, a media without analysis or an index out of
  // range change nothing.
  'finding.confirmed': onCase((c, p) => {
    const position = c.media.findIndex((m) => m.mediaId === p.mediaId)
    const target = position === -1 ? undefined : c.media[position]
    const analysis = target?.analysis
    if (target === undefined || analysis === undefined) return c
    if (!Number.isInteger(p.index) || p.index < 0 || p.index >= analysis.findings.length) return c
    const finding = analysis.findings[p.index]
    if (finding === undefined || finding.confirmedByGuest === p.confirmed) return c
    const findings = analysis.findings.map((f, i) => (i === p.index ? { ...f, confirmedByGuest: p.confirmed } : f))
    const updated: CaseMedia = { ...target, analysis: { ...analysis, findings } }
    return { ...c, media: c.media.map((m, i) => (i === position ? updated : m)) }
  }),

  'decision.recorded': onCase(({ activeStaffReturnNoteId, ...c }, p, at) => ({
    ...c,
    ...optional('activeStaffReturnNoteId', p.chosen.type === 'wait' ? activeStaffReturnNoteId : undefined),
    lastDecision: { decisionId: p.decisionId, chosen: p.chosen, executed: p.executed, at },
  })),

  'agent.message_sent': onCase((c, p, at) => ({
    ...c,
    transcript: [
      ...c.transcript,
      { id: p.messageId, from: 'agent', text: p.text, at, kind: p.kind, mediaIds: [], ...optional('relatesTo', p.relatesTo) },
    ],
    status: p.serviceFollowUp || p.makeRightAsk ? c.status : caseStatusAfterAgentMessage(c.status, p.kind),
    ...(p.serviceFollowUp && { serviceFollowUp: { ...p.serviceFollowUp, at, ...optional('replyMessageId', c.serviceFollowUp?.replyMessageId) } }),
    ...(p.makeRightAsk && { serviceRecovery: 'asked' as const }),
    lastAgentActivityAt: at,
  })),

  'self_help.attempted': onCase((c, p, at) => {
    if (c.selfHelp.some((a) => a.stepId === p.stepId && a.attempt === p.attempt)) return c
    return { ...c, selfHelp: [...c.selfHelp, { stepId: p.stepId, attempt: p.attempt, at, via: p.via }], lastAgentActivityAt: at }
  }),

  'self_help.result': onCase((c, p, at) => ({
    ...c,
    selfHelp: withSelfHelpResult(c.selfHelp, p, at),
    ...afterGuest(c, 'self_help.result', at),
  })),

  'plan.proposed': onCase((c, p, at) => ({
    ...c,
    facts: withoutPlanAccess(c),
    plan: {
      planId: p.planId,
      version: p.version,
      status: 'proposed',
      understanding: p.understanding,
      steps: p.steps,
      asks: p.asks,
      basedOnFacts: p.basedOnFacts,
      findingMediaIds: p.findingMediaIds,
      answers: {},
      proposedAt: at,
    },
    ...afterDecisionRequest(c, 'plan.proposed', at),
  })),

  // Only the plan that is on the table can be confirmed: a stale card, a superseded plan or a second tap
  // changes nothing.
  'plan.confirmed': onCase((c, p, at, eventId) => {
    const plan = c.plan
    if (plan === undefined || plan.status !== 'proposed' || plan.planId !== p.planId || plan.version !== p.version) return c
    return {
      ...c,
      plan: { ...plan, status: 'confirmed', answers: { ...p.answers }, confirmedAt: at, confirmationEventId: eventId },
      ...afterGuest(c, 'plan.confirmed', at),
    }
  }),

  // Whatever version the guest was looking at: once they ask for a correction, no plan stays confirmable.
  'plan.correction_requested': onCase((c, _p, at) => ({
    ...c,
    facts: withoutPlanAccess(c),
    ...(c.plan === undefined ? {} : { plan: { ...c.plan, status: 'superseded' } }),
    ...afterGuest(c, 'plan.correction_requested', at),
  })),

  // reportedWorked carries no time of its own, so it always means "the answer to the latest check".
  'resolution.check_sent': (world, p, at, id) => changeCase(world, p.caseId, c => {
    const { reportedWorked: _previousAnswer, workCheck: _previousWork, ...resolution } = c.resolution
    const jobs = p.ticketIds.map(ticketId => ({ ticketId, reportCount: world.tickets[ticketId]?.reports.length ?? 0 }))
    const workCheck = jobs.length ? { id, jobs, guestInputCount: guestInputCount(c) } : undefined
    return { ...c, resolution: { ...resolution, checkSentAt: at, ...optional('workCheck', workCheck) }, lastAgentActivityAt: at }
  }),

  'resolution.reported': onCase((c, p, at) => ({
    ...c,
    resolution: { ...c.resolution, reportedWorked: p.worked },
    ...afterGuest(c, 'resolution.reported', at),
  })),

  'case.resolved': onCase(({ activeStaffReturnNoteId: _note, waitBeforeHandover: _wait, ...c }, p, at) => ({
    ...c,
    resolution: { ...c.resolution, resolvedAt: at, confirmedBy: p.confirmedBy },
    ...optional('serviceFollowUp', scheduleAfterResolution(c, p.confirmedBy, at)),
    status: caseStatusAfter(c.status, 'case.resolved'),
  })),

  'case.reopened': onCase(({ activeStaffReturnNoteId: _note, waitBeforeHandover: _wait, serviceFollowUp, ...c }, p) => ({
    ...c,
    ...(c.playbookId === 'wifi' ? freshWifiEpisode(c) : {}),
    resolution: { reopenCount: c.resolution.reopenCount + 1 },
    ...(p.fromServiceFollowUp && serviceFollowUp?.phase === 'callback_offered' && { serviceFollowUp }),
    status: caseStatusAfter(c.status, 'case.reopened'),
  })),

  'signal.raised': onCase((c, p, at) => ({
    ...c,
    signals: [...c.signals, { kind: p.signal, level: p.level, at, evidence: p.evidence }],
  })),

  'human.offered': onCase((c, p, at) => ({
    ...c,
    humanOffer: { at, reason: p.reason },
    ...afterDecisionRequest(c, 'human.offered', at),
  })),

  // The guest's own answer is the most reliable statement of whether they want a person.
  'human.offer_answered': onCase((c, p, at) => ({
    ...c,
    ...(c.humanOffer === undefined ? {} : { humanOffer: { ...c.humanOffer, accepted: p.accepted } }),
    wantsHuman: p.accepted,
    ...afterGuest(c, 'human.offer_answered', at),
  })),

  'human.requested': onCase((c, _p, at) => ({ ...c, wantsHuman: true, lastGuestActivityAt: at })),

  'case.handed_over': onCase(({ activeStaffReturnNoteId: _note, ...c }, p, at) => ({
    ...c,
    ...optional('waitBeforeHandover', waitBeforeHandover(c, at)),
    handover: { reason: p.reason, summary: [...p.summary], at },
    status: caseStatusAfter(c.status, 'case.handed_over'),
  })),

  'case.taken_over': onCase(({ activeStaffReturnNoteId: _note, ...c }, p, at) => ({
    ...c,
    ...optional('waitBeforeHandover', waitBeforeHandover(c, at)),
    owner: { kind: 'staff', staffId: p.staffId },
    status: caseStatusAfter(c.status, 'case.taken_over'),
  })),

  // A person has dealt with the case, so the wish for a person is met. Without the reset the agent would
  // hand the case straight back.
  'case.returned_to_agent': (world, p, at, eventId) => changeCase(world, p.caseId, (current) => {
    const { waitBeforeHandover: _wait, activeStaffReturnNoteId: _note, ...c } = current
    const returned: CaseState = {
      ...c,
      owner: { kind: 'agent' },
      wantsHuman: false,
      status: statusAfterReturn(world, current),
    }
    const note = p.note?.trim()
    return note ? withNote({ ...returned, activeStaffReturnNoteId: eventId }, { at, kind: 'staff_return', text: note, refId: eventId }) : returned
  }),

  'staff.message_sent': onCase((c, p, at) => ({
    ...c,
    transcript: [...c.transcript, { id: p.messageId, from: 'staff', text: p.text, at, mediaIds: [] }],
  })),

  'live.session_offered': onCase((c, p, at) => ({
    ...c,
    liveSession: { status: 'offered', openPoints: [...p.openPoints], missingEvidence: [] },
    ...afterDecisionRequest(c, 'live.session_offered', at),
  })),

  'live.session_started': onCase((c, p, at) => ({
    ...c,
    liveSession: { status: 'started', startedAt: at, sessionId: p.sessionId, openPoints: c.liveSession?.openPoints ?? [], missingEvidence: [] },
    lastGuestActivityAt: at,
  })),

  'live.session_completed': onCase((c, p, at) => ({
    ...c,
    liveSession: {
      status: 'completed',
      ...(c.liveSession?.startedAt ? { startedAt: c.liveSession.startedAt } : {}),
      ...(p.cleanlinessComparison ? { cleanlinessComparison: p.cleanlinessComparison, comparisonGuestInputCount: c.guestContactCount } : {}),
      sessionId: p.sessionId,
      openPoints: c.liveSession?.openPoints ?? [],
      endReason: p.endReason,
      missingEvidence: [...p.missingEvidence],
    },
    media: withLiveMedia(c.media, p, at),
    ...afterGuest(c, 'live.session_completed', at),
  })),

  // A new request starts a new code, so the attempts start again.
  'verification.requested': onCase((c, p, at) => ({
    ...c,
    verifications: upsert(
      c.verifications,
      (v) => v.purpose === p.purpose,
      () => ({ purpose: p.purpose, status: 'requested', attempts: 0, at }),
    ),
    ...afterDecisionRequest(c, 'verification.requested', at),
  })),

  'verification.completed': onCase((c, p, at) => ({
    ...c,
    verifications: upsert(
      c.verifications,
      (v) => v.purpose === p.purpose,
      () => ({ purpose: p.purpose, status: p.ok ? 'passed' : 'failed', attempts: p.attempts, at }),
    ),
    ...afterGuest(c, 'verification.completed', at),
  })),

  // A new proposal for the same rule starts over: the earlier amount and decision no longer apply.
  // A rule whose money was already granted (approved, offered or accepted) keeps that entry: a second
  // proposal must not erase it, or the policy's limits would undercount what this reservation received.
  'compensation.proposed': onCase((c, p, at) => {
    const request = compensationRequestTurn(c)
    const granted = c.compensation.some(e => e.ruleId === p.ruleId && GRANTED.includes(e.status) &&
      (e.status === 'accepted' || !request || currentCompensationEntry(c, e)))
    if (granted) return c
    return {
      ...c,
      compensation: upsert(c.compensation, sameRule(p.ruleId), () => ({
        ruleId: p.ruleId,
        kind: p.kind,
        requestReference: request ? requestReference(request) : null,
        requested: p.requested,
        status: 'proposed',
        at,
      })),
    }
  }),

  'compensation.decided': onCase((c, p, at) => ({
    ...c,
    compensation: upsert(c.compensation, sameRule(p.ruleId), (known) => ({
      ...(known ?? unproposed(c, p.ruleId, p.amount, at)),
      amount: p.amount,
      status: p.approved ? 'approved' : 'rejected',
      decidedBy: p.by,
      at,
    })),
  })),

  'compensation.offered': onCase((c, p, at) => ({
    ...c,
    compensation: upsert(c.compensation, sameRule(p.ruleId), (known) => ({
      ...(known ?? unproposed(c, p.ruleId, p.amount, at)),
      amount: p.amount,
      status: 'offered',
      at,
    })),
    ...afterDecisionRequest(c, 'compensation.offered', at),
  })),

  'compensation.answered': onCase((c, p, at) => ({
    ...c,
    compensation: c.compensation.map((entry) =>
      entry.ruleId === p.ruleId ? { ...entry, status: p.accepted ? 'accepted' : 'declined', at } : entry,
    ),
    ...afterGuest(c, 'compensation.answered', at),
  })),

  'system_action.requested': onCase((c, p, at) => ({
    ...c,
    systemActions: upsert(c.systemActions, sameRule(p.ruleId), () => ({
      ruleId: p.ruleId,
      action: p.action,
      status: 'requested',
      at,
    })),
  })),

  'system_action.completed': onCase((c, p, at) => ({
    ...c,
    systemActions: upsert(c.systemActions, sameRule(p.ruleId), () => ({
      ruleId: p.ruleId,
      action: p.action,
      status: p.ok ? 'done' : 'failed',
      ...optional('detail', p.detail),
      at,
    })),
  })),
} satisfies Partial<Handlers>
