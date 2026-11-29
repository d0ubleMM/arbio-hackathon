import type { VisitArrival } from './arrival'
import type { CrewVisitEvidence } from './crew-evidence'
import type {
  BuildingId,
  CaseId,
  ContractorId,
  DecisionId,
  EventId,
  EffectId,
  GuestId,
  IsoTime,
  KnowledgeId,
  MediaId,
  MessageId,
  PlanId,
  QuestionId,
  ReservationId,
  RuleProposalId,
  StaffId,
  TicketId,
  UnitId,
} from './ids'
import type { CaseCategory, KnowledgeScope, LanguageTag, Money, Scope, Team, TicketPriority, TimeWindow } from './common'
import type { AgentAction, CaseStatus, HandoverReason, QuestionKind, SignalKind } from './actions'
import type { FactAssertion, FactSet, FactValue, MediaFinding, MediaKind, MediaOrigin, MediaPurpose, MediaVerdict } from './facts'
import type {
  AgentMessageKind,
  CaseChannel,
  ContractorOutcome,
  CraftsmanBrief,
  DeviceEventKind,
  GuestTone,
  KnowledgeAuthor,
  LiveEndReasonCode,
  OutboundRequested,
  PlanAsk,
  PlanStep,
  ProactiveIssueKind,
  QuestionSubject,
  RuleEffect,
  TicketClosed,
  WorkReportDetails,
} from './events'
import type { SystemActionType } from './playbook'
import type { PartyRole } from './reference'
import type { VerificationPurpose } from './security'

/**
 * STATE: everything here is a pure fold over the event log (see StateApi.apply in api.ts).
 *
 * How CaseState.status follows from events (the reducer implements exactly this table):
 *   case.opened                                              -> open
 *   guest.message_received, guest.media_received,
 *   plan.confirmed, plan.correction_requested,
 *   resolution.reported, self_help.result,
 *   human.offer_answered, compensation.answered,
 *   verification.completed, live.session_completed           -> open            (the agent's turn)
 *   agent.message_sent of kind question | instruction |
 *   check | offer, plan.proposed, compensation.offered,
 *   human.offered, live.session_offered,
 *   verification.requested                                   -> waiting_guest
 *   question.asked that lists the case                       -> waiting_staff
 *   question.answered / question.withdrawn, when no other
 *   open question lists the case                             -> open
 *   ticket.dispatched | accepted | scheduled for a ticket
 *   of the case, when the case was open                      -> waiting_contractor
 *   ticket.work_reported | declined | dispatch_failed        -> open
 *   case.handed_over, case.taken_over                        -> handed_over
 *   case.returned_to_agent                                   -> continuing wait or open
 *   case.resolved                                            -> resolved   (also from handed_over: staff may close it)
 *   case.reopened                                            -> open
 * A case that is handed_over only leaves that status through case.returned_to_agent, case.resolved or
 * case.reopened; a resolved case only through case.reopened or case.returned_to_agent. Events not listed do not
 * change the status.
 */

export interface TranscriptEntry {
  id: MessageId
  /** automation: the company's earlier automatic replies, imported with the history. */
  from: 'guest' | 'agent' | 'staff' | 'automation'
  text: string
  at: IsoTime
  /** For imported history: the colleague's name or "Auto-reply". */
  sentBy?: string
  /** Imported from before the system took the case over (case.history_imported). */
  historical?: boolean
  kind?: AgentMessageKind
  via?: 'chat' | 'voice' | 'video_narration' | 'plan_correction' | 'live_session'
  mediaIds: MediaId[]
  relatesTo?: { factKey?: string; stepId?: string; ticketId?: TicketId; planId?: PlanId; mediaPurpose?: MediaPurpose; workCheckKey?: string }
}

export interface PlanState {
  planId: PlanId
  version: number
  status: 'proposed' | 'confirmed' | 'superseded'
  understanding: string[]
  steps: PlanStep[]
  asks: PlanAsk[]
  basedOnFacts: string[]
  findingMediaIds: MediaId[]
  answers: Record<string, string>
  proposedAt: IsoTime
  confirmedAt?: IsoTime
  confirmationEventId?: EventId
}

