import { asId, isoTime } from '@core/contracts'
import type {
  Actor,
  BuildingId,
  CaseId,
  CaseOpened,
  ContractorId,
  ContractorJobView,
  CoreModules,
  CraftsmanBrief,
  DecisionApi,
  EngineDeps,
  EventEnvelope,
  EventId,
  EventPayload,
  FactSpec,
  IdGenerator,
  IdKinds,
  IsoTime,
  KnowledgeApi,
  Logger,
  NewEvent,
  ProactiveApi,
  ReconcilerApi,
  ReservationId,
  SettableClock,
  SignalsApi,
  TicketCreated,
  TicketId,
  UnitId,
  VisibilityApi,
  WorldState,
} from '@core/contracts'
import { RESERVED_FACTS } from '@core/contracts'
import { playbookApi } from '@core/playbook'
import { policyApi } from '@core/policy'
import { stateApi } from '@core/state'
import {
  createMemorySink,
  createMockMessaging,
  createMockPerception,
  createMockSpeechToText,
  createMockVerification,
  createRuleBasedDecisionModel,
  createSimulatedTicketSystem,
  type MockMessaging,
} from '@adapters/mock'
import { createDirectory } from '@server/directory'
import { createPseudonymizer, createRedactor, createSecretResolver, createTokenService, createUploadValidator } from '@server/security'
import { createMemoryEventStore, createMemoryMediaStore, createVerificationRequestStore } from '@server/store'
import { seedPlaybooks, seedPolicyRules, seedReference } from '@data/seed'
import type { MediaTools } from './media-tools'

/** Helpers for the tests of this module. Not exported from index.ts. */

export const SNAPSHOT = '2026-11-28T09:00:00.000Z'

/** S01: Anna in Lindenhof Loft 31 (Berlin), boiler F.28. */
export const S01 = {
  reservationId: asId<ReservationId>('rsv-3eeb36b503f1'),
  unitId: asId<UnitId>('unt-a80ad179fd0b'),
  buildingId: asId<BuildingId>('bld-650cdd7b0c00'),
  guestPhone: '+480009877347',
  guestName: 'Anna Zielińska',
  doorCode: '446749',
  kowalczyk: asId<ContractorId>('b70fe5232d0d2703da973a5d'),
  kowalczykPhone: '+493023125986',
}

/** S06: the Hoffmanns leave Hofgarten Family 7 (Vienna) at 10:00, the Bergers arrive at 15:00. */
export const S06 = {
  hoffmann: asId<ReservationId>('rsv-20f03ee86992'),
  berger: asId<ReservationId>('rsv-a461f8854adb'),
  unitId: asId<UnitId>('unt-7c8c5824772c'),
  buildingId: asId<BuildingId>('bld-9582c4544209'),
  cleaningJobId: '31961140',
}

export function settableClock(iso: string): SettableClock {
  let now = new Date(iso)
  return { now: () => new Date(now.getTime()), set: next => void (now = new Date(next.getTime())) }
}

export function sequentialIds(): IdGenerator {
  let count = 0
  return {
    next<K extends keyof IdKinds>(kind: K): IdKinds[K] {
      count += 1
      return asId<IdKinds[K]>(`${kind}_${count}`)
    },
  }
}

export interface CapturedLogger extends Logger {
  lines: string[]
}

export function capturingLogger(): CapturedLogger {
  const lines: string[] = []
  const write = (level: string) => (message: string, fields?: Record<string, string | number | boolean | undefined>) => void lines.push(`${level} ${message} ${JSON.stringify(fields ?? {})}`)
  return { lines, info: write('info'), warn: write('warn'), error: write('error') }
}

function notUsed(name: string): never {
  throw new Error(`${name} is not used by engine io`)
}

/** Specs for the reserved facts, as the decision module offers them. */
export const GLOBAL_SPECS: FactSpec[] = [
  { key: RESERVED_FACTS.problem, type: 'text', description: "The guest's own short description of the problem.", source: 'guest', requiredFor: [] },
  { key: RESERVED_FACTS.requestsCompensation, type: 'boolean', description: 'The guest explicitly asks for money back or a discount.', source: 'guest', requiredFor: [] },
]

