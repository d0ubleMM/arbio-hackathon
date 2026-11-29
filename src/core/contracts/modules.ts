import type { CaseId, Clock, IdGenerator, IsoTime, ReservationId, SettableClock, StaffId, UnitId } from './ids'
import type {
  DecisionApi,
  Engine,
  KnowledgeApi,
  PlaybookApi,
  PolicyApi,
  ProactiveApi,
  ReconcilerApi,
  SignalsApi,
  StateApi,
  VisibilityApi,
} from './api'
import type { AppConfig, ClickHouseConfig, GeminiConfig, GradiumConfig, LocalModelConfig, LocalWhisperConfig, TavilyConfig, VonageConfig } from './config'
import type { CaseVariantGenerator, EvalsApi } from './evals'
import type { ModelDecision } from './actions'
import type { Playbook, PlaybookSet } from './playbook'
import type { PolicyRules } from './policy'
import type {
  Analytics,
  DecisionModel,
  EventSink,
  EventStore,
  ExternalLookup,
  WifiProbe,
  InboundChannelMessage,
  MediaAuthenticity,
  MediaStore,
  MessagingChannel,
  PerceptionModel,
  ResolvedOutbound,
  SpeechToText,
  TextToSpeech,
  TicketSystem,
  ExternalTicket,
  VerificationRequestStore,
  VerificationService,
} from './ports'
import type { VoiceEmotionRecognizer } from './voice-emotion'
import type {
  Building,
  Contractor,
  Directory,
  Guest,
  HistoryMessage,
  KnowledgeArticle,
  LiveDirectory,
  LockDevice,
  Party,
  PlannedJob,
  Reservation,
  Unit,
} from './reference'
import type {
  AnalyticsEvent,
  Logger,
  Pseudonymizer,
  RateLimiter,
  Redactor,
  SecretName,
  SecretResolver,
  TokenService,
  UploadValidator,
} from './security'
import type { LiveInspectionService, LiveSessionSink } from './live'

/**
 * MODULE MANIFEST: the exact names every module exports from its index.ts.
 *
 * This is what lets modules be built in parallel and wired together afterwards: the composition root
 * (src/server/index.ts) imports exactly these names. A module may export more, never less, and never under
 * other names.
 */

/** Passed to every adapter factory. fetch is injectable so that tests never touch the network. */
export interface AdapterDeps {
  logger: Logger
  fetch?: typeof fetch
  clock?: Clock
}

export interface SeedSecret {
  unitId: UnitId
  name: SecretName
  /** Demo value. In production this comes from the company's vault, never from a file. */
  value: string
  /** Personal codes belong to one reservation. */
  reservationId?: ReservationId
  /** Codes that open one device (gate, house door, apartment door). */
  deviceId?: string
  validFrom?: IsoTime
  validUntil?: IsoTime
}

export interface SeedReference {
  buildings: Building[]
  units: Unit[]
  guests: Guest[]
  reservations: Reservation[]
  contractors: Contractor[]
  secrets: SeedSecret[]
  staff: { id: StaffId; name: string }[]
}

/** Reference data plus everything else the company already knows, as of one moment (Arbio's data pack). */
export interface ReferenceSnapshot extends SeedReference {
  snapshotAt: IsoTime
  parties: Party[]
  articles: KnowledgeArticle[]
  /** Guest conversations before the snapshot, by reservation, oldest message first. */
  history: Partial<Record<ReservationId, HistoryMessage[]>>
  jobs: PlannedJob[]
  lockDevices: LockDevice[]
}

export interface CoreModules {
  state: StateApi
  playbook: PlaybookApi
  policy: PolicyApi
  decision: DecisionApi
  reconciler: ReconcilerApi
  visibility: VisibilityApi
  signals: SignalsApi
  knowledge: KnowledgeApi
  proactive: ProactiveApi
}

export interface EngineDeps {
  store: EventStore
  media: MediaStore
  verificationRequests: VerificationRequestStore
  /** Overrides the source of the destination for Verify. An unbound booking has no destination. */
  verificationRecipient?: (reservationId: ReservationId) => string | undefined
  directory: LiveDirectory
  playbooks: PlaybookSet
  policyRules: PolicyRules
  clock: Clock
  ids: IdGenerator
  core: CoreModules
  models: {
    perception: PerceptionModel
    decision: DecisionModel
    speechToText: SpeechToText
    /** Optional on-host transcriber required for private staff answer recordings. */
    localSpeechToText?: SpeechToText
    voiceEmotion?: VoiceEmotionRecognizer
    textToSpeech?: TextToSpeech
  }
  channels: {
    /** WhatsApp (or its mock) for craftsmen and cleaners. */
    contractor: MessagingChannel
    verification: VerificationService
  }
  sinks: {
    analytics: EventSink
    tickets?: TicketSystem
  }
  security: {
    redactor: Redactor
    secrets: SecretResolver
    pseudonymizer: Pseudonymizer
    uploadValidator: UploadValidator
    tokens: TokenService
  }
  extensions: {
    live?: LiveInspectionService
    wifiProbe?: WifiProbe
    wifiPublicReports?: Pick<ExternalLookup,'checkAreaOutage'> | null
    lookupSimulated?: boolean
    lookup?: ExternalLookup
    authenticity?: MediaAuthenticity
  }
  logger: Logger
  config: Pick<AppConfig, 'publicBaseUrl' | 'features' | 'demoMode' | 'guestHelpPhone'>
}

