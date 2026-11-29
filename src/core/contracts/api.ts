import type { CaseId, Clock, EventId, GuestId, IdGenerator, IsoTime, MediaId, MessageId, QuestionId, ReservationId, StaffId, TicketId, UnitId } from './ids'
import type { KnowledgeScope, LanguageTag, Money, TimeWindow } from './common'
import type { AgentAction, AllowedAction, DecisionContext, QuestionKind } from './actions'
import type { FactSet, MediaKind } from './facts'
import type { CaseChannel, EventEnvelope, EventPayload, EventRefs, NewEvent } from './events'
import type {
  CompensationRule,
  Condition,
  FactSpec,
  FactStage,
  Playbook,
  PlaybookSet,
  SelfHelpStep,
  SystemActionRule,
  WorkRule,
} from './playbook'
import type { PolicyInput, PolicyRules, PolicyVerdict } from './policy'
import type { ClassifierCandidate, DecisionModel, InboundChannelMessage, StaffAnswerDraft } from './ports'
import type { Contractor, Directory, Reservation, UnitAttributeValue } from './reference'
import type { AnalyticsEvent, Pseudonymizer, Redactor, VerificationPurpose } from './security'
import type { CaseState, KnowledgeEntry, QuestionState, SelfHelpAttemptState, TicketState, WorldState } from './state'
import type {
  ContractorJobView,
  GuestCaseView,
  GuestHomeView,
  KnowledgeRow,
  StaffCaseView,
  StaffInboxView,
} from './views'
import type { LiveInspectionResult, LiveSessionBrief } from './live'

/**
 * CORE MODULE APIS
 *
 * Each core module lives in src/core/<name>/ and exports exactly one object implementing its interface
 * from index.ts (see modules.ts for the names). Core modules:
 * - are pure: no I/O, no Date.now(), no randomness; time comes from deps.clock, ids from deps.ids;
 * - never mutate their inputs;
 * - depend on each other only through these interfaces, injected via CoreDeps.
 *
 * Two kinds of functions produce events:
 * - react(world, event, deps): called exactly once per stored event, with the world AFTER that event.
 * - reconcile / evaluate / tick: called repeatedly; must be idempotent, i.e. return [] when the world
 *   already reflects what they would produce.
 */

export interface CoreDeps {
  guestLiveVideoAvailable?: boolean
  guestHelpPhone?: string
  directory: Directory
  playbooks: PlaybookSet
  policyRules: PolicyRules
  clock: Clock
  ids: IdGenerator
  state: StateApi
  playbook: PlaybookApi
  policy: PolicyApi
  knowledge: KnowledgeApi
}

export interface Reactor {
  react(world: WorldState, event: EventEnvelope, deps: CoreDeps): NewEvent[]
}

// ---------------------------------------------------------------------------------------------------

export interface StateApi {
  empty(): WorldState
  /** Pure fold step. Returns a new world; unknown event types are ignored; never throws. */
  apply(world: WorldState, event: EventEnvelope): WorldState
  replay(events: Iterable<EventEnvelope>): WorldState
  /** Which cases, tickets and questions an event touches (used for indexing and notifications). */
  refsOf(payload: EventPayload, world: WorldState): EventRefs
  ticketsOfCase(world: WorldState, caseId: CaseId): TicketState[]
  openQuestionsOfCase(world: WorldState, caseId: CaseId): QuestionState[]
  casesOfReservation(world: WorldState, reservationId: ReservationId): CaseState[]
  /** Sum of compensation with status approved | offered | accepted. */
  compensationGranted(world: WorldState, by: { caseId: CaseId } | { reservationId: ReservationId }): Money
}

