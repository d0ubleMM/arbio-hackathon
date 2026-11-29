import type { CaseId, ContractorId, EventId, IsoTime, KnowledgeId, MediaId, MessageId, PlanId, QuestionId, RuleProposalId, TicketId, UnitId, BuildingId } from './ids'
import type { CaseCategory, KnowledgeScope, LanguageTag, Money, NormalizedBox, Scope, Team, TicketPriority, TimeWindow } from './common'
import type { AgentAction, CaseStatus, HandoverReason, QuestionKind, SignalKind } from './actions'
import type { FactProvenance, FactValue, MediaKind, MediaPurpose, MediaVerdict } from './facts'
import type { Actor, CraftsmanBrief, EventType, PlanAsk, ProactiveIssueKind } from './events'
import type { PolicyVerdict } from './policy'
import type { Address } from './reference'
import type { VerificationPurpose } from './security'
import type { CaseNote, TicketStatus } from './state'

/**
 * AUDIENCE VIEWS: the only shapes that may be sent to a client.
 *
 * - GuestCaseView: what one guest sees about their own case. No internal titles, no contractor identities,
 *   no costs, no policy reasons, no other guests, no model rationale.
 * - Staff views: everything, for the back office.
 * - ContractorJobView: what a craftsman needs for one job. No guest contact data, no money.
 */

// ---------------------------------------------------------------------------------------------------
// Guest
// ---------------------------------------------------------------------------------------------------

export interface GuestStep {
  id: string
  label: string
  /** 'changed': something about this step changed since the guest last saw it (new time, new team). */
  state: 'done' | 'current' | 'upcoming' | 'changed'
  detail?: string
  window?: TimeWindow
}

export interface GuestFinding {
  mediaId: MediaId
  /** Index into the media's findings; sent back with the guest's "Ist es das?" answer. */
  index: number
  label: string
  room?: string
  atSeconds?: number
  box?: NormalizedBox
  /** The guest's answer so far, if any. */
  confirmed?: boolean
}

export interface GuestPlanCard {
  planId: PlanId
  version: number
  status: 'awaiting_confirmation' | 'confirmed' | 'superseded'
  /** "This is what I understood." */
  understanding: string[]
  /** "This is what happens now." */
  steps: { label: string; window?: TimeWindow }[]
  /** "This is what I need from you." */
  asks: PlanAsk[]
  findings: GuestFinding[]
}

export interface GuestMessage {
  id: MessageId
  from: 'guest' | 'assistant' | 'team'
  text: string
  at: IsoTime
  mediaIds: MediaId[]
  mediaKinds?: Partial<Record<MediaId, MediaKind>>
  /** From the conversation before the system took over (shown so the guest does not have to repeat anything). */
  historical?: boolean
}

/** The one thing we are waiting for from the guest right now, if anything. */
export type GuestAsk =
  | { kind: 'answer'; factKey: string; question: string; options?: { id: string; label: string }[] }
  | { kind: 'media'; purpose: MediaPurpose; prompt: string; maxVideoSeconds: number }
  | { kind: 'live_session'; prompt: string; openPoints: string[] }
  | { kind: 'self_help_result'; stepId: string; question: string }
  | { kind: 'resolution'; question: string; checkId?: EventId }
  | { kind: 'plan'; planId: PlanId; version: number }
  | { kind: 'human_offer'; prompt: string }
  | { kind: 'compensation'; ruleId: string; amount: Money; prompt: string }
  | { kind: 'verification'; purpose: VerificationPurpose; prompt: string }

export interface GuestCaseView {
  releases?: {id:string; name:import('./security').SecretName}[]
  caseId: CaseId
  language: LanguageTag
  /** One sentence: what is happening right now. */
  headline: string
  /** Who is handling the case at this moment. */
  handledBy: 'assistant' | 'team'
  /**
   * With handledBy 'team': 'waiting' while the case is handed over but nobody has taken it yet, 'with_person'
   * once a colleague took it over. The guest is only told that a person took over in the second state.
   */
  teamState?: 'waiting' | 'with_person'
  /**
   * Who is physically on it right now, when that is not the assistant or the team: a technician on the way,
   * the cleaning team. One short line in the guest's language, never a name ("Der Techniker ist unterwegs").
   */
  onIt?: { kind: 'technician' | 'cleaning'; line: string }
  steps: GuestStep[]
  plan?: GuestPlanCard
  messages: GuestMessage[]
  pendingAsk?: GuestAsk
  /** A message the guest can send to request a fresh question about the same completed work. */
  renewWorkCheckText?: string
  safetyNote?: string
  canRequestHuman: boolean
  /** The guest web page can open WhatsApp to request a camera invitation for this case. */
  browserVideoAvailable?: true
  whatsappVideoAvailable?: true
  canStartLiveSession: boolean
  resolved: boolean
  updatedAt: IsoTime
}

