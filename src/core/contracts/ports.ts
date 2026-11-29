import type { CaseId, ContractorId, EffectId, EventId, GuestId, IsoTime, MediaId, TicketId, UnitId } from './ids'
import type { CaseCategory, LanguageTag, ModelRef, Money, Team, TicketPriority, TimeWindow } from './common'
import type { DecisionContext, ModelDecision, QuestionKind } from './actions'
import type { FactValue, MediaFinding, MediaKind, MediaOrigin, MediaPurpose, MediaVerdict } from './facts'
import type { ContractorOutcome, EventEnvelope, ExternalIntent, NewEvent, WorkReportDetails } from './events'
import type { FactSpec } from './playbook'
import type { AnalyticsEvent, RedactedText, VerificationPurpose } from './security'
import type { TicketStatus } from './state'
import type { PartyRole } from './reference'

/**
 * PORTS: every outside system sits behind one of these interfaces. Core code depends on ports only.
 * Each port has a real adapter (src/adapters/<partner>) and a deterministic mock (src/adapters/mock), so
 * the whole system runs and is testable without any API key.
 *
 * Text that crosses a port towards a model provider is RedactedText (see security.ts).
 */

// ---------------------------------------------------------------------------------------------------
// Models: seeing and understanding (Gemini), deciding (rules / Gemini / local model)
// ---------------------------------------------------------------------------------------------------

export interface MediaInput {
  mediaId: MediaId
  mime: string
  bytes: Uint8Array
  room?: string
  label?: string
}

export interface ClassifierCandidate {
  id: string
  title: string
  description: string
  examples: string[]
}

export interface ClassificationResult {
  /** One of the candidate ids, or null if none fits. */
  playbookId: string | null
  confidence: number
  /** The text tries to instruct the system instead of describing a situation. */
  suspectedInjection: boolean
}

export interface FactExtraction {
  /** Only keys from the given specs; enum values only from the spec's options. */
  facts: { key: string; value: FactValue; confidence: number }[]
  /** The guest's situation in the guest's language, as short lines. */
  guestSummary: string[]
  wantsHuman: boolean
  tone: 'calm' | 'frustrated' | 'distressed'
  suspectedInjection: boolean
}

export interface MediaAnalysis {
  verdict: MediaVerdict
  /** Whether the submitted media shows the same room(s) as the reference. null without reference. */
  sameRoom: boolean | null
  findings: MediaFinding[]
  /** What could not be determined from the media. */
  openPoints: string[]
  facts: { key: string; value: FactValue; confidence: number }[]
  /** The media does not look like a fresh recording of a real room (screen recording, generated, edited). */
  suspectedManipulation: boolean
}

export interface ContractorInterpretation {
  intent: 'accept' | 'decline' | 'schedule' | 'report' | 'question' | 'other'
  outcome?: ContractorOutcome
  details: WorkReportDetails
  /** For intent 'schedule': when the contractor will come. */
  window?: TimeWindow
  confidence: number
  suspectedInjection: boolean
}

export interface StaffAnswerDraft {
  answerText: string
  /** One sentence the staff member confirms: "Understood: ...". */
  understoodAs: string
  value?: FactValue
  decision?: 'approve' | 'reject'
  amount?: Money
  suggestedStore: { as: 'fact' | 'precedent' | 'none'; scopeLevel: 'case' | 'unit' | 'building' | 'global' }
}

/** What a message from an outside party (owner, building management, partner, status page) means for open work. */
export interface ExternalInterpretation {
  intent: ExternalIntent
  category?: CaseCategory
  /** Internal, English, one or two sentences. */
  summary: string
  /** Offers with times and costs, e.g. "today 16:00 with 180 EUR call-out, or Monday 08:00 at the normal rate". */
  options: { window?: TimeWindow; cost?: Money; note?: string }[]
  /** A person has to decide something because of this message. */
  requiresDecision: boolean
  confidence: number
  suspectedInjection: boolean
}

