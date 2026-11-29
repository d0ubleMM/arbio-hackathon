import { asId } from '@core/contracts'
import type {
  CaseId,
  CoreDeps,
  CoreModules,
  DecisionApi,
  EngineDeps,
  EngineIo,
  EventEnvelope,
  IdGenerator,
  IdKinds,
  KnowledgeApi,
  LiveInspectionService,
  Logger,
  NewEvent,
  ProactiveApi,
  ReconcilerApi,
  Reservation,
  SignalsApi,
  StaffAnswerDraft,
  VisibilityApi,
  WorldState,
} from '@core/contracts'
import { stateApi } from '@core/state'
import { playbookApi } from '@core/playbook'
import { policyApi } from '@core/policy'
import { seedPlaybooks, seedPolicyRules, seedReference } from '@data/seed'
import { createDirectory } from '@server/directory'
import { createMemoryEventStore, createMemoryMediaStore, createVerificationRequestStore } from '@server/store'
import { createPseudonymizer, createRedactor, createSecretResolver, createTokenService, createUploadValidator } from '@server/security'
import {
  createMemorySink,
  createMockMessaging,
  createMockPerception,
  createMockSpeechToText,
  createMockVerification,
  createRuleBasedDecisionModel,
  createSimulatedTicketSystem,
} from '@adapters/mock'
import { createSettableClock } from './clock'
import type { ResettableClock } from './clock'

/** Helpers for the tests of this module. Not part of what index.ts exports. */

export interface LogLine {
  level: 'info' | 'warn' | 'error'
  message: string
  fields?: Record<string, string | number | boolean | undefined>
}

export interface CapturingLogger extends Logger {
  lines: LogLine[]
  errors(): LogLine[]
}

export function capturingLogger(): CapturingLogger {
  const lines: LogLine[] = []
  const push = (level: LogLine['level']) => (message: string, fields?: LogLine['fields']) => void lines.push({ level, message, ...(fields ? { fields } : {}) })
  return { lines, info: push('info'), warn: push('warn'), error: push('error'), errors: () => lines.filter((line) => line.level === 'error') }
}

export function countingIds(prefix = 't'): IdGenerator {
  let count = 0
  return {
    next<K extends keyof IdKinds>(kind: K): IdKinds[K] {
      count += 1
      return asId<IdKinds[K]>(`${prefix}${kind}_${count}`)
    },
  }
}

/** Hooks of the fake core modules; every hook defaults to "nothing to do". */
export interface CoreHooks {
  knowledgeReact(world: WorldState, event: EventEnvelope, deps: CoreDeps): NewEvent[]
  proposeRules(world: WorldState, deps: CoreDeps): NewEvent[]
  decisionReact(world: WorldState, event: EventEnvelope, deps: CoreDeps): NewEvent[]
  step: DecisionApi['step']
  liveBrief: DecisionApi['liveBrief']
  absorbLiveResult: DecisionApi['absorbLiveResult']
  reconcilerReact(world: WorldState, event: EventEnvelope, deps: CoreDeps): NewEvent[]
  reconcile(world: WorldState, deps: CoreDeps): NewEvent[]
  reconcilerTick(world: WorldState, deps: CoreDeps): NewEvent[]
  evaluate(world: WorldState, caseId: CaseId, deps: CoreDeps): NewEvent[]
  proactiveReact(world: WorldState, event: EventEnvelope, deps: CoreDeps): NewEvent[]
  scan(world: WorldState, deps: CoreDeps): NewEvent[]
}

function notUsed(name: string): () => never {
  return () => {
    throw new Error(`${name} is not used by the engine tests`)
  }
}