const decision: DecisionApi = {
  react: () => [],
  globalFactSpecs: () => GLOBAL_SPECS,
  allowedActions: () => notUsed('allowedActions'),
  buildContext: () => notUsed('buildContext'),
  step: async () => notUsed('step'),
  execute: () => notUsed('execute'),
  liveBrief: () => notUsed('liveBrief'),
  absorbLiveResult: () => notUsed('absorbLiveResult'),
}

export interface ViewOverride {
  messageText?: (ticketId: TicketId) => string
}

function visibility(override: ViewOverride): VisibilityApi {
  return {
    guestCase: () => notUsed('guestCase'),
    guestHome: () => notUsed('guestHome'),
    staffInbox: () => notUsed('staffInbox'),
    staffCase: () => notUsed('staffCase'),
    guestMayReadMedia: () => false,
    contractorJob(world, ticketId, deps, language): ContractorJobView {
      const ticket = world.tickets[ticketId]
      if (ticket === undefined) throw new Error('unknown ticket')
      const building = deps.directory.getBuilding(ticket.scope.buildingId)
      if (building === undefined) throw new Error('unknown building')
      const accept = language === 'de' ? 'Annehmen' : 'Accept'
      const decline = language === 'de' ? 'Ablehnen' : 'Decline'
      return {
        ticketId,
        title: ticket.title,
        priority: ticket.priority,
        address: building.address,
        unitLabel: 'unit',
        brief: ticket.brief,
        messageText: override.messageText?.(ticketId) ?? `${ticket.title}\n${building.address.street}\n${ticket.brief.problem.join('\n')}`,
        quickReplies: [
          { id: `accept:${ticketId}`, label: accept },
          { id: `decline:${ticketId}`, label: decline },
        ],
        mediaIds: ticket.brief.evidence.map(item => item.mediaId),
      }
    },
    toAnalyticsEvent(event) {
      return { eventId: event.id, seq: event.seq, at: event.at, type: event.payload.type, actorKind: event.actor.kind === 'external' ? 'external' : event.actor.kind, labels: {}, numbers: {} }
    },
  }
}

const knowledge: KnowledgeApi = {
  react: () => [],
  resolve: () => undefined,
  lookupAttribute: () => undefined,
  bundleKey: input => `${input.kind}|${input.topic}`,
  findOpenQuestion: () => undefined,
  precedents: () => [],
  proposeRules: () => [],
  list: () => [],
}

const reconciler: ReconcilerApi = {
  react: () => [],
  reconcile: () => [],
  tick: () => [],
  pickContractor: () => notUsed('pickContractor'),
  dedupeKey: () => notUsed('dedupeKey'),
}
const signals: SignalsApi = { evaluate: () => [] }
const proactive: ProactiveApi = { react: () => [], scan: () => [] }

export interface Harness {
  deps: EngineDeps
  clock: SettableClock
  messaging: MockMessaging
  verification: ReturnType<typeof createMockVerification>
  tickets: ReturnType<typeof createSimulatedTicketSystem>
  analytics: ReturnType<typeof createMemorySink>
  logger: CapturedLogger
  tools: FakeTools
}

export interface FakeTools extends MediaTools {
  calls: string[]
  available: boolean
}

/** ffmpeg stand-in: the "sound track" of a test recording is its bytes; stripping keeps the picture bytes. */
export function fakeTools(): FakeTools {
  const tools: FakeTools = {
    calls: [],
    available: true,
    async extractAudio(input) {
      tools.calls.push('extractAudio')
      return tools.available ? { ok: true, bytes: input.bytes, mime: 'audio/wav' } : { ok: false, reason: 'unavailable' }
    },
    async stripVideo(input) {
      tools.calls.push('stripVideo')
      return tools.available ? { ok: true, bytes: input.bytes, mime: 'video/mp4' } : { ok: false, reason: 'unavailable' }
    },
  }
  return tools
}