export interface SelfHelpAttemptState {
  stepId: string
  attempt: number
  at: IsoTime
  via: 'chat' | 'live_session'
  /** undefined: no result yet. null: could not tell. */
  worked?: boolean | null
  observation?: string
}

export interface CompensationState {
  /** The guest turn that initiated this claim. null records an earlier unsolicited proposal. */
  requestReference?: string | null
  ruleId: string
  kind: 'refund' | 'discount' | 'voucher'
  requested: Money
  /** Set once decided. */
  amount?: Money
  status: 'proposed' | 'approved' | 'rejected' | 'offered' | 'accepted' | 'declined'
  decidedBy?: 'policy' | StaffId
  at: IsoTime
}

export interface SystemActionState {
  ruleId: string
  action: SystemActionType
  status: 'requested' | 'done' | 'failed'
  detail?: string
  at: IsoTime
}

export interface VerificationState {
  purpose: VerificationPurpose
  status: 'requested' | 'passed' | 'failed'
  attempts: number
  /** Time of the last status change. Whether a pass is still valid is decided by the policy rules. */
  at: IsoTime
}

export interface SignalState {
  kind: SignalKind
  level: 1 | 2
  at: IsoTime
  evidence: string
}

export interface CaseMedia {
  mediaId: MediaId
  kind: MediaKind
  origin: MediaOrigin
  capturedLive: boolean
  at: IsoTime
  label?: string
  analysis?: {
    purpose: MediaPurpose
    verdict: MediaVerdict
    sameRoom: boolean | null
    findings: MediaFinding[]
    openPoints: string[]
  }
}

export interface CaseState {
  /** null when an older opening predates all available booking evidence. */
  guestId?: GuestId | null
  serviceFollowUp?: import('./service-recovery').ServiceFollowUp
  /** Guest withdrew checkout follow-up for this stay, including after the case reopens. */
  serviceContactWithdrawn?: true
  serviceRecovery?: 'negative_voice' | 'asked'
  id: CaseId
  reservationId: ReservationId
  unitId: UnitId
  buildingId: BuildingId
  channel: CaseChannel
  /** How the case came about: a guest wrote, it was taken over at start, or the system noticed it. */
  source: 'guest' | 'import' | 'proactive'
  language: LanguageTag
  status: CaseStatus
  owner: { kind: 'agent' } | { kind: 'staff'; staffId: StaffId }
  playbookId: string | null
  category: string | null
  classificationConfidence?: number
  /** Latest assertion per key. */
  facts: FactSet
  factHistory: FactAssertion[]
  /** The guest's situation in their own words, latest version. */
  guestSummary: string[]
  tone: GuestTone
  wantsHuman: boolean
  transcript: TranscriptEntry[]
  /** The latest staff handoff note remains available through the next substantive agent decision. */
  activeStaffReturnNoteId?: EventId
  /** The wait in progress when the agent handed off, if applicable. */
  waitBeforeHandover?: { on: 'waiting_guest' | 'waiting_contractor'; since: IsoTime; guestMessageId?: string }
  /** Internal notes from outside messages, devices, jobs, stays, issues and staff handoffs. Never for guests. */
  notes: CaseNote[]
  /** Proactive issues this case handles. */
  issueKeys: string[]
  media: CaseMedia[]
  plan?: PlanState
  wifiEpisodeMessageIndex?: number
  selfHelp: SelfHelpAttemptState[]
  ticketIds: TicketId[]
  questionIds: QuestionId[]
  compensation: CompensationState[]
  systemActions: SystemActionState[]
  verifications: VerificationState[]
  signals: SignalState[]
  humanOffer?: { at: IsoTime; reason: SignalKind | 'agent_choice'; accepted?: boolean }
  liveSession?: {
    status: 'offered' | 'started' | 'completed'
    startedAt?: IsoTime
    cleanlinessComparison?: import('./events').LiveSessionCompleted['cleanlinessComparison']
    comparisonGuestInputCount?: number
    sessionId?: string
    openPoints: string[]
    endReason?: LiveEndReasonCode
    missingEvidence: string[]
  }
  handover?: { reason: HandoverReason; summary: string[]; at: IsoTime }
  resolution: {
    checkSentAt?: IsoTime
    workCheck?: {
      id: EventId
      jobs: { ticketId: TicketId; reportCount: number }[]
      guestInputCount: number
    }
    reportedWorked?: boolean
    resolvedAt?: IsoTime
    confirmedBy?: 'guest' | 'staff' | 'timeout'
    reopenCount: number
  }
  /** Number of guest messages about the case. Work-check controls are recorded separately in the transcript. */
  guestContactCount: number
  /** Number of substantive guest inputs when the latest guest decision was requested. Rebuilt on replay. */
  guestInputsAtDecision?: number
  lastDecision?: { decisionId: DecisionId; chosen: AgentAction; executed: boolean; at: IsoTime }
  openedAt: IsoTime
  lastGuestActivityAt: IsoTime
  lastAgentActivityAt?: IsoTime
  /** seq of the last event that touched this case. */
  lastSeq: number
}