export interface GuestHomeView {
  whatsappAvailable?: true
  unitLabel: string
  buildingName: string
  checkIn: IsoTime
  checkOut: IsoTime
  language: LanguageTag
  cases: GuestCaseView[]
}

// ---------------------------------------------------------------------------------------------------
// Back office
// ---------------------------------------------------------------------------------------------------

export interface QuestionCard {
  questionId: QuestionId
  kind: QuestionKind
  /** The team whose inbox shows this question. */
  team: Team
  urgency: 'now' | 'next_shift'
  text: string
  why: string
  /** A few lines of context so that nobody has to open the case. */
  context: string[]
  proposal?: { answer: string; basis: string }
  options?: string[]
  afterHoursCallOut?: true
  contactCall?: ContactCallTask
  amount?: Money
  /** The named business can be asked for a quote before staff decide. */
  canRequestQuote?: boolean
  /** The booking decision is on hold while the business replies. */
  awaitingOffer?: boolean
  /** Contractor terms verified against the attributed reply to a quote enquiry. */
  quoteOptions?: { label: string; window: TimeWindow; cost?: Money }[]
  /** Number of guests currently blocked by this question. */
  waitingGuests: number
  waitingSince: IsoTime
  caseIds: CaseId[]
  ticketId?: TicketId
  scopeHint: KnowledgeScope
  scopeLabel: string
  /** For cleanliness and damage questions: the reference picture and the guest's picture side by side. */
  media?: { referenceMediaId?: MediaId; guestMediaId?: MediaId; box?: NormalizedBox; label?: string }
}

/** A call to an operational contact on this specific ticket, separate from guest conversations. */
export interface ContactCallTask {
  kind: 'building_management' | 'on_call'
  /** Additional directions from the question, including any agreed contact time. */
  instruction?: string
  contacts: { id: string; name: string }[]
  work: string
}

export interface ContactCallReview {
  evidence: string[]
  nextStep: string
}

export interface ContactCallView {
  nativeContacts: { id: string; permission: 'required' | 'pending' | 'unconfirmed' | 'declined' | 'granted' }[]
  canListen: boolean
  call?: {
    id: string
    mode: 'whatsapp' | 'speaker'
    state: 'dialing' | 'ringing' | 'connected' | 'listening' | 'processing' | 'review' | 'missed' | 'no_audio' | 'failed' | 'cancelled' | 'accepted'
    mine: boolean
    contactId?: string
    deskConsent?: 'code' | 'unconfirmed' | 'declined'
    captions?: string[]
    segments?: number
    review?: ContactCallReview
  }
}

export interface StaffCaseRow {
  caseId: CaseId
  /** Present once this case has a resident-facing conversation, even without a ticket. */
  chat?: {
    guestName: string
    at: IsoTime
    from: StaffCaseView['messages'][number]['from']
    preview: string
    hasAttachment: boolean
  }
  unitLabel: string
  buildingName: string
  category: string | null
  status: CaseStatus
  headline: string
  handledBy: 'assistant' | 'team'
  /** Additional information available to staff about a personal takeover. */
  staffHandler?: { kind: 'self' | 'available' } | { kind: 'named'; name: string }
  signals: SignalKind[]
  openedAt: IsoTime
  waitingSince?: IsoTime
  handoverReason?: HandoverReason
  source: 'guest' | 'import' | 'proactive'
}

export interface StaffNotice {
  id: string
  kind: 'incident' | 'handover' | 'security' | 'contractor_silent' | 'knowledge_conflict' | 'long_wait' | 'proactive_issue' | 'outside_message'
  text: string
  at: IsoTime
  caseId?: CaseId
  ticketId?: TicketId
}

export interface RuleProposalCard {
  ruleProposalId: RuleProposalId
  text: string
  basedOnCount: number
  proposedAt: IsoTime
}

export interface TicketRow {
  /** Category recorded on this ticket. Older staff snapshots omit it. */
  category?: string
  attention?: { reason:'missed_update'|'timing_conflict'|'guest_concern'; rank:number; by?:IsoTime }
  sourceChannel?: 'whatsapp'
  revision?: number
  deskProgress?: 'working' | 'blocked' | 'queued'
  wifiDiagnostics?: string[]
  ticketId: TicketId
  title: string
  team: Team
  scope: Scope
  scopeLabel: string
  priority: TicketPriority
  status: TicketStatus
  /** Who has to do something next, in one line. */
  nextStep: string
  /** Open question that determines this ticket's current staff action. */
  nextQuestionId?: QuestionId
  nextCall?: { kind: ContactCallTask['kind']; contactName?: string }
  owner: 'agent' | 'contractor' | 'staff' | 'guest'
  /** Team responsible for a staff action, which may differ from the ticket's service team. */
  actionTeam?: Team
  /** Resolved links are absent from the open-case list but can still belong to a shared ticket. */
  resolvedCases?: { caseId: CaseId; unitLabel: string }[]
  contractorId?: ContractorId
  contractorName?: string
  dueBy?: IsoTime
  window?: TimeWindow
  caseIds: CaseId[]
  externalId?: string
  /** The latest change of the ticket and why, for the line "10:42 geändert: ...". */
  lastChange?: { at: IsoTime; text: string; reason?: string }
}