export interface PlaybookApi {
  /** Validates raw playbooks at run time. Throws an Error naming the playbook and path on invalid input. */
  parse(raw: unknown[]): PlaybookSet
  evaluate(condition: Condition, facts: FactSet, options?: { confirmedOnly?: boolean }): boolean
  /** Facts required for the stage that are neither known nor obtainable by lookup. */
  missingFacts(playbook: Playbook, facts: FactSet, stage: FactStage): FactSpec[]
  /** Does not check requiresAttributes: the caller drops steps whose unit attributes are unknown (KnowledgeApi.lookupAttribute). */
  applicableSelfHelp(playbook: Playbook, facts: FactSet, attempts: SelfHelpAttemptState[]): SelfHelpStep[]
  applicableWork(playbook: Playbook, facts: FactSet, options: { confirmedOnly: boolean }): WorkRule[]
  /** Money and system actions should be decided on confirmed facts: pass { confirmedOnly: true } there. */
  applicableCompensation(playbook: Playbook, facts: FactSet, options?: { confirmedOnly?: boolean }): CompensationRule[]
  applicableSystemActions(playbook: Playbook, facts: FactSet, options?: { confirmedOnly?: boolean }): SystemActionRule[]
  shouldHandOver(playbook: Playbook, facts: FactSet): boolean
  classifierCandidates(set: PlaybookSet): ClassifierCandidate[]
  /** Replaces {{unit.<key>}} placeholders. Returns the keys that could not be filled. */
  renderInstruction(template: string, attributes: Record<string, UnitAttributeValue>): { text: string; missing: string[] }
}

export interface PolicyApi {
  /** Validates raw policy rules at run time. Throws on invalid input. */
  parseRules(raw: unknown): PolicyRules
  evaluate(input: PolicyInput): PolicyVerdict
  /** What a compensation rule yields before any limit. confirmedOnly: count only confirmed facts (for granting). */
  computeCompensation(rule: CompensationRule, reservation: Reservation, facts: FactSet, options?: { confirmedOnly?: boolean }): Money
  /** Whether a passed verification for this purpose is still valid at the given time. */
  verificationValid(caseState: CaseState, purpose: VerificationPurpose, rules: PolicyRules, now: IsoTime): boolean
  /** Readable label of a rule id from PolicyVerdict.ruleIds, for the back office, in German or English. */
  describeRule(ruleId: string, language: LanguageTag): string
}

export interface KnowledgeApi extends Reactor {
  /** Most specific non-retired entry for the key: unit, then building, then global. */
  resolve(world: WorldState, key: string, at: { unitId: UnitId }, directory: Directory): KnowledgeEntry | undefined
  /** A unit attribute from reference data, falling back to stored knowledge. */
  lookupAttribute(
    world: WorldState,
    unitId: UnitId,
    attributeKey: string,
    directory: Directory,
  ): { value: UnitAttributeValue; source: 'unit_data' | 'knowledge' } | undefined
  /** Deterministic key under which similar questions are bundled into one. */
  bundleKey(input: { kind: QuestionKind; knowledgeKey?: string; topic: string; scope: KnowledgeScope }): string
  findOpenQuestion(world: WorldState, bundleKey: string): QuestionState | undefined
  precedents(world: WorldState, key: string): KnowledgeEntry[]
  /** Idempotent: proposes a rule once enough consistent precedents exist. */
  proposeRules(world: WorldState, deps: CoreDeps): NewEvent[]
  list(world: WorldState, directory: Directory): KnowledgeRow[]
}

export interface DecisionApi extends Reactor {
  /** Specs of the RESERVED_FACTS that a perception model should also look for in every guest message. */
  globalFactSpecs(): FactSpec[]
  /** The menu for the agent's next move. Deterministic and ordered by preference. */
  allowedActions(world: WorldState, caseId: CaseId, deps: CoreDeps): AllowedAction[]
  buildContext(world: WorldState, caseId: CaseId, deps: CoreDeps, redactor: Redactor): DecisionContext
  /**
   * One turn of the agent: build the menu, let the model choose, validate the choice, apply the policy and
   * return the resulting events (always including decision.recorded). Never throws on model misbehaviour:
   * an invalid or failed choice falls back to the first allowed safe action or to a handover.
   * Returns [] when it is not the agent's turn (status not 'open' or the case is owned by staff).
   */
  step(world: WorldState, caseId: CaseId, deps: CoreDeps, model: DecisionModel, redactor: Redactor): Promise<NewEvent[]>
  /** The events that carrying out one action produces, after the policy check. Deterministic. */
  execute(world: WorldState, caseId: CaseId, action: AgentAction, deps: CoreDeps, freeText?: string): NewEvent[]
  /** Brief for a live session on this case, built from the playbook and the current facts. */
  liveBrief(world: WorldState, caseId: CaseId, deps: CoreDeps): LiveSessionBrief
  /** Events that take over the result of a live session (facts, self-help results, completion). */
  absorbLiveResult(world: WorldState, caseId: CaseId, result: LiveInspectionResult, mediaIds: { stills: MediaId[]; clips: MediaId[] }, deps: CoreDeps): NewEvent[]
}