export interface HttpDeps {
  /** Local transcription and decoding passed startup readiness checks. */
  localSpeechAvailable?: boolean
  /** Read only: calls on open cases that wait for the team or run with someone from it. Never changes call state. */
  phoneCallsWaiting?: () => import('./views').StaffCallSignal[]
  /** Desk calls (guest "Team anrufen" in the browser) with the guest connected; read-only. */
  deskCallsWaiting?: () => import('./views').StaffCallSignal[]
  phoneTicketFiling?: (caseId: CaseId, generation: string | null, since: number) => import('./views').CallTicketFiling | undefined
  crewVisitAnalysis?: import('./crew-visit-processing').CrewVisitProcessing
  guestBrowserVideo?: (token: string, caseId: CaseId) => import('./http').GuestVideoEntry | undefined
  guestWhatsApp?: {
    pendingCallback?(id: ReservationId): boolean
    available(stay: ReservationId): boolean
    invite(stay: ReservationId): string | undefined
    videoEntry?(stay: ReservationId, caseId: CaseId): {step: 'request' | 'pair'; url: string; sandboxJoinUrl?: string} | undefined
  }
  redactor?: Redactor
  secrets?: SecretResolver
  engine: Engine
  core: Pick<CoreModules, 'visibility' | 'knowledge'>
  directory: Directory
  playbooks: PlaybookSet
  policyRules: PolicyRules
  clock: Clock
  ids: IdGenerator
  media: MediaStore
  tokens: TokenService
  rateLimiter: RateLimiter
  uploadValidator: UploadValidator
  contractorChannel: MessagingChannel
  analytics: Analytics
  staff: { id: StaffId; name: string }[]
  logger: Logger
  config: AppConfig
  /** Further route groups mounted under their path (demo replayer, voice routes). */
  mount?: { path: string; app: HttpApp }[]
  /** Demo helpers; only present when config.demoMode is true. */
  demo?: {
    reset(): Promise<void>
    outbox(): { at: string; to: string; kind: string; text: string; quickReplies: string[] }[]
    simulateContractorMessage(message: InboundChannelMessage): Promise<void>
  }
}

/** Minimal shape of a web-standard request handler (what Hono's app is). */
export interface HttpApp {
  fetch(request: Request): Response | Promise<Response>
}

/** Demo only: what the day replayer's endpoints (SIM_ROUTES in sim.ts) need. */
export interface SimDeps {
  engine: Engine
  directory: LiveDirectory
  clock: SettableClock
  core: CoreModules
  /** Technicians and partners from the replayed day enter through this channel (the mock in demo mode). */
  contractorChannel: MessagingChannel
  outbox(): { at: string; to: string; kind: string; text: string; quickReplies: string[] }[]
  /** Clears the event log and media, and resets the directory and the clock to the snapshot (or to now). */
  reset(now?: Date): Promise<void>
  logger: Logger
}

export interface MockMessagingChannel extends MessagingChannel {
  /** Everything "sent" so far, newest last. */
  sent(): { at: string; toE164: string; content: ResolvedOutbound; providerMessageId: string }[]
  clear(): void
}

export interface MockVerificationService extends VerificationService {
  /** The code the mock accepts for a request (demo mode shows it in the dev console only). */
  codeFor(requestId: string): string | undefined
}

export interface MemoryEventSink extends EventSink {
  clear(): Promise<boolean>
  rows(): AnalyticsEvent[]
}

export interface SimulatedTicketSystem extends TicketSystem {
  list(): ({ externalId: string; comments: string[]; closed?: string } & ExternalTicket)[]
}

export interface ModuleManifest {
  '@core/state': { stateApi: StateApi }
  '@core/playbook': { playbookApi: PlaybookApi }
  '@core/policy': { policyApi: PolicyApi }
  '@core/decision': { decisionApi: DecisionApi }
  '@core/reconciler': { reconcilerApi: ReconcilerApi }
  '@core/visibility': { visibilityApi: VisibilityApi }
  '@core/signals': { signalsApi: SignalsApi }
  '@core/knowledge': { knowledgeApi: KnowledgeApi }
  '@core/proactive': { proactiveApi: ProactiveApi }

  '@data/seed': {
    seedPlaybooks: Playbook[]
    seedPolicyRules: PolicyRules
    /** Arbio's data pack, mapped (loadArbioSnapshot()). */
    seedReference: ReferenceSnapshot
  }
  '@data/arbio': {
    /** Loads and validates Arbio's data pack (default directory data/arbio-pack/data) and maps it. */
    loadArbioSnapshot(dir?: string): ReferenceSnapshot
  }

