import type { VisitArrival } from './arrival'
import type { CrewVisitEvidence } from './crew-evidence'
import type {
  BuildingId,
  CaseId,
  ContractorId,
  DecisionId,
  EffectId,
  EventId,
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
import type { CaseCategory, KnowledgeScope, LanguageTag, ModelRef, Money, NormalizedBox, Scope, Team, TicketPriority, TimeWindow } from './common'
import type { AgentAction, HandoverReason, QuestionKind, SignalKind } from './actions'
import type { FactAssertion, FactValue, MediaFinding, MediaKind, MediaOrigin, MediaPurpose, MediaVerdict } from './facts'
import type { PolicyVerdict } from './policy'
import type { SystemActionType } from './playbook'
import type { SecretRef, VerificationPurpose } from './security'
import type { PartyRole, PlannedJob, Reservation } from './reference'
import type { VoiceEmotionResult } from './voice-emotion'

/**
 * EVENTS: the single source of truth.
 *
 * Everything that happens is appended to one global, ordered log. All state (cases, tickets, questions,
 * knowledge) is a fold over that log. Rules for every event:
 * - past tense, a fact that happened, never a wish;
 * - no phone numbers, e-mail addresses or secret values (recipients are ids, secrets are SecretRef);
 * - text written by a guest or contractor is stored as they wrote it and is treated as untrusted
 *   everywhere it is read.
 */

export type Actor =
  | { kind: 'guest'; reservationId: ReservationId }
  | {
      kind: 'agent'
      component: 'perception' | 'decision' | 'reconciler' | 'signals' | 'knowledge' | 'effects' | 'live' | 'proactive' | 'import'
    }
  | { kind: 'staff'; staffId: StaffId }
  | { kind: 'contractor'; contractorId: ContractorId }
  | { kind: 'external'; partyRole: PartyRole; partyName: string }
  | { kind: 'device'; deviceId: string }
  | { kind: 'system'; component: string }

/** How a case reached us. channel_manager: Airbnb, Booking.com and other channels; system: a proactive case. */
export type CaseChannel = 'web' | 'voice' | 'whatsapp' | 'channel_manager' | 'system'

export type AgentMessageKind = 'question' | 'instruction' | 'status' | 'holding' | 'check' | 'offer' | 'closing' | 'info' | 'safety'
export type GuestTone = 'calm' | 'frustrated' | 'distressed'
export type ContractorOutcome = 'done' | 'partial' | 'needs_part' | 'wrong_team' | 'no_access' | 'not_done'
export type LiveEndReasonCode = 'complete' | 'guest_ended' | 'cannot_see' | 'needs_human' | 'timeout' | 'error'

export interface WorkReportDetails {
  cause?: string
  /** What was done, in the craftsman's words, condensed. */
  workDone?: string
  partNeeded?: string
  followUpWindow?: TimeWindow
  otherTeam?: Team
  costEstimate?: Money
  note?: string
  /**
   * What the report reveals about the apartment (e.g. bathroom.tap.model = "Grohe Eurosmart, new cartridge").
   * Stored as knowledge with trust 'reported', so the next craftsman and the next case start with it.
   */
  learned?: { attributeKey: string; value: string }[]
  /** Pictures or narrated videos of the finished work. */
  proofMediaIds?: MediaId[]
}

/** Who a piece of knowledge comes from. */
export type KnowledgeAuthor =
  | { kind: 'staff'; staffId: StaffId }
  | { kind: 'contractor'; contractorId: ContractorId }
  | { kind: 'agent' }

export interface PlanStep {
  id: string
  /** Guest-facing, in the guest's language. */
  label: string
  kind: 'dispatch' | 'system_action' | 'follow_up' | 'compensation' | 'info'
  workRuleId?: string
  window?: TimeWindow
}

export interface PlanAsk {
  id: string
  kind: 'entry_consent' | 'presence_window' | 'choice'
  question: string
  options?: { id: string; label: string }[]
}

/**
 * Everything a craftsman needs so that nobody has to explain the problem again. Written in the building's
 * operating language. Contains no guest contact data.
 */
export interface CraftsmanBrief {
  /** What is wrong, one observation per line. */
  problem: string[]
  /** What was already tried and how it went. */
  tried: { step: string; outcome: 'worked' | 'did_not_work' | 'unclear' }[]
  /** What is installed, looked up from unit data or stored knowledge. */
  equipment: { key: string; label: string; value: string; source: 'unit_data' | 'knowledge' | 'seen_in_media' }[]
  /** Equipment keys the craftsman would need that are still unknown. */
  missingEquipment: string[]
  evidence: { mediaId: MediaId; label: string; box?: NormalizedBox; atSeconds?: number }[]
  access: { mode: 'guest_present' | 'entry_consented' | 'unknown'; window?: TimeWindow }
  likelyParts: string[]
}

export type Recipient =
  | { kind: 'guest'; reservationId: ReservationId }
  | { kind: 'contractor'; contractorId: ContractorId }
  | { kind: 'staff'; staffId?: StaffId }

/** What is to be delivered. Addresses and secret values are resolved only at the moment of delivery. */
export type OutboundContent =
  | { kind: 'text'; text: string }
  | { kind: 'job_card'; ticketId: TicketId; text: string; mediaIds: MediaId[]; quickReplies: { id: string; label: string }[] }
  | { kind: 'reminder'; ticketId: TicketId; text: string }
  | { kind: 'secret'; secret: SecretRef; template: 'access_code' | 'wifi' }

export type RuleEffect =
  | { kind: 'auto_approve_compensation'; category: string; max: Money }
  | { kind: 'auto_answer'; key: string; value: FactValue; scope: KnowledgeScope }

export interface ContractorQuote {
  enquiryEffectId: EffectId
  messageId: MessageId
  receivedAt: IsoTime
  /** Sanitized original wording the office sees when choosing a quote. */
  source: string
  options: { label: string; window: TimeWindow; cost?: Money; note?: string }[]
}

/**
 * What a back-office question is about, so that the answer can be routed without a model:
 * the decision module handles compensation and system_action, the reconciler handles contractor_cost,
 * external_contractor and no_contractor, the knowledge module handles unit_attribute.
 */
export type QuestionSubject =
  | { kind: 'unit_attribute'; attributeKey: string; unitId: UnitId }
  | { kind: 'compensation'; ruleId: string }
  | { kind: 'system_action'; ruleId: string }
  /**
   * contractorId: the contractor the question names and an approval authorizes (with the question's amount).
   * An approval never sends anyone else; if that contractor or amount no longer applies, the back office is asked
   * again. Missing on questions stored before it existed: such an approval leads to a new question.
   */
  | { kind: 'contractor_cost'; ticketId: TicketId; contractorId?: ContractorId; awaitingOffer?: boolean }
  | { kind: 'external_contractor'; ticketId: TicketId; contractorId?: ContractorId; quote?: ContractorQuote }
  | { kind: 'no_contractor'; ticketId: TicketId; contractorId?: ContractorId; window?: TimeWindow }
  | { kind: 'free' }

// ---------------------------------------------------------------------------------------------------
// Case
// ---------------------------------------------------------------------------------------------------

export interface CaseOpened {
  /** Bound at opening. Older logs are reconstructed from time-ordered reservation evidence. */
  guestId?: GuestId | null
  type: 'case.opened'
  caseId: CaseId
  reservationId: ReservationId
  unitId: UnitId
  buildingId: BuildingId
  channel: CaseChannel
  language: LanguageTag
  /** guest: a guest wrote. import: taken over from the channel manager at start. proactive: the system noticed. */
  source?: 'guest' | 'import' | 'proactive'
  /** For proactive cases: the issue the case handles. */
  issueKey?: string
}

/** Internal bounds of a call contribution on the room server's wall clock (inclusive Unix ms). */
export interface CallCaptureWindow {
  from: number
  until: number
}

export interface GuestMessageReceived {
  /** This feedback answers an earlier completion question and cannot answer another guest prompt. */
  supersededWorkCheck?: string
  captureWindow?: CallCaptureWindow
  arrivalReply?: TicketId
  /** False marks ordinary intake even if a follow-up prompt opens while the turn waits. */
  serviceReply?: import('./service-recovery').ServiceReplyContext | false
  type: 'guest.message_received'
  caseId: CaseId
  messageId: MessageId
  text: string
  via: 'chat' | 'voice' | 'video_narration' | 'plan_correction' | 'live_session'
  mediaIds: MediaId[]
  /** Local acoustic estimate. Added only by the authenticated guest's audio ingestion path. */
  voiceEmotion?: VoiceEmotionResult
  /** Set by the server after an authenticated microphone turn is decoded. */
  voiceSource?: 'call'
  /**
   * Set when the guest tapped an answer option instead of typing. The engine then asserts this fact as
   * guest_confirmed directly and does not send the text through a model.
   */
  structured?: { factKey: string; value: FactValue }
}

/** The guest answered "Ist es das?" for one finding of an analysed picture or video. */
export interface FindingConfirmed {
  type: 'finding.confirmed'
  caseId: CaseId
  mediaId: MediaId
  /** Index into the media analysis' findings. */
  index: number
  confirmed: boolean
}

export interface GuestMediaReceived {
  type: 'guest.media_received'
  caseId: CaseId
  sourceMessageId?: MessageId
  serviceReply?: import('./service-recovery').ServiceReplyContext | false
  mediaId: MediaId
  kind: MediaKind
  origin: MediaOrigin
  mime: string
  bytes: number
  sha256: string
  /** true only if the media was recorded inside our own capture UI in this session. */
  capturedLive: boolean
  durationSeconds?: number
  label?: string
}

export interface CaseClassified {
  type: 'case.classified'
  caseId: CaseId
  playbookId: string | null
  category: string | null
  confidence: number
  model: ModelRef
}

export interface FactsAsserted {
  type: 'facts.asserted'
  caseId: CaseId
  assertions: FactAssertion[]
  source:
    | 'perception'
    | 'guest_answer'
    | 'plan_confirmation'
    | 'media_analysis'
    | 'live_session'
    | 'lookup'
    | 'contractor_report'
    | 'staff_answer'
  /** The guest's situation in their own language, as short lines. Shown back to the same guest only. */
  guestSummary?: string[]
  tone?: GuestTone
  /** This turn has a verified acoustic signal. The voice reaction owns its escalation. */
  acousticTone?: true
  wantsHuman?: boolean
  model?: ModelRef
}

export interface MediaAnalyzed {
  type: 'media.analyzed'
  caseId: CaseId
  mediaId: MediaId
  purpose: MediaPurpose
  verdict: MediaVerdict
  sameRoom: boolean | null
  findings: MediaFinding[]
  comparedWith: MediaId[]
  /** What the media left unclear. Non-empty with verdict 'unclear'; input for a live session. */
  openPoints: string[]
  model: ModelRef
}

/** The audit record of every decision the agent makes, including what it was not allowed to do. */
export interface DecisionRecorded {
  type: 'decision.recorded'
  caseId: CaseId
  decisionId: DecisionId
  allowed: AgentAction[]
  chosen: AgentAction
  confidence: number
  rationale: string
  model: ModelRef
  policy: PolicyVerdict
  /** false if the policy stopped it or it was replaced by a fallback. */
  executed: boolean
  fallback?: 'model_error' | 'invalid_choice' | 'low_confidence' | 'policy'
}

export interface AgentMessageSent {
  arrivalNotice?: { ticketId: TicketId; revision: string; kind: 'plan' | 'info' | 'reply' | 'overdue' }
  serviceFollowUp?: import('./service-recovery').ServiceMessage
  makeRightAsk?: true
  type: 'agent.message_sent'
  caseId: CaseId
  messageId: MessageId
  kind: AgentMessageKind
  /** Guest-facing text in the guest's language. Never contains secrets or internal reasons. */
  text: string
  relatesTo?: { factKey?: string; stepId?: string; ticketId?: TicketId; planId?: PlanId; mediaPurpose?: MediaPurpose; compensationRuleId?:string }
}

export interface SelfHelpAttempted {
  type: 'self_help.attempted'
  caseId: CaseId
  stepId: string
  attempt: number
  via: 'chat' | 'live_session'
}

export interface SelfHelpResult {
  type: 'self_help.result'
  caseId: CaseId
  stepId: string
  /** null: could not tell. */
  worked: boolean | null
  observation?: string
  via: 'guest_report' | 'live_session'
}

export interface PlanProposed {
  type: 'plan.proposed'
  caseId: CaseId
  planId: PlanId
  version: number
  /** "This is what I understood", guest-facing lines. */
  understanding: string[]
  steps: PlanStep[]
  asks: PlanAsk[]
  /** Keys of the facts this plan rests on. Confirming the plan confirms these facts. */
  basedOnFacts: string[]
  findingMediaIds: MediaId[]
}

export interface PlanConfirmed {
  type: 'plan.confirmed'
  caseId: CaseId
  planId: PlanId
  version: number
  /** Answers to PlanAsk, by ask id. */
  answers: Record<string, string>
}

export interface PlanCorrectionRequested {
  type: 'plan.correction_requested'
  caseId: CaseId
  planId: PlanId
  version: number
  text: string
}

export interface ResolutionCheckSent {
  type: 'resolution.check_sent'
  caseId: CaseId
  ticketIds: TicketId[]
}

export interface ResolutionReported {
  type: 'resolution.reported'
  caseId: CaseId
  worked: boolean
  note?: string
}

export interface CaseResolved {
  type: 'case.resolved'
  caseId: CaseId
  confirmedBy: 'guest' | 'staff' | 'timeout'
}

export interface CaseReopened {
  /** Keep the offered customer-service callback while the repair team resumes work. */
  fromServiceFollowUp?: true
  type: 'case.reopened'
  caseId: CaseId
  reason: 'guest_reported_again' | 'staff' | 'contractor_follow_up'
}

export interface SignalRaised {
  type: 'signal.raised'
  caseId: CaseId
  signal: SignalKind
  /** 1: offer a person. 2: a person takes over without asking. */
  level: 1 | 2
  evidence: string
}

export interface HumanOffered {
  type: 'human.offered'
  caseId: CaseId
  reason: SignalKind | 'agent_choice'
}

export interface HumanOfferAnswered {
  type: 'human.offer_answered'
  caseId: CaseId
  accepted: boolean
}

/** The guest pressed "talk to a person" without being offered. */
export interface HumanRequested {
  type: 'human.requested'
  caseId: CaseId
}

export interface CaseHandedOver {
  type: 'case.handed_over'
  caseId: CaseId
  reason: HandoverReason
  /** Internal summary for the person taking over, so that they do not have to read the conversation. */
  summary: string[]
}

export interface CaseTakenOver {
  type: 'case.taken_over'
  caseId: CaseId
  staffId: StaffId
  /** A desk chat takeover does not start an audio call. */
  via?: 'chat'
}

export interface CaseReturnedToAgent {
  type: 'case.returned_to_agent'
  caseId: CaseId
  staffId: StaffId
  note?: string
}

export interface StaffMessageSent {
  captureWindow?: CallCaptureWindow
  type: 'staff.message_sent'
  caseId: CaseId
  staffId: StaffId
  messageId: MessageId
  text: string
}

// ---------------------------------------------------------------------------------------------------
// Live session
// ---------------------------------------------------------------------------------------------------

export interface LiveSessionOffered {
  type: 'live.session_offered'
  caseId: CaseId
  reason: 'media_unclear' | 'guest_requested' | 'agent_suggested'
  openPoints: string[]
}

export interface LiveSessionStarted {
  type: 'live.session_started'
  caseId: CaseId
  sessionId: string
}

export interface LiveSessionCompleted {
  /** Validated comparison with the case's own reference. Separate current evidence can survive an inconclusive comparison. */
  cleanlinessComparison?: import('./live').LiveCleanlinessComparison & {
    room?: string
  }
  type: 'live.session_completed'
  caseId: CaseId
  sessionId: string
  endReason: LiveEndReasonCode
  summary: string[]
  stillIds: MediaId[]
  clipIds: MediaId[]
  missingEvidence: string[]
}

// ---------------------------------------------------------------------------------------------------
// Tickets
// ---------------------------------------------------------------------------------------------------

export interface TicketCreated {
  type: 'ticket.created'
  ticketId: TicketId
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
  /** Stable identity of "this work for this target", used to avoid duplicates. */
  dedupeKey: string
}

export interface DeskRequest {
  id: string
  signature: string
  /** The primary approval is shared by staff sessions but belongs to exactly one case and conversation. */
  primaryCall?: {caseId: CaseId; ref: string}
}

export interface TicketUpdated {
  deskRequest?: DeskRequest
  type: 'ticket.updated'
  ticketId: TicketId
  changes: {
    arrival?: VisitArrival
    team?: Team
    deskProgress?: 'working' | 'blocked' | 'queued'
    priority?: TicketPriority
    dueBy?: IsoTime | null
    title?: string
    guestLabel?: string
    scope?: Scope
    brief?: CraftsmanBrief
    window?: TimeWindow | null
  }
  /** Why the ticket changed, for the timeline. Internal. */
  reason: string
}

export interface TicketCaseLinked {
  type: 'ticket.case_linked'
  ticketId: TicketId
  caseId: CaseId
}

export interface TicketDispatchRequested {
  type: 'ticket.dispatch_requested'
  ticketId: TicketId
  contractorId: ContractorId
  effectId: EffectId
}

export interface TicketDispatched {
  type: 'ticket.dispatched'
  ticketId: TicketId
  contractorId: ContractorId
  /** Provider id of the job message, used to map replies to this ticket. */
  channelMessageId: string
}

export interface TicketDispatchFailed {
  type: 'ticket.dispatch_failed'
  ticketId: TicketId
  contractorId: ContractorId
  reason: string
}

export interface TicketAccepted {
  includesArrival?: boolean
  type: 'ticket.accepted'
  ticketId: TicketId
  contractorId: ContractorId
}

export interface TicketDeclined {
  type: 'ticket.declined'
  ticketId: TicketId
  contractorId: ContractorId
  reason?: string
}

export interface TicketScheduled {
  type: 'ticket.scheduled'
  ticketId: TicketId
  window: TimeWindow
  source: 'contractor' | 'agent' | 'staff'
}

export interface ContractorMessageReceived {
  /** Optional on older receipts and ordinary contractor chat messages. */
  visitEvidence?: CrewVisitEvidence
  type: 'contractor.message_received'
  contractorId: ContractorId
  messageId: MessageId
  /** Set if the message could be mapped to a ticket (reply context, single open job, or address match). */
  ticketId?: TicketId
  /** Text as written, or the transcript of a voice note. Untrusted. */
  text: string
  wasVoice: boolean
  mediaIds: MediaId[]
  channelMessageId: string
  replyToChannelMessageId?: string
  quickReplyId?: string
}

export interface TicketWorkReported {
  type: 'ticket.work_reported'
  ticketId: TicketId
  contractorId: ContractorId
  outcome: ContractorOutcome
  details: WorkReportDetails
  sourceMessageId: MessageId
  confidence: number
  model?: ModelRef
}

export interface TicketMerged {
  type: 'ticket.merged'
  survivorTicketId: TicketId
  mergedTicketIds: TicketId[]
  scope: Scope
  reason: string
}

export interface TicketClosed {
  handledContacts?: { caseId: CaseId; count: number }[]
  type: 'ticket.closed'
  ticketId: TicketId
  reason: 'guest_confirmed' | 'merged' | 'superseded' | 'cancelled' | 'staff_closed' | 'no_longer_needed'
}

export interface TicketReopened {
  type: 'ticket.reopened'
  ticketId: TicketId
  reason: string
}

export interface TicketReminderSent {
  type: 'ticket.reminder_sent'
  ticketId: TicketId
  contractorId: ContractorId
  attempt: number
  effectId: EffectId
}

/** The ticket was mirrored into the company's existing ticket system. */
export interface TicketExternalSynced {
  type: 'ticket.external_synced'
  ticketId: TicketId
  system: string
  externalId: string
  operation: 'create' | 'update' | 'comment' | 'close'
}

// ---------------------------------------------------------------------------------------------------
// Back-office questions, knowledge, rules
// ---------------------------------------------------------------------------------------------------

export interface QuestionAsked {
  type: 'question.asked'
  questionId: QuestionId
  caseIds: CaseId[]
  ticketId?: TicketId
  kind: QuestionKind
  subject: QuestionSubject
  /**
   * The team that answers. Defaults: knowledge and free questions guest_comms; compensation approvals the
   * policy verdict's approverTeam (guest_experience, finance for very large amounts); contractor costs,
   * external firms, owner matters and no available contractor local_ops; relocations central_ops.
   */
  team: Team
  /** now: a guest is blocked or something is unsafe. next_shift: can wait for the back office's next shift. */
  urgency: 'now' | 'next_shift'
  /** The question, one sentence, in the back-office language. */
  text: string
  /** Why the agent cannot go on without the answer. */
  why: string
  /** The agent's own suggestion and what it is based on, if it has one. */
  proposal?: { answer: string; basis: string }
  options?: string[]
  /** Similar questions share a bundle key and are answered once. */
  bundleKey: string
  /** For kind 'knowledge': the attribute or knowledge key the answer fills. */
  knowledgeKey?: string
  /** For kind 'approval': the amount in question. */
  amount?: Money
  scopeHint: KnowledgeScope
}

export interface QuestionCaseAdded {
  type: 'question.case_added'
  questionId: QuestionId
  caseId: CaseId
}

export interface QuestionQuoteRequested {
  type: 'question.quote_requested'
  questionId: QuestionId
  staffId: StaffId
}

export interface QuestionAnswered {
  type: 'question.answered'
  questionId: QuestionId
  staffId: StaffId
  via: 'tap' | 'voice' | 'text'
  /** What the staff member said or typed. */
  answerText: string
  /** The agent's restatement that the staff member confirmed. */
  understoodAs: string
  /** For knowledge questions: the value to store. */
  value?: FactValue
  /** For approval questions. */
  decision?: 'approve' | 'reject'
  amount?: Money
  /** Where the answer is to be remembered. 'case' means it applies to this case only and is not stored. */
  store: { as: 'fact' | 'precedent' | 'none'; scope: KnowledgeScope | { level: 'case' } }
}

export interface QuestionWithdrawn {
  type: 'question.withdrawn'
  questionId: QuestionId
  reason: 'case_resolved' | 'answered_elsewhere' | 'no_longer_needed'
}

export interface KnowledgeStored {
  type: 'knowledge.stored'
  knowledgeId: KnowledgeId
  kind: 'fact' | 'precedent' | 'rule'
  key: string
  value: FactValue
  scope: KnowledgeScope
  author: KnowledgeAuthor
  /**
   * 'confirmed': stated or confirmed by the back office. 'reported': taken from a craftsman's report;
   * usable for briefing, shown to the back office for review, never a basis for money decisions.
   */
  trust: 'confirmed' | 'reported'
  sourceQuestionId?: QuestionId
  sourceTicketId?: TicketId
  supersedes?: KnowledgeId
  note?: string
}

export interface KnowledgeRetired {
  type: 'knowledge.retired'
  knowledgeId: KnowledgeId
  staffId: StaffId
  reason: string
}

/** A new answer contradicts stored knowledge. A person decides; nothing is overwritten silently. */
export interface KnowledgeConflictDetected {
  type: 'knowledge.conflict_detected'
  key: string
  scope: KnowledgeScope
  existingId: KnowledgeId
  incomingValue: FactValue
  questionId?: QuestionId
}

export interface RuleProposed {
  type: 'rule.proposed'
  ruleProposalId: RuleProposalId
  basedOn: KnowledgeId[]
  /** "Shall I decide this myself from now on?", in the back-office language. */
  text: string
  effect: RuleEffect
}

export interface RuleDecided {
  type: 'rule.decided'
  ruleProposalId: RuleProposalId
  staffId: StaffId
  approved: boolean
}

// ---------------------------------------------------------------------------------------------------
// The world around the case: history, outside parties, devices, bookings, the job plan, proactive issues
// ---------------------------------------------------------------------------------------------------

/** The conversation as it happened before the system took the case over (from the channel manager). */
export interface CaseHistoryImported {
  type: 'case.history_imported'
  caseId: CaseId
  messages: { at: IsoTime; from: 'guest' | 'automation' | 'staff'; sentBy?: string; text: string; attachments: string[] }[]
  source: 'channel_manager'
}

export type ProactiveIssueKind =
  | 'double_booking'
  | 'lock_battery_low'
  | 'device_offline'
  | 'equipment_out_of_order'
  | 'cleaning_conflict'
  | 'arrival_into_open_problem'
  | 'promise_unkept'
  | 'stale_knowledge'
  | 'access_code_change'
  | 'no_backup_access'
  | 'other'

/**
 * Something the system noticed that nobody reported yet: two paid bookings in one flat, a lock battery that will
 * not last until a late arrival, a washing machine marked out of order in a flat whose next guests were told
 * there is one, a departure cleaning planned while a late check-out was granted, a promise in an old
 * conversation that nobody kept. issueKey is stable, so the same issue is detected once.
 */
export interface IssueDetected {
  type: 'issue.detected'
  issueKey: string
  kind: ProactiveIssueKind
  category: CaseCategory
  unitId?: UnitId
  buildingId?: BuildingId
  reservationIds: ReservationId[]
  priority: TicketPriority
  /** Internal, English, one or two sentences. */
  summary: string
  /** Closed references to what shows it, e.g. "reservation:rsv-..", "lock:sml-..", "job:31917320", "knowledge:kne-..". */
  evidence: string[]
  /** By when someone must have acted, e.g. the next arrival. */
  actBy?: IsoTime
}

export interface IssueResolved {
  type: 'issue.resolved'
  issueKey: string
  reason: 'handled' | 'no_longer_true' | 'staff_dismissed'
}

/** A message from an outside party: an owner, the building management, a technician by phone, a status page. */
export interface AvailabilityEnquiry {
  ticketId: TicketId
  contractorId: ContractorId
  effectId: EffectId
}

export interface ExternalMessageReceived {
  type: 'external.message_received'
  availabilityEnquiry?: AvailabilityEnquiry
  messageId: MessageId
  party: { name: string; role: PartyRole; partyId?: string }
  channel: 'email' | 'phone' | 'web' | 'review' | 'other'
  subject?: string
  /** As written, or as noted down from a call. Untrusted. */
  text: string
  relatesTo: { caseId?: CaseId; ticketId?: TicketId; reservationId?: ReservationId; unitId?: UnitId; buildingId?: BuildingId }
  mediaIds: MediaId[]
}

export type ExternalIntent =
  | 'information'
  | 'availability_offer'
  | 'refusal'
  | 'complaint'
  | 'request'
  | 'out_of_office'
  | 'status_update'
  | 'other'

/** What the system read out of an outside message. */
export interface ExternalMessageInterpreted {
  type: 'external.message_interpreted'
  availabilityEnquiry?: AvailabilityEnquiry
  messageId: MessageId
  intent: ExternalIntent
  category?: CaseCategory
  /** Internal, English. */
  summary: string
  /** Offers such as "today 16:00 with surcharge, or Monday 08:00 at the normal rate". */
  options: { window?: TimeWindow; cost?: Money; note?: string }[]
  requiresDecision: boolean
  confidence: number
  model?: ModelRef
}

export type DeviceEventKind = 'battery_low' | 'battery_critical' | 'offline' | 'online' | 'unlocked' | 'code_rejected' | 'unreachable' | 'other'

export interface DeviceEventReceived {
  type: 'device.event_received'
  deviceId: string
  kind: DeviceEventKind
  batteryLevel?: number
  unitId?: UnitId
  buildingId?: BuildingId
  /** The reservation whose personal code was used, where the event says so. */
  reservationId?: ReservationId
  text: string
}

/** A booking arrived or changed in the channel manager. Contact data stays in the directory, not here. */
export interface ReservationUpserted {
  type: 'reservation.upserted'
  reservation: Reservation
  guest?: { id: GuestId; displayName: string; language: LanguageTag }
  source: 'channel_manager' | 'sim' | 'agent'
}

export interface StayChanged {
  type: 'stay.changed'
  reservationId: ReservationId
  change: 'arrived' | 'departed' | 'no_show' | 'extended' | 'shortened' | 'check_out_moved' | 'check_in_moved'
  checkIn?: IsoTime
  checkOut?: IsoTime
}

/** A job in the company's cleaning and repair plan changed (by a cleaner, a technician or the system). */
export interface JobUpdated {
  type: 'job.updated'
  job: PlannedJob
  change: 'created' | 'started' | 'finished' | 'rescheduled' | 'cancelled' | 'note_added'
  by: string
  reason?: string
}

// ---------------------------------------------------------------------------------------------------
// Verification, money, system actions
// ---------------------------------------------------------------------------------------------------

export interface VerificationRequested {
  type: 'verification.requested'
  caseId: CaseId
  purpose: VerificationPurpose
  channel: 'sms' | 'whatsapp' | 'voice' | 'email'
  effectId: EffectId
}

export interface VerificationCompleted {
  type: 'verification.completed'
  caseId: CaseId
  purpose: VerificationPurpose
  ok: boolean
  attempts: number
}

export interface CompensationProposed {
  type: 'compensation.proposed'
  caseId: CaseId
  ruleId: string
  kind: 'refund' | 'discount' | 'voucher'
  /** The amount the playbook rule yields, before policy limits. */
  requested: Money
  policy: PolicyVerdict
}

export interface CompensationDecided {
  type: 'compensation.decided'
  caseId: CaseId
  ruleId: string
  approved: boolean
  amount: Money
  by: 'policy' | StaffId
}

export interface CompensationOffered {
  type: 'compensation.offered'
  caseId: CaseId
  ruleId: string
  amount: Money
}

export interface CompensationAnswered {
  type: 'compensation.answered'
  caseId: CaseId
  ruleId: string
  accepted: boolean
}

export interface SystemActionRequested {
  type: 'system_action.requested'
  caseId: CaseId
  action: SystemActionType
  ruleId: string
  effectId: EffectId
  policy: PolicyVerdict
}

export interface SystemActionCompleted {
  type: 'system_action.completed'
  caseId: CaseId
  action: SystemActionType
  ruleId: string
  ok: boolean
  /** Closed vocabulary, e.g. 'precondition_failed', 'delivered', 'no_secret'. */
  detail?: string
}

// ---------------------------------------------------------------------------------------------------
// Side effects (outbox) and security
// ---------------------------------------------------------------------------------------------------

export interface OutboundRequested {
  type: 'outbound.requested'
  /** A request for a quote grants no assignment or permission to enter. */
  purpose?: 'availability_enquiry'
  effectId: EffectId
  to: Recipient
  channel: 'web' | 'whatsapp' | 'sms'
  content: OutboundContent
  relatesTo: { caseId?: CaseId; ticketId?: TicketId; questionId?: QuestionId }
}

export interface OutboundDelivered {
  type: 'outbound.delivered'
  effectId: EffectId
  providerMessageId?: string
}

export interface OutboundFailed {
  type: 'outbound.failed'
  effectId: EffectId
  reason: string
  retryable: boolean
}

export interface SecurityFlagged {
  type: 'security.flagged'
  caseId?: CaseId
  kind:
    | 'injection_suspected'
    | 'media_suspicious'
    | 'token_misuse'
    | 'rate_limited'
    | 'webhook_signature_invalid'
    | 'unknown_sender'
    | 'model_output_rejected'
  /** Closed-vocabulary detail, never the offending content itself. */
  detail: string
}

// ---------------------------------------------------------------------------------------------------

export type EventPayload =
  | CaseOpened
  | GuestMessageReceived
  | GuestMediaReceived
  | CaseClassified
  | FactsAsserted
  | MediaAnalyzed
  | DecisionRecorded
  | AgentMessageSent
  | SelfHelpAttempted
  | SelfHelpResult
  | PlanProposed
  | PlanConfirmed
  | PlanCorrectionRequested
  | ResolutionCheckSent
  | ResolutionReported
  | CaseResolved
  | CaseReopened
  | SignalRaised
  | HumanOffered
  | HumanOfferAnswered
  | HumanRequested
  | CaseHandedOver
  | CaseTakenOver
  | CaseReturnedToAgent
  | StaffMessageSent
  | LiveSessionOffered
  | LiveSessionStarted
  | LiveSessionCompleted
  | TicketCreated
  | TicketUpdated
  | TicketCaseLinked
  | TicketDispatchRequested
  | TicketDispatched
  | TicketDispatchFailed
  | TicketAccepted
  | TicketDeclined
  | TicketScheduled
  | ContractorMessageReceived
  | TicketWorkReported
  | TicketMerged
  | TicketClosed
  | TicketReopened
  | TicketReminderSent
  | TicketExternalSynced
  | QuestionAsked
  | QuestionCaseAdded
  | QuestionQuoteRequested
  | QuestionAnswered
  | QuestionWithdrawn
  | KnowledgeStored
  | KnowledgeRetired
  | KnowledgeConflictDetected
  | RuleProposed
  | RuleDecided
  | VerificationRequested
  | VerificationCompleted
  | CompensationProposed
  | CompensationDecided
  | CompensationOffered
  | CompensationAnswered
  | SystemActionRequested
  | SystemActionCompleted
  | OutboundRequested
  | OutboundDelivered
  | OutboundFailed
  | SecurityFlagged
  | CaseHistoryImported
  | IssueDetected
  | IssueResolved
  | ExternalMessageReceived
  | ExternalMessageInterpreted
  | DeviceEventReceived
  | ReservationUpserted
  | StayChanged
  | JobUpdated
  | FindingConfirmed

export type EventType = EventPayload['type']
export type PayloadOf<T extends EventType> = Extract<EventPayload, { type: T }>

/** A stored event. id, seq and at are assigned by the EventStore. */
export interface EventEnvelope<P extends EventPayload = EventPayload> {
  id: EventId
  /** Global, strictly increasing by one. */
  seq: number
  at: IsoTime
  actor: Actor
  /** The event that led to this one. */
  causedBy?: EventId
  payload: P
}

/** What core functions return: an event that has not been stored yet. */
export interface NewEvent<P extends EventPayload = EventPayload> {
  actor: Actor
  causedBy?: EventId
  payload: P
}

export interface EventRefs {
  caseIds: CaseId[]
  ticketIds: TicketId[]
  questionIds: QuestionId[]
}