export interface ContractorChoice {
  contractor?: Contractor
  reason: 'available' | 'none_in_time' | 'none_for_team' | 'all_declined'
  /** Earliest window in which someone could come, if known. */
  earliest?: TimeWindow
}

export interface ReconcilerApi extends Reactor {
  /** State-based and idempotent: creates, updates, merges, dispatches and closes tickets as facts require. */
  reconcile(world: WorldState, deps: CoreDeps): NewEvent[]
  /** Time-based and idempotent: reminders, escalation of silent contractors, overdue work. */
  tick(world: WorldState, deps: CoreDeps): NewEvent[]
  pickContractor(world: WorldState, ticket: TicketState, deps: CoreDeps): ContractorChoice
  /** Stable identity of a piece of work for a target, e.g. "unit:U1|hot_water|repair_boiler". */
  dedupeKey(input: { workRuleId: string; category: string; scope: TicketState['scope'] }): string
}

export interface SignalsApi {
  /** Idempotent: raises each signal at each level at most once per case. */
  evaluate(world: WorldState, caseId: CaseId, deps: CoreDeps): NewEvent[]
}

/**
 * The proactive layer: problems the system sees before anyone reports them (see IssueDetected).
 * - scan: state-based and idempotent; emits issue.detected once per issueKey and issue.resolved when an issue is
 *   no longer true. Called after every batch and on every tick.
 * - react: turns a detected issue into work, by opening a case (case.opened with source proactive, channel
 *   system, the issueKey) for the reservation it concerns most, or by linking it to an open case of that
 *   reservation and category.
 */
export interface ProactiveApi extends Reactor {
  scan(world: WorldState, deps: CoreDeps): NewEvent[]
}

export interface ViewDeps {
  staffViewer?: {
    ownerId: StaffId
    members: ReadonlyArray<{ id: StaffId; name: string }>
    canReclaim: (id: StaffId) => boolean
  }
  directory: Directory
  playbooks: PlaybookSet
  policyRules: PolicyRules
  clock: Clock
}

export interface VisibilityApi {
  guestCase(world: WorldState, caseId: CaseId, deps: ViewDeps): GuestCaseView
  guestHome(world: WorldState, reservationId: ReservationId, deps: ViewDeps): GuestHomeView
  staffInbox(world: WorldState, deps: ViewDeps): StaffInboxView
  staffCase(world: WorldState, caseId: CaseId, events: EventEnvelope[], deps: ViewDeps): StaffCaseView
  contractorJob(world: WorldState, ticketId: TicketId, deps: ViewDeps, language: LanguageTag): ContractorJobView
  /** Whether a guest of this reservation may fetch this media item. */
  guestMayReadMedia(world: WorldState, reservationId: ReservationId, mediaId: MediaId, guestId?: GuestId): boolean
  /** Analytics row for an event, or null if the event carries nothing worth analysing. */
  toAnalyticsEvent(event: EventEnvelope, world: WorldState, pseudonymizer: Pseudonymizer): AnalyticsEvent | null
}

// ---------------------------------------------------------------------------------------------------
// Engine (src/server/engine): the only place where core logic meets I/O
// ---------------------------------------------------------------------------------------------------

/**
 * The I/O half of the engine (src/server/engine/io): model calls, media handling, messaging, verification,
 * mirroring. Every method turns outside work into events and never throws: failures become events
 * (outbound.failed, security.flagged, ...) or an { ok: false } result. The loop half calls these and owns
 * ordering, appending and the world.
 */
export interface EngineIo {
  /**
   * Model and media work that a stored event calls for: classification and fact extraction for guest messages,
   * plan corrections and imported history (case.history_imported, read as one conversation); media analysis;
   * interpretation of outside messages (external.message_received -> external.message_interpreted).
   */
  perceive(event: EventEnvelope, world: WorldState): Promise<NewEvent[]>
  /** Carries out one requested side effect (outbound.requested, verification.requested, system_action.requested). */
  perform(event: EventEnvelope, world: WorldState): Promise<NewEvent[]>
  /** Mirrors ticket changes into the company's ticket system and writes analytics rows. */
  mirror(batch: EventEnvelope[], world: WorldState): Promise<NewEvent[]>
  /** Turns raw contractor messages into events (sender check, media download, transcription, interpretation). */
  intakeContractorMessages(messages: InboundChannelMessage[], world: WorldState): Promise<NewEvent[]>
  /** Validates and stores an upload and returns the event announcing it. */
  storeGuestMedia(
    input: { caseId: CaseId; bytes: Uint8Array; declaredMime: string; kind: MediaKind; capturedLive: boolean; durationSeconds?: number },
    world: WorldState,
  ): Promise<{ ok: true; mediaId: MediaId; events: NewEvent[] } | { ok: false; reason: string }>
  checkVerification(
    input: { caseId: CaseId; purpose: VerificationPurpose; code: string; requestEventId?: EventId },
    world: WorldState,
  ): Promise<{ ok: boolean; reason?: string; events: NewEvent[] }>
  interpretStaffAnswer(
    input: { questionId: QuestionId; text?: string; audio?: { bytes: Uint8Array; mime: string } },
    world: WorldState,
  ): Promise<StaffAnswerDraft>
}