export type TicketStatus =
  | 'open'
  | 'dispatching'
  | 'dispatched'
  | 'accepted'
  | 'scheduled'
  | 'awaiting_follow_up'
  | 'done_unconfirmed'
  | 'declined'
  | 'closed'

/**
 * How TicketState.status follows from events:
 *   ticket.created -> open; ticket.dispatch_requested -> dispatching; ticket.dispatched -> dispatched;
 *   ticket.dispatch_failed -> open; ticket.accepted -> accepted; ticket.declined -> declined;
 *   ticket.scheduled -> scheduled;
 *   ticket.work_reported: done -> done_unconfirmed; partial | needs_part | no_access -> awaiting_follow_up;
 *                         wrong_team | not_done -> open;
 *   ticket.closed -> closed; ticket.reopened -> open;
 *   ticket.merged -> every merged ticket becomes closed with mergedInto set; the survivor keeps its status.
 */
export interface TicketState {
  /** Private crew observations, scoped to a case and a single assignment/visit incarnation. */
  visitEvidence?: CrewVisitEvidence[]
  arrival?: VisitArrival
  deskProgress?: 'working' | 'blocked' | 'queued'
  deskPriority?: TicketPriority
  deskDueBy?: IsoTime | null
  handledContacts?: { caseId: CaseId; count: number }[]
  id: TicketId
  caseIds: CaseId[]
  scope: Scope
  team: Team
  skill?: string
  category: string
  title: string
  guestLabel: string
  priority: TicketPriority
  dueBy?: IsoTime
  needsAccess: boolean
  brief: CraftsmanBrief
  derivedFrom: { playbookId: string; playbookVersion: number; workRuleId: string }
  dedupeKey: string
  status: TicketStatus
  contractorId?: ContractorId
  /** Contractors who declined, so that they are not asked again. */
  declinedBy: ContractorId[]
  /** Provider ids of job messages sent for this ticket, to map replies. */
  channelMessageIds: string[]
  window?: TimeWindow
  reports: { at: IsoTime; contractorId: ContractorId; outcome: ContractorOutcome; details: WorkReportDetails }[]
  remindersSent: number
  mergedInto?: TicketId
  closedReason?: TicketClosed['reason']
  externalId?: string
  /** Change history for the timeline: what changed and why. */
  changes: { at: IsoTime; reason: string }[]
  createdAt: IsoTime
  updatedAt: IsoTime
  dispatchedAt?: IsoTime
  acceptedAt?: IsoTime
  closedAt?: IsoTime
}