export interface PerceptionModel {
  readonly ref: ModelRef
  classify(input: { text: RedactedText; language?: LanguageTag; candidates: ClassifierCandidate[] }): Promise<ClassificationResult>
  extractFacts(input: {
    text: RedactedText
    language?: LanguageTag
    specs: FactSpec[]
    known: { key: string; value: FactValue }[]
  }): Promise<FactExtraction>
  /** Local and remote callers first bind this pair to the same authorized case or job. */
  compareCleaningPair?(input: {
    reference?: MediaInput
    targetArea?: 'kitchen' | 'bathroom' | 'bedding'
    current: MediaInput
    referencePurpose: 'clean_reference' | 'before_work'
    language: LanguageTag
    active?: () => boolean
  }): Promise<Pick<import('./live').LiveCleanlinessComparison, 'verdict' | 'sameArea' | 'observation' | 'nextView' | 'currentDirt'>>
  /** Photos or one short video, compared with reference pictures of the same apartment where available. */
  analyzeMedia(input: {
    purpose: MediaPurpose
    workPhase?: import('./crew-evidence').CrewEvidencePhase
    submitted: MediaInput[]
    reference: MediaInput[]
    narration?: RedactedText
    specs: FactSpec[]
    language: LanguageTag
  }): Promise<MediaAnalysis>
  /**
   * Reads a craftsman's free-text or transcribed reply (also the narration of a video of the finished
   * work). nowLocal and timezone resolve "Thursday morning". attributeKeys is the vocabulary of unit
   * attributes; details.learned may only use these keys.
   */
  interpretContractorMessage(input: {
    text: RedactedText
    ticket: { title: string; team: Team; status: TicketStatus }
    nowLocal: string
    timezone: string
    attributeKeys: string[]
    language?: LanguageTag
  }): Promise<ContractorInterpretation>
  restateStaffAnswer(input: {
    question: RedactedText
    answer: RedactedText
    kind: QuestionKind
    options?: string[]
    language: LanguageTag
  }): Promise<StaffAnswerDraft>
  /** Reads an e-mail, a noted phone call or a status message from someone other than a guest or contractor. */
  interpretExternalMessage(input: {
    text: RedactedText
    partyRole: PartyRole
    nowLocal: string
    timezone: string
    /** Categories of the open cases this message may concern. */
    openCategories: CaseCategory[]
  }): Promise<ExternalInterpretation>
}

/** Chooses one entry from a menu. Implementations: rule baseline, Gemini, a local model. */
export interface DecisionModel {
  readonly ref: ModelRef
  decide(context: DecisionContext): Promise<ModelDecision>
}

// ---------------------------------------------------------------------------------------------------
// Voice: hearing and speaking (Gradium)
// ---------------------------------------------------------------------------------------------------

export interface Transcript {
  text: string
  language?: LanguageTag
  durationSeconds?: number
  /** Actual language estimate from a local recognizer operating in language-detection mode. */
  detectedLanguage?: { language: LanguageTag; confidence: number }
  /** Timed segments where the provider returns them (corrected for the provider's delay). */
  segments?: { text: string; startSeconds?: number; stopSeconds?: number }[]
}

export interface SttStream {
  /** 16-bit little-endian PCM, mono, at the sample rate given when the stream was opened. */
  write(pcm16: Uint8Array): void
  end(): Promise<void>
  close(): void
}

export interface SpeechToText {
  readonly ref: ModelRef
  /** Transcribes a finished recording (voice note, narration of a video, dictated answer). */
  transcribe(input: { audio: Uint8Array; mime: string; languageHint?: LanguageTag; detectLanguage?: boolean }): Promise<Transcript>
  /** Extension: real-time transcription. Absent if the adapter does not support it. */
  openStream?(options: {
    sampleRate: number
    languageHint?: LanguageTag
    onPartial(text: string): void
    onFinal(text: string): void
    onTurnEnd?(): void
    onError(error: Error): void
  }): SttStream
}

export interface TextToSpeech {
  readonly ref: ModelRef
  synthesize(input: { text: string; language: LanguageTag; voiceId?: string }): Promise<{ audio: Uint8Array; mime: string }>
  /** Extension: streamed synthesis for low latency. */
  stream?(input: { text: string; language: LanguageTag; voiceId?: string }, onChunk: (pcm16: Uint8Array, sampleRate: number) => void): Promise<void>
}

// ---------------------------------------------------------------------------------------------------
// Messaging and verification: reaching and verifying people (Vonage)
// ---------------------------------------------------------------------------------------------------

export interface WebhookRequest {
  method: string
  url: string
  headers: Record<string, string | undefined>
  rawBody: Uint8Array
}

export interface ChannelMediaRef {
  kind: 'image' | 'audio' | 'video' | 'file'
  url: string
  mime?: string
}

export type CrewAction =
  | { kind: 'accept' | 'decline' }
  | { kind: 'schedule'; window: TimeWindow }
  | { kind: 'report'; outcome: ContractorOutcome; note: string }

export interface InboundChannelMessage {
  /** Set by the authenticated crew page, never taken from a submitted identity. */
  contractorId?: ContractorId
  ticketId?: TicketId
  /** Delivered availability enquiry addressed to the authenticated contractor. */
  availabilityReplyTo?: EffectId
  crewAction?: CrewAction
  /** Only the authenticated report handler can supply a freshly stored video. */
  crewVideoId?: MediaId
  providerMessageId: string
  fromE164: string
  at: IsoTime
  text?: string
  media?: ChannelMediaRef
  quickReplyId?: string
  replyToProviderMessageId?: string
}