/**
 * The engine owns the loop: append events, fold them into the world, let the reactors and reconcilers
 * answer, let the agent take its turn, run side effects, repeat until quiet. Calls are serialised.
 */
export interface Engine {
  /** Replays the store into the world and resumes pending side effects. */
  start(): Promise<void>
  stop(): Promise<void>
  /** Runs external events until quiet. An atomic input batch rejects together if a member is invalid. */
  submit(events: NewEvent[], when?: (world: WorldState) => boolean, options?: { atomic?: boolean }): Promise<EventEnvelope[]>
  world(): WorldState
  /** All stored events touching one case, oldest first. */
  eventsOfCase(caseId: CaseId): EventEnvelope[]
  /** Called after every batch of stored events with the resulting world. Returns an unsubscribe function. */
  subscribe(listener: (batch: EventEnvelope[], world: WorldState) => void): () => void
  /** Time-based work. The server calls this on an interval. */
  tick(): Promise<void>

  /** Opens a case for a reservation and returns its id. */
  openCase(input: { reservationId: ReservationId; expectedGuestId?: GuestId; channel: CaseChannel; language?: LanguageTag; source?: 'guest' | 'import' | 'proactive' }): Promise<CaseId>
  /** Validates and stores an upload, appends guest.media_received and starts its analysis. */
  ingestGuestMedia(input: {
    caseId: CaseId
    /** Stable source delivery identity for retried channel attachments. */
    sourceMessageId?: MessageId
    serviceReply?: import('./service-recovery').ServiceReplyContext | false
    bytes: Uint8Array
    declaredMime: string
    kind: MediaKind
    capturedLive: boolean
    durationSeconds?: number
  }, when?: (world: WorldState) => boolean): Promise<{ ok: true; mediaId: MediaId } | { ok: false; reason: string }>
  /** Starts a one-time-code verification for the guest of the case. */
  startVerification(input: { caseId: CaseId; purpose: VerificationPurpose }, stillAuthorized?: () => boolean): Promise<{ ok: boolean }>
  checkVerification(input: { caseId: CaseId; purpose: VerificationPurpose; code: string; requestEventId?: EventId }, stillAuthorized?: () => boolean): Promise<{ ok: boolean; reason?: string }>
  /** Transcribes (if audio) and restates a staff answer. Stores nothing. */
  interpretStaffAnswer(input: { questionId: QuestionId; text?: string; audio?: { bytes: Uint8Array; mime: string } }): Promise<StaffAnswerDraft>
  /** Maps incoming contractor messages to contractors and tickets, downloads media, transcribes voice notes. */
  handleContractorMessages(messages: InboundChannelMessage[], when?: (world: WorldState) => boolean): Promise<void>
  /** Starts a live session for a case if the feature is on. */
  isLiveSessionActive?(caseId: CaseId, sessionId: string): boolean
  startLiveSession(input: {
    caseId: CaseId
    /** Native telephone reception uses duplex audio without camera, room or evidence recording. */
    audioOnly?: true
    onlyIfIdle?: boolean
    /** The authenticated entry can continue into a case-bound team audio room. */
    requestsTeamAudio?: (guestText: string) => boolean
    /** Admission only, e.g. whether the invitation is still in time to start a session. */
    shouldStart?: () => boolean
    /** Save the caller's redemption receipt synchronously before releasing newly issued credentials. */
    finalizeStart?: (session: { sessionId: string; sessionToken: string }) => boolean
    /** The room also checks this permission when a guest joins or uses its camera. */
    authorized?: () => boolean
  }): Promise<{ ok: true; sessionId: string; sessionToken: string } | { ok: false; reason: string }>
}
