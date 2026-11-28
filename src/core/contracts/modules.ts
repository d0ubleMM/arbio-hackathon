import type { Clock, IdGenerator, StaffId, UnitId } from './ids'
import type {
  DecisionApi,
  Engine,
  KnowledgeApi,
  PlaybookApi,
  PolicyApi,
  ReconcilerApi,
  SignalsApi,
  StateApi,
  VisibilityApi,
} from './api'
import type { AppConfig, ClickHouseConfig, GeminiConfig, GradiumConfig, LocalModelConfig, TavilyConfig, VonageConfig } from './config'
import type { ModelDecision } from './actions'
import type { Playbook, PlaybookSet } from './playbook'
import type { PolicyRules } from './policy'
import type {
  Analytics,
  DecisionModel,
  EventSink,
  EventStore,
  ExternalLookup,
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
import type { Building, Contractor, Directory, Guest, Reservation, Unit } from './reference'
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

export interface CoreModules {
  state: StateApi
  playbook: PlaybookApi
  policy: PolicyApi
  decision: DecisionApi
  reconciler: ReconcilerApi
  visibility: VisibilityApi
  signals: SignalsApi
  knowledge: KnowledgeApi
}

export interface EngineDeps {
  store: EventStore
  media: MediaStore
  verificationRequests: VerificationRequestStore
  directory: Directory
  playbooks: PlaybookSet
  policyRules: PolicyRules
  clock: Clock
  ids: IdGenerator
  core: CoreModules
  models: {
    perception: PerceptionModel
    decision: DecisionModel
    speechToText: SpeechToText
    textToSpeech?: TextToSpeech
  }
  channels: {
    /** WhatsApp (or its mock) for craftsmen and cleaners. */
    contractor: MessagingChannel
    verification: VerificationService
  }
  sinks: {
    analytics: EventSink
    tickets: TicketSystem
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
    lookup?: ExternalLookup
    authenticity?: MediaAuthenticity
  }
  logger: Logger
  config: Pick<AppConfig, 'publicBaseUrl' | 'features' | 'demoMode'>
}

export interface HttpDeps {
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

  '@data/seed': {
    seedPlaybooks: Playbook[]
    seedPolicyRules: PolicyRules
    seedReference: SeedReference
  }

  '@adapters/gemini': {
    createGeminiPerception(config: GeminiConfig, deps: AdapterDeps): PerceptionModel
    createGeminiDecisionModel(config: GeminiConfig, deps: AdapterDeps): DecisionModel
  }
  '@adapters/gradium': {
    createGradiumSpeechToText(config: GradiumConfig, deps: AdapterDeps): SpeechToText
    createGradiumTextToSpeech(config: GradiumConfig, deps: AdapterDeps): TextToSpeech
  }
  '@adapters/vonage': {
    createVonageMessaging(config: VonageConfig, deps: AdapterDeps): MessagingChannel
    createVonageVerification(config: VonageConfig, deps: AdapterDeps): VerificationService
  }
  '@adapters/clickhouse': {
    createClickHouseSink(config: ClickHouseConfig, deps: AdapterDeps): EventSink
    createClickHouseAnalytics(config: ClickHouseConfig, deps: AdapterDeps): Analytics
    /** ClickHouse as the system of record. payloadKey encrypts event payloads before they leave the server. */
    createClickHouseEventStore(config: ClickHouseConfig, deps: AdapterDeps & { ids: IdGenerator; payloadKey: string }): EventStore
    /** CREATE statements for tables and materialized views, in order. */
    clickHouseSchema(database: string): string[]
  }
  '@adapters/tavily': {
    createTavilyLookup(config: TavilyConfig, deps: AdapterDeps): ExternalLookup
  }
  '@adapters/local-model': {
    createLocalDecisionModel(config: LocalModelConfig, deps: AdapterDeps): DecisionModel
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
    createDirectory(reference: SeedReference): Directory
  }
  '@server/engine': {
    createEngine(deps: EngineDeps): Engine
    createIdGenerator(): IdGenerator
    systemClock: Clock
  }
  '@server/http': {
    createApp(deps: HttpDeps): HttpApp
  }
  '@server/config': {
    loadConfig(env: Record<string, string | undefined>): AppConfig
  }
}