export function createHarness(options: { now?: string; view?: ViewOverride; maxUploadBytes?: number } = {}): Harness {
  const clock = settableClock(options.now ?? SNAPSHOT)
  const ids = sequentialIds()
  const directory = createDirectory(seedReference)
  const secrets = createSecretResolver(seedReference.secrets, { clock })
  const messaging = createMockMessaging({ clock })
  const verification = createMockVerification({ clock })
  const tickets = createSimulatedTicketSystem()
  const analytics = createMemorySink()
  const logger = capturingLogger()
  const core: CoreModules = { state: stateApi, playbook: playbookApi, policy: policyApi, decision, reconciler, visibility: visibility(options.view ?? {}), signals, knowledge, proactive }
  const deps: EngineDeps = {
    store: createMemoryEventStore({ ids }),
    media: createMemoryMediaStore({ ids, clock }),
    verificationRequests: createVerificationRequestStore(),
    directory,
    playbooks: playbookApi.parse(seedPlaybooks),
    policyRules: seedPolicyRules,
    clock,
    ids,
    core,
    models: { perception: createMockPerception(), decision: createRuleBasedDecisionModel(), speechToText: createMockSpeechToText(),
      localSpeechToText: createMockSpeechToText() },
    channels: { contractor: messaging, verification },
    sinks: { analytics, tickets },
    security: {
      redactor: createRedactor({ directory, secrets }),
      secrets,
      pseudonymizer: createPseudonymizer('test-pseudonym-secret-0123456789abcdef'),
      uploadValidator: createUploadValidator({ maxUploadBytes: options.maxUploadBytes ?? seedPolicyRules.media.maxUploadBytes }),
      tokens: createTokenService({ appSecret: 'test-app-secret-0123456789abcdef0123456789', staffPasscode: 'passcode', clock, directory }),
    },
    extensions: {},
    logger,
    config: {
      publicBaseUrl: 'https://engine.example/',
      demoMode: true,
      features: { liveInspection: false, voiceCall: false, externalLookup: false, localDecisionModel: false, mediaAuthenticity: false },
    },
  }
  return { deps, clock, messaging, verification, tickets, analytics, logger, tools: fakeTools() }
}

// ---------------------------------------------------------------------------------------------------
// Events and worlds
// ---------------------------------------------------------------------------------------------------

const SYSTEM: Actor = { kind: 'system', component: 'test' }

/** A small event log that folds as it grows, like the engine loop does. */
export class Log {
  readonly events: EventEnvelope[] = []
  world: WorldState = stateApi.empty()

  constructor(private readonly harness: Harness) {}

  add<P extends EventPayload>(payload: P, actor: Actor = SYSTEM): EventEnvelope<P> {
    const seq = this.events.length + 1
    const event: EventEnvelope<P> = { id: asId<EventId>(`evt_${seq}`), seq, at: isoTime(this.harness.clock.now()), actor, payload }
    this.events.push(event)
    this.harness.deps.directory.applyEvent(event)
    this.world = stateApi.apply(this.world, event)
    return event
  }

  addAll(events: NewEvent[]): EventEnvelope[] {
    return events.map(event => this.add(event.payload, event.actor))
  }
}

export function opened(caseId: CaseId, reservationId: ReservationId, unitId: UnitId, buildingId: BuildingId, language = 'en'): CaseOpened {
  return { type: 'case.opened', caseId, reservationId, unitId, buildingId, channel: 'web', language, source: 'guest' }
}

export function emptyBrief(problem: string[]): CraftsmanBrief {
  return { problem, tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'guest_present' }, likelyParts: [] }
}

export function ticketCreated(ticketId: TicketId, caseId: CaseId, over: Partial<TicketCreated> = {}): TicketCreated {
  return {
    type: 'ticket.created',
    ticketId,
    caseIds: [caseId],
    scope: { level: 'unit', unitId: S01.unitId, buildingId: S01.buildingId },
    team: 'maintenance',
    skill: 'gas_boiler',
    category: 'heating',
    title: 'Gastherme zeigt F.28',
    guestLabel: 'A technician repairs the boiler',
    priority: 'emergency',
    needsAccess: true,
    brief: emptyBrief(['Boiler shows F.28', 'Reset helped only for a while']),
    derivedFrom: { playbookId: 'heating', playbookVersion: 2, workRuleId: 'repair_boiler' },
    dedupeKey: `unit:${S01.unitId}|heating|repair_boiler`,
    ...over,
  }
}

export const at = (iso: string): IsoTime => asId<IsoTime>(iso)