/** Something the system noticed before anyone reported it. */
export interface IssueRow {
  issueKey: string
  kind: ProactiveIssueKind
  category: CaseCategory
  priority: TicketPriority
  summary: string
  unitLabel?: string
  buildingName?: string
  actBy?: IsoTime
  status: 'open' | 'resolved'
  caseIds: CaseId[]
}

/** A call the back office can join from the calls page. No phone numbers, tokens or guest links. */
export interface StaffCallRow {
  caseId: CaseId
  unitLabel: string
  buildingName: string
  /** Only the display name the staff case view shows as well. */
  guestName?: string
  kind: 'whatsapp_ai' | 'whatsapp' | 'browser'
  /** waiting: the guest is on the line and nobody from the team joined yet. */
  state: 'waiting' | 'connected'
  since: IsoTime
  /** A back-office path, never a guest link. */
  joinPath: string
}

/** What the call service reports per case; the inbox route adds the labels. */
export type StaffCallSignal = Pick<StaffCallRow, 'caseId' | 'kind' | 'state' | 'since'>

export interface StaffInboxView {
  /** Calls waiting for the team or running, filled by the inbox route when calling is configured. */
  calls?: StaffCallRow[]
  questions: QuestionCard[]
  cases: StaffCaseRow[]
  tickets: TicketRow[]
  notices: StaffNotice[]
  ruleProposals: RuleProposalCard[]
  issues: IssueRow[]
  counts: { openCases: number; waitingGuests: number; openTickets: number; questionsOpen: number }
  updatedAt: IsoTime
}

export interface TimelineEntry {
  seq: number
  at: IsoTime
  type: EventType
  actor: Actor['kind']
  /** One readable line. */
  text: string
  /** Why it happened, where the event carries a reason (ticket changes, decisions, policy). */
  reason?: string
}

export interface DecisionRow {
  at: IsoTime
  chosen: AgentAction
  allowedCount: number
  confidence: number
  rationale: string
  model: string
  policy: PolicyVerdict
  executed: boolean
}

/** The conversation whose work the staff ticket panel is showing. Only staff see this reference. */
export interface CallTicketFiling {
  ref: string
  status: 'operator' | 'approved' | 'automatic' | 'filed' | 'review'
  ticketIds: string[]
  /** A completed WhatsApp handover has both speakers' consented turns available for an editable proposal. */
  draftReady?: true
}

export interface StaffCaseView {
  callTicketFiling?: CallTicketFiling
  caseId: CaseId
  unitId: UnitId
  buildingId: BuildingId
  unitLabel: string
  buildingName: string
  guestName: string
  language: LanguageTag
  status: CaseStatus
  category: string | null
  handledBy: 'assistant' | 'team'
  /** Whether this signed-in session owns the case or can take it over. */
  staffControl?: 'mine' | 'available' | 'other'
  /** This session can return the chat directly, without ending or reviewing an audio call. */
  canReturnChat?: true
  summary: string[]
  /** label: plain words for the fact (from the playbook), value already readable. */
  facts: { key: string; label?: string; value: FactValue; provenance: FactProvenance; at: IsoTime }[]
  messages: {
    id: MessageId
    from: 'guest' | 'agent' | 'staff' | 'automation'
    earlierWorkCheckFeedback?: boolean
    sentBy?: string
    historical?: boolean
    text: string
    at: IsoTime
    mediaIds: MediaId[]
  }[]
  notes: CaseNote[]
  media: { mediaId: MediaId; kind: MediaKind; capturedLive: boolean; verdict?: MediaVerdict; at: IsoTime }[]
  tickets: TicketRow[]
  questions: QuestionCard[]
  decisions: DecisionRow[]
  timeline: TimelineEntry[]
  signals: { kind: SignalKind; level: 1 | 2; at: IsoTime; evidence: string }[]
}

export interface KnowledgeRow {
  knowledgeId: KnowledgeId
  kind: 'fact' | 'precedent' | 'rule'
  key: string
  value: FactValue
  scope: KnowledgeScope
  scopeLabel: string
  at: IsoTime
  note?: string
}

// ---------------------------------------------------------------------------------------------------
// Contractor
// ---------------------------------------------------------------------------------------------------

export interface ContractorJobView {
  ticketId: TicketId
  title: string
  priority: TicketPriority
  address: Address
  unitLabel: string
  floor?: string
  brief: CraftsmanBrief
  dueBy?: IsoTime
  window?: TimeWindow
  /** Rendered job message in the building's operating language. */
  messageText: string
  quickReplies: { id: string; label: string }[]
  mediaIds: MediaId[]
}