export function fakeCore(hooks: Partial<CoreHooks> = {}): CoreModules {
  const none = (): NewEvent[] => []
  const knowledge: KnowledgeApi = {
    react: hooks.knowledgeReact ?? none,
    proposeRules: hooks.proposeRules ?? none,
    resolve: () => undefined,
    lookupAttribute: () => undefined,
    bundleKey: (input) => `${input.kind}|${input.topic}`,
    findOpenQuestion: () => undefined,
    precedents: () => [],
    list: () => [],
  }
  const decision: DecisionApi = {
    react: hooks.decisionReact ?? none,
    step: hooks.step ?? (async () => []),
    globalFactSpecs: () => [],
    allowedActions: () => [],
    buildContext: notUsed('decision.buildContext'),
    execute: () => [],
    liveBrief:
      hooks.liveBrief ??
      ((world, caseId) => ({
        caseRef: `brief-${caseId}`,
        language: world.cases[caseId]?.language ?? 'en',
        category: null,
        trigger: 'guest_called',
        openPoints: [],
        wantedFacts: [],
        knownFacts: [],
        selfHelp: [],
        wantedEvidence: [{ id: 'display', description: 'the boiler display', kind: 'still', required: true }],
        reference: [],
        limits: { maxSeconds: 300, maxStills: 4, maxClipSeconds: 20 },
      })),
    absorbLiveResult: hooks.absorbLiveResult ?? (() => []),
  }
  const reconciler: ReconcilerApi = {
    react: hooks.reconcilerReact ?? none,
    reconcile: hooks.reconcile ?? none,
    tick: hooks.reconcilerTick ?? none,
    pickContractor: () => ({ reason: 'none_for_team' }),
    dedupeKey: (input) => `${input.workRuleId}|${input.category}`,
  }
  const signals: SignalsApi = { evaluate: hooks.evaluate ?? none }
  const proactive: ProactiveApi = { react: hooks.proactiveReact ?? none, scan: hooks.scan ?? none }
  const visibility: VisibilityApi = {
    guestCase: notUsed('visibility.guestCase'),
    guestHome: notUsed('visibility.guestHome'),
    staffInbox: notUsed('visibility.staffInbox'),
    staffCase: notUsed('visibility.staffCase'),
    contractorJob: notUsed('visibility.contractorJob'),
    guestMayReadMedia: () => false,
    toAnalyticsEvent: () => null,
  }
  return { state: stateApi, playbook: playbookApi, policy: policyApi, decision, reconciler, visibility, signals, knowledge, proactive }
}

export interface FakeIo extends EngineIo {
  calls: { method: string; type?: string; seq?: number; worldSeq: number }[]
  performed: EventEnvelope[]
  mirrored: EventEnvelope[][]
}

export type IoHooks = Partial<Pick<EngineIo, 'perceive' | 'perform' | 'mirror' | 'intakeContractorMessages' | 'storeGuestMedia' | 'checkVerification' | 'interpretStaffAnswer'>>

export function fakeIo(hooks: IoHooks = {}): FakeIo {
  const calls: FakeIo['calls'] = []
  const performed: EventEnvelope[] = []
  const mirrored: EventEnvelope[][] = []
  const draft: StaffAnswerDraft = { answerText: 'yes', understoodAs: 'Understood: yes', suggestedStore: { as: 'none', scopeLevel: 'case' } }
  return {
    calls,
    performed,
    mirrored,
    async perceive(event, world) {
      calls.push({ method: 'perceive', type: event.payload.type, seq: event.seq, worldSeq: world.seq })
      return hooks.perceive ? hooks.perceive(event, world) : []
    },
    async perform(event, world) {
      calls.push({ method: 'perform', type: event.payload.type, seq: event.seq, worldSeq: world.seq })
      performed.push(event)
      return hooks.perform ? hooks.perform(event, world) : []
    },
    async mirror(batch, world) {
      calls.push({ method: 'mirror', worldSeq: world.seq })
      mirrored.push(batch)
      return hooks.mirror ? hooks.mirror(batch, world) : []
    },
    async intakeContractorMessages(messages, world) {
      calls.push({ method: 'intake', worldSeq: world.seq })
      return hooks.intakeContractorMessages ? hooks.intakeContractorMessages(messages, world) : []
    },
    async storeGuestMedia(input, world) {
      calls.push({ method: 'storeGuestMedia', worldSeq: world.seq })
      return hooks.storeGuestMedia ? hooks.storeGuestMedia(input, world) : { ok: false, reason: 'not_scripted' }
    },
    async checkVerification(input, world) {
      calls.push({ method: 'checkVerification', worldSeq: world.seq })
      return hooks.checkVerification ? hooks.checkVerification(input, world) : { ok: false, reason: 'not_scripted', events: [] }
    },
    async interpretStaffAnswer(input, world) {
      calls.push({ method: 'interpretStaffAnswer', worldSeq: world.seq })
      return hooks.interpretStaffAnswer ? hooks.interpretStaffAnswer(input, world) : draft
    },
  }
}