  '@adapters/gemini': {
    createGeminiPerception(config: GeminiConfig, deps: AdapterDeps): PerceptionModel
    createGeminiDecisionModel(config: GeminiConfig, deps: AdapterDeps): DecisionModel
  }
  '@adapters/gradium': {
    createGradiumSpeechToText(config: GradiumConfig, deps: AdapterDeps): SpeechToText
    createGradiumTextToSpeech(config: GradiumConfig, deps: AdapterDeps): TextToSpeech
    /** Transcription on this machine, wrapping the guest-voice team's whisper.cpp runner. */
    createLocalSpeechToText(config: LocalWhisperConfig, deps: AdapterDeps): SpeechToText
  }
  '@adapters/vonage': {
    createVonageVerification(config: VonageConfig, deps: AdapterDeps): VerificationService
  }
  '@adapters/clickhouse': {
    createClickHouseSink(config: ClickHouseConfig, deps: AdapterDeps): EventSink
    createClickHouseAnalytics(config: ClickHouseConfig, deps: AdapterDeps): Analytics
    /** ClickHouse as the system of record. payloadKey encrypts event payloads before they leave the server. */
    createClickHouseEventStore(config: ClickHouseConfig, deps: AdapterDeps & { ids: IdGenerator; payloadKey: string }): EventStore
    /** CREATE statements for the database, tables and report views, in order. */
    clickHouseSchema(database: string): string[]
  }
  '@adapters/tavily': {
    createTavilyLookup(config: TavilyConfig, deps: AdapterDeps): ExternalLookup
  }
  '@adapters/local-model': {
    createLocalDecisionModel(config: LocalModelConfig, deps: AdapterDeps): DecisionModel
  }
  '@adapters/authenticity': {
    createC2paAuthenticity(deps: AdapterDeps): MediaAuthenticity
  }
  '@evals': {
    evalsApi: EvalsApi
    createPerturbationVariantGenerator(): CaseVariantGenerator
  }
  '@adapters/mock': {
    createMockPerception(): PerceptionModel
    /** Always picks the first entry of the menu: the deterministic baseline. */
    createRuleBasedDecisionModel(): DecisionModel
    /** Replays the given decisions in order, then falls back to the rule baseline. For tests. */
    createScriptedDecisionModel(script: ModelDecision[]): DecisionModel
    createMockSpeechToText(): SpeechToText
    createMockTextToSpeech(): TextToSpeech
    createMockMessaging(): MockMessagingChannel
    createMockVerification(): MockVerificationService
    createMemorySink(): MemoryEventSink
    /** Analytics computed in memory from the rows of a MemoryEventSink. */
    createMemoryAnalytics(sink: MemoryEventSink): Analytics
    createSimulatedTicketSystem(): SimulatedTicketSystem
    createMockLookup(): ExternalLookup
    createNoopAuthenticity(): MediaAuthenticity
    /** In-memory LiveSessionSink-compatible live service that returns a canned result. For tests. */
    createMockLiveInspection(sink: LiveSessionSink): LiveInspectionService
  }

  '@server/store': {
    createSqliteEventStore(options: { path: string; ids: IdGenerator }): EventStore
    createMemoryEventStore(options: { ids: IdGenerator }): EventStore
    createFsMediaStore(options: { dir: string; ids: IdGenerator; clock: Clock }): MediaStore
    createMemoryMediaStore(options: { ids: IdGenerator; clock: Clock }): MediaStore
    createVerificationRequestStore(): VerificationRequestStore
  }
  '@server/security': {
    createRedactor(options: { directory: Directory; secrets: SecretResolver }): Redactor
    createSecretResolver(secrets: SeedSecret[]): SecretResolver
    createPseudonymizer(secret: string): Pseudonymizer
    createTokenService(options: { appSecret: string; staffPasscode: string; clock: Clock; directory: Directory }): TokenService
    createRateLimiter(options: { capacity: number; refillPerSecond: number; clock: Clock }): RateLimiter
    createUploadValidator(options: { maxUploadBytes: number }): UploadValidator
    createLogger(options?: { level?: 'info' | 'warn' | 'error' }): Logger
    /** Security headers for every response (CSP, nosniff, referrer policy, frame options, permissions policy). */
    securityHeaders(options: { publicBaseUrl: string }): Record<string, string>
  }
  '@server/directory': {
    createDirectory(reference: SeedReference | ReferenceSnapshot): LiveDirectory
  }
  '@server/engine': {
    createEngine(deps: EngineDeps): Engine
    createIdGenerator(): IdGenerator
    systemClock: Clock
  }
  '@server/http': {
    createApp(deps: HttpDeps): HttpApp
  }
  '@server/sim': {
    /** The SIM_ROUTES endpoints. Mounted only in demo mode. */
    createSimRoutes(deps: SimDeps): HttpApp
    /**
     * Takes over the situation at the snapshot: opens a case (source import, channel channel_manager) with its
     * history for every conversation that is still open, then runs the proactive scan once.
     */
    importSnapshot(deps: SimDeps): Promise<{ casesOpened: number; issuesDetected: number }>
  }
  '@server/config': {
    loadConfig(env: Record<string, string | undefined>): AppConfig
  }
}