export interface QuestionState {
  id: QuestionId
  caseIds: CaseId[]
  ticketId?: TicketId
  kind: QuestionKind
  subject: QuestionSubject
  team: Team
  urgency: 'now' | 'next_shift'
  text: string
  why: string
  proposal?: { answer: string; basis: string }
  options?: string[]
  bundleKey: string
  knowledgeKey?: string
  amount?: Money
  scopeHint: KnowledgeScope
  status: 'open' | 'answered' | 'withdrawn'
  askedAt: IsoTime
  answer?: {
    staffId: StaffId
    via: 'tap' | 'voice' | 'text'
    answerText: string
    understoodAs: string
    value?: FactValue
    decision?: 'approve' | 'reject'
    amount?: Money
    store: { as: 'fact' | 'precedent' | 'none'; scope: KnowledgeScope | { level: 'case' } }
    at: IsoTime
  }
}

export interface KnowledgeEntry {
  id: KnowledgeId
  kind: 'fact' | 'precedent' | 'rule'
  key: string
  value: FactValue
  scope: KnowledgeScope
  author: KnowledgeAuthor
  trust: 'confirmed' | 'reported'
  at: IsoTime
  sourceQuestionId?: QuestionId
  sourceTicketId?: TicketId
  supersedes?: KnowledgeId
  note?: string
  retired: boolean
}

export interface RuleProposalState {
  id: RuleProposalId
  basedOn: KnowledgeId[]
  text: string
  effect: RuleEffect
  status: 'proposed' | 'approved' | 'rejected'
  proposedAt: IsoTime
  decidedBy?: StaffId
}

/** One requested side effect and what became of it (the outbox). */
export interface EffectState {
  id: EffectId
  request: OutboundRequested
  status: 'pending' | 'delivered' | 'failed'
  providerMessageId?: string
  failure?: { reason: string; retryable: boolean }
  requestedAt: IsoTime
}

export interface WorldState {
  /** seq of the last applied event. 0 for the empty world. */
  seq: number
  cases: Record<CaseId, CaseState>
  tickets: Record<TicketId, TicketState>
  questions: Record<QuestionId, QuestionState>
  knowledge: Record<KnowledgeId, KnowledgeEntry>
  ruleProposals: Record<RuleProposalId, RuleProposalState>
  effects: Record<EffectId, EffectState>
  /** Rules that staff approved; they extend the policy at run time. */
  approvedRules: RuleEffect[]
  /** Proactive issues by issueKey. */
  issues: Record<string, IssueState>
  /** Last known state of lock devices, from device.event_received. */
  devices: Record<string, DeviceState>
}

/**
 * An internal note on a case. "Open cases" below means cases whose status is not resolved (handed-over cases
 * included). The reducer adds notes as follows:
 * - external.message_received: to relatesTo.caseId, else to every open case of relatesTo.reservationId,
 *   else of relatesTo.unitId, else of relatesTo.buildingId (cases whose unit is in that building);
 * - external.message_interpreted: next to the note of its message, with the summary;
 * - device.event_received: to the open cases of its reservationId, else of its unitId;
 * - job.updated: to the open cases of the job's reservationId, else of its unitId;
 * - stay.changed: to the open cases of the reservation;
 * - issue.detected: to the cases that list the issue (see case.opened issueKey).
 */
export interface CaseNote {
  at: IsoTime
  kind: 'external' | 'device' | 'job' | 'stay' | 'issue' | 'staff_return'
  /** Internal one-liner for staff views. */
  text: string
  partyName?: string
  partyRole?: PartyRole
  /** Id of the message, device, job or issue the note comes from. */
  refId?: string
}

export interface IssueState {
  issueKey: string
  kind: ProactiveIssueKind
  category: CaseCategory
  unitId?: UnitId
  buildingId?: BuildingId
  reservationIds: ReservationId[]
  priority: TicketPriority
  summary: string
  evidence: string[]
  actBy?: IsoTime
  status: 'open' | 'resolved'
  /** Cases opened for or linked to this issue (case.opened with this issueKey). */
  caseIds: CaseId[]
  detectedAt: IsoTime
  resolvedAt?: IsoTime
}

export interface DeviceState {
  deviceId: string
  lastKind: DeviceEventKind
  batteryLevel?: number
  lastEventAt: IsoTime
}