export interface TestDeps {
  deps: EngineDeps
  logger: CapturingLogger
  clock: ResettableClock
}

export function testDeps(options: { core?: CoreModules; live?: LiveInspectionService; liveFeature?: boolean; store?: EngineDeps['store'] } = {}): TestDeps {
  const logger = capturingLogger()
  const ids = countingIds()
  const clock = createSettableClock(new Date(seedReference.snapshotAt), { logger })
  const directory = createDirectory(seedReference)
  const secrets = createSecretResolver(seedReference.secrets, { clock })
  const deps: EngineDeps = {
    store: options.store ?? createMemoryEventStore({ ids }),
    media: createMemoryMediaStore({ ids, clock }),
    verificationRequests: createVerificationRequestStore(),
    directory,
    playbooks: playbookApi.parse(seedPlaybooks),
    policyRules: seedPolicyRules,
    clock,
    ids,
    core: options.core ?? fakeCore(),
    models: { perception: createMockPerception(), decision: createRuleBasedDecisionModel(), speechToText: createMockSpeechToText(),
      localSpeechToText: createMockSpeechToText() },
    channels: { contractor: createMockMessaging(), verification: createMockVerification() },
    sinks: { analytics: createMemorySink(), tickets: createSimulatedTicketSystem() },
    security: {
      redactor: createRedactor({ directory, secrets }),
      secrets,
      pseudonymizer: createPseudonymizer('engine-test-pseudonym-secret-0123456789abcdef'),
      uploadValidator: createUploadValidator({ maxUploadBytes: 5_000_000 }),
      tokens: createTokenService({ appSecret: 'engine-test-app-secret-0123456789abcdef0123', staffPasscode: '2468', clock, directory }),
    },
    extensions: options.live === undefined ? {} : { live: options.live },
    logger,
    config: {
      publicBaseUrl: 'https://engine.test',
      demoMode: true,
      features: { liveInspection: options.liveFeature ?? false, voiceCall: false, externalLookup: false, localDecisionModel: false, mediaAuthenticity: false },
    },
  }
  return { deps, logger, clock }
}

/** A bookable reservation of Arbio's pack whose unit exists in the directory. */
export function someReservation(deps: EngineDeps): Reservation {
  const found = deps.directory.listReservations().find((reservation) => reservation.status !== 'cancelled' && deps.directory.getUnit(reservation.unitId) !== undefined)
  if (found === undefined) throw new Error('the seed reference has no usable reservation')
  return found
}

/** A guest who can still demonstrate an issue in their apartment at the test clock's instant. */
export function inHouseReservation(deps: EngineDeps): Reservation {
  const now = deps.clock.now().getTime()
  const stay = deps.directory.listReservations().find(r => r.status === 'in_house' &&
    Date.parse(r.checkIn) <= now && now < Date.parse(r.checkOut) && deps.directory.getUnit(r.unitId))
  if (!stay) throw Error('The reference data has no current stay')
  return stay
}

export function cancelledReservation(deps: EngineDeps): Reservation | undefined {
  return deps.directory.listReservations().find((reservation) => reservation.status === 'cancelled')
}

/** A deferred promise for ordering tests. */
export function deferred<T = void>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