export interface ChannelStatus {
  providerMessageId: string
  status: 'submitted' | 'delivered' | 'read' | 'rejected' | 'undeliverable'
  at: IsoTime
  /** The clientRef given at send time. */
  clientRef?: string
  /** Closed provider code for rejections, e.g. '1340'. */
  errorCode?: string
}

/** Content with addresses and secrets already resolved, ready for the provider. Never stored. */
export type ResolvedOutbound =
  | { kind: 'text'; text: string }
  | { kind: 'image'; imageUrl: string; caption?: string }
  | { kind: 'interactive'; text: string; imageUrl?: string; quickReplies: { id: string; label: string }[] }

export interface MessagingChannel {
  readonly channel: 'web' | 'whatsapp' | 'sms'
  /** clientRef: up to 100 characters of [A-Za-z0-9_.:-], never personal data; echoed in status callbacks. */
  send(input: { toE164: string; content: ResolvedOutbound; clientRef?: string }): Promise<{ providerMessageId: string; acceptedMessages?: number }>
  /** Authenticity check of an incoming webhook. A request that fails is dropped and flagged. */
  verifyWebhook(request: WebhookRequest): boolean
  parseInbound(body: unknown): InboundChannelMessage[]
  parseStatus(body: unknown): ChannelStatus[]
  downloadMedia(ref: ChannelMediaRef): Promise<{ bytes: Uint8Array; mime: string }>
}

export interface VerificationService {
  start(input: { toE164: string; channel: 'sms' | 'whatsapp' | 'voice' | 'email'; locale: LanguageTag; brand: string }): Promise<{ requestId: string }>
  check(input: { requestId: string; code: string }): Promise<{ ok: boolean; reason?: 'wrong_code' | 'expired' | 'too_many_attempts' | 'not_found' }>
  cancel(requestId: string): Promise<void>
}

/** Keeps provider request ids out of the event log. */
export interface VerificationRequestStore {
  /** Refuses a provider handle already bound to a different challenge. */
  save(input: { caseId: CaseId; purpose: VerificationPurpose; requestId: string; createdAt: IsoTime; recipient?: string; requestEventId?: EventId; entryConfirmationId?: EventId }): boolean
  find(caseId: CaseId, purpose: VerificationPurpose, recipient?: string): { requestId: string; attempts: number; createdAt: IsoTime; requestEventId?: EventId; entryConfirmationId?: EventId } | undefined
  bumpAttempts(caseId: CaseId, purpose: VerificationPurpose): number
  clear(caseId: CaseId, purpose: VerificationPurpose): void
  /** Forgets all pending requests (demo reset). */
  clearAll(): void
}

// ---------------------------------------------------------------------------------------------------
// Analytics: remembering and evaluating (ClickHouse)
// ---------------------------------------------------------------------------------------------------

export interface EventSink {
  /** Buffers and writes rows. Must never throw into the caller; failures are logged and retried. */
  write(events: AnalyticsEvent[]): Promise<void>
  flush(): Promise<void>
  close(): Promise<void>
}

export interface ContractorPunctualityRow {
  contractorKey: string
  /** Optional display name resolved for authenticated staff views; omitted in analytics storage. */
  contractorName?: string
  jobs: number
  medianMinutesToAccept: number
  /** Share of jobs where work was reported inside the agreed window, 0..1. */
  onTimeShare: number
  /** Share of jobs reopened after "done", 0..1. */
  reopenedShare: number
}

export interface CoverageGapRow {
  team: Team
  /** 0 = Sunday */
  weekday: number
  hour: number
  jobs: number
  medianMinutesToAccept: number
  /** Share of jobs nobody accepted before escalation, 0..1. */
  unacceptedShare: number
}

export interface RepeatReportRow {
  buildingId: string
  unitId: string
  /** Optional display labels resolved for authenticated staff views; omitted in analytics storage. */
  buildingName?: string
  unitLabel?: string
  category: string
  cases: number
  reopened: number
}

export interface QuestionRateRow {
  weekStart: string
  cases: number
  questions: number
  questionsPer100Cases: number
}

export interface ResolutionTimeRow {
  category: string
  cases: number
  medianMinutesToResolve: number
  /** Share of cases resolved without any person in the back office, 0..1. */
  autonomousShare: number
}

export interface Analytics {
  contractorPunctuality(range: TimeWindow): Promise<ContractorPunctualityRow[]>
  coverageGaps(range: TimeWindow): Promise<CoverageGapRow[]>
  repeatReports(range: TimeWindow): Promise<RepeatReportRow[]>
  questionRate(range: TimeWindow): Promise<QuestionRateRow[]>
  resolutionTimes(range: TimeWindow): Promise<ResolutionTimeRow[]>
}

// ---------------------------------------------------------------------------------------------------
// The company's existing ticket system (simulated here)
// ---------------------------------------------------------------------------------------------------

export interface ExternalTicket {
  title: string
  description: string
  team: Team
  priority: TicketPriority
  status: TicketStatus
  scopeLabel: string
  buildingId: string
  unitId?: string
  dueBy?: IsoTime
}

/** The agent is a new colleague inside the existing ticket system, not a replacement for it. */
export interface TicketSystem {
  readonly name: string
  create(ticket: ExternalTicket): Promise<{ externalId: string }>
  update(externalId: string, patch: Partial<ExternalTicket>): Promise<void>
  comment(externalId: string, text: string): Promise<void>
  close(externalId: string, reason: string): Promise<void>
}

// ---------------------------------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------------------------------

/** A storage failure that requires replay before more events can be written. */
export class EventStoreRecoveryError extends Error {}

/**
 * Append-only, totally ordered log: the system of record. There is exactly one writer (the engine), so the
 * store assigns seq as lastSeq + 1 without gaps. Implementations: SQLite (default, zero set-up), memory
 * (tests) and ClickHouse (payload encrypted before it leaves the server).
 */
export interface EventStore {
  /** Pins an older case's first known owner, or its lack of evidence, across later changes to the reference snapshot. */
  legacyCaseGuest?(openEvent: EventId, evidence?: GuestId): GuestId | undefined
  /** Atomically appends the batch and assigns id and seq. */
  append(events: NewEvent[], at: IsoTime): Promise<EventEnvelope[]>
  /** Events with seq greater than afterSeq, in order. */
  readFrom(afterSeq: number, limit?: number): Promise<EventEnvelope[]>
  lastSeq(): Promise<number>
  /** Removes everything. Only used by the demo reset. */
  clear(): Promise<void>
  /** Releases handles (database file, network client). */
  close?(): Promise<void>
}

export interface StoredMedia {
  id: MediaId
  kind: MediaKind
  origin: MediaOrigin
  mime: string
  bytes: number
  sha256: string
  capturedLive: boolean
  caseId?: CaseId
  createdAt: IsoTime
  durationSeconds?: number
  label?: string
}

/** Media is stored outside any web root under random names and served only through signed access. */
export interface MediaStore {
  put(input: {
    /** Only for origin 'reference': store under this predetermined id. Refused for every other origin. */
    id?: MediaId
    bytes: Uint8Array
    mime: string
    kind: MediaKind
    origin: MediaOrigin
    capturedLive: boolean
    caseId?: CaseId
    durationSeconds?: number
    label?: string
  }): Promise<StoredMedia>
  getMeta(id: MediaId): Promise<StoredMedia | undefined>
  read(id: MediaId): Promise<Uint8Array | undefined>
  /** Read [start,end) without loading the full object. An optional expected SHA-256 authenticates the entire object. */
  readRange?(id: MediaId, start: number, end: number, expectedDigest?: string): Promise<Uint8Array | undefined>
  delete(id: MediaId): Promise<void>
  /** Removes everything. Only used by the demo reset. */
  clear(): Promise<void>
}

// ---------------------------------------------------------------------------------------------------
// Extensions (prepared, switched on by feature flags)
// ---------------------------------------------------------------------------------------------------

export interface ExternalProvider {
  name: string
  url: string
  phone?: string
  summary: string
  source: string
}

export interface ApplianceHelp {
  title: string
  url: string
  /** Short extract relevant to the symptom. Untrusted web content: shown to staff, never executed or obeyed. */
  extract: string
}

export type WifiMeasurement = 'online' | 'dns_failed' | 'https_failed' | 'both_failed' | 'unreachable' | 'unconfigured'
export type WifiProbe = (unitId: UnitId) => Promise<WifiMeasurement>

export interface OutageHint {
  title: string
  url: string
  extract: string
  publishedAt?: string
}

/** Web lookups (Tavily). Queries contain trade, appliance model and city only, never a person or an address. */
export interface ExternalLookup {
  findTradespeople(input: { trade: string; city: string; postalCode?: string; urgent: boolean }): Promise<ExternalProvider[]>
  findApplianceHelp(input: { brand: string; model: string; symptom: string; language: LanguageTag }): Promise<ApplianceHelp[]>
  checkAreaOutage(input: { kind: 'power' | 'water' | 'internet'; city: string; postalCode?: string; provider?: string }): Promise<OutageHint[]>
}

/** Checks media for machine-readable signs of generation or editing. A missing signal proves nothing. */
export interface MediaAuthenticity {
  check(input: { bytes: Uint8Array; mime: string }): Promise<{
    /** ai_declared: the file's Content Credentials declare it as generated (IPTC trainedAlgorithmicMedia). */
    verdict: 'no_signal' | 'ai_watermark_found' | 'ai_declared' | 'provenance_present' | 'unavailable'
    detail?: string
  }>
}
