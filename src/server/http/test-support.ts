import { asId, isoTime } from '@core/contracts'
import type {
  Analytics,
  CaseId,
  ChannelStatus,
  Clock,
  Engine,
  EventEnvelope,
  EventId,
  GuestAsk,
  GuestCaseView,
  HttpDeps,
  IdGenerator,
  InboundChannelMessage,
  KnowledgeApi,
  LiveDirectory,
  MediaId,
  MessagingChannel,
  NewEvent,
  QuestionId,
  StaffAnswerDraft,
  VisibilityApi,
  WebhookRequest,
  WorldState,
} from '@core/contracts'
import { stateApi } from '@core/state'
import { playbookApi } from '@core/playbook'
import { seedPlaybooks, seedPolicyRules } from '@data/seed'
import { createDirectory } from '@server/directory'
import { buildTinyReference } from '@server/directory/test-support'
import { createRateLimiter, createTokenService, createUploadValidator } from '@server/security'
import { recordingLogger, testClock, type TestClock } from '@server/security/test-support'
import { createMemoryMediaStore } from '@server/store'
import { sequentialIds } from '@server/store/test-support'
import { loadConfig } from '@server/config'
import { createApp } from './app'
import type { AppOptions } from './types'

/** Test doubles for the HTTP tests: a small engine that folds with the real state module. */

export const PASSCODE = 'test-passcode-1234'
export const GOOD_SIGNATURE = 'valid-signature'

export interface FakeEngine extends Engine {
  events: EventEnvelope[]
  calls: { method: string; input: unknown }[]
  listenerCount(): number
}

function caseIdsOf(event: EventEnvelope): CaseId[] {
  const payload: Record<string, unknown> = { ...event.payload }
  const single = typeof payload.caseId === 'string' ? [asId<CaseId>(payload.caseId)] : []
  const many = Array.isArray(payload.caseIds) ? payload.caseIds.filter((id): id is CaseId => typeof id === 'string') : []
  return [...single, ...many]
}

export function createFakeEngine(deps: { directory: LiveDirectory; ids: IdGenerator; clock: Clock }): FakeEngine {
  let world: WorldState = stateApi.empty()
  const events: EventEnvelope[] = []
  const calls: FakeEngine['calls'] = []
  const listeners = new Set<(batch: EventEnvelope[], world: WorldState) => void>()

  async function submit(batch: NewEvent[], when?: (state: WorldState) => boolean): Promise<EventEnvelope[]> {
    if (when && !when(world)) return []
    const stored = batch.map((event, index): EventEnvelope => ({
      id: asId<EventId>(`ev_${events.length + index + 1}`),
      seq: events.length + index + 1,
      at: isoTime(deps.clock.now()),
      actor: event.actor,
      payload: event.payload,
      ...(event.causedBy === undefined ? {} : { causedBy: event.causedBy }),
    }))
    for (const event of stored) {
      events.push(event)
      world = stateApi.apply(world, event)
    }
    for (const listener of listeners) listener(stored, world)
    return stored
  }

  const record = (method: string, input: unknown): void => void calls.push({ method, input })

  return {
    events,
    calls,
    listenerCount: () => listeners.size,
    start: async () => undefined,
    stop: async () => undefined,
    tick: async () => undefined,
    submit,
    world: () => world,
    eventsOfCase: (caseId) => events.filter((event) => caseIdsOf(event).includes(caseId)),
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    async openCase(input) {
      record('openCase', input)
      const reservation = deps.directory.getReservation(input.reservationId)
      const unit = reservation === undefined ? undefined : deps.directory.getUnit(reservation.unitId)
      if (reservation === undefined || unit === undefined) throw new Error('unknown reservation')
      const caseId = deps.ids.next('case')
      await submit([{
        actor: { kind: 'guest', reservationId: input.reservationId },
        payload: {
          type: 'case.opened',
          caseId,
          reservationId: reservation.id,
          unitId: unit.id,
          buildingId: unit.buildingId,
          channel: input.channel,
          language: input.language ?? 'en',
          source: input.source ?? 'guest',
        },
      }])
      return caseId
    },
    async ingestGuestMedia(input) {
      record('ingestGuestMedia', input)
      const mediaId = deps.ids.next('media')
      await submit([{
        actor: { kind: 'guest', reservationId: world.cases[input.caseId]?.reservationId ?? asId('none') },
        payload: {
          type: 'guest.media_received',
          caseId: input.caseId,
          mediaId,
          kind: input.kind,
          origin: 'guest',
          mime: input.declaredMime,
          bytes: input.bytes.byteLength,
          sha256: 'test',
          capturedLive: input.capturedLive,
        },
      }])
      return { ok: true, mediaId }
    },
    async startVerification(input) {
      record('startVerification', input)
      return { ok: true }
    },
    async checkVerification(input) {
      record('checkVerification', input)
      return input.code === '123456' ? { ok: true } : { ok: false, reason: 'wrong_code' }
    },
    async interpretStaffAnswer(input): Promise<StaffAnswerDraft> {
      record('interpretStaffAnswer', { questionId: input.questionId, text: input.text, audioBytes: input.audio?.bytes.byteLength, mime: input.audio?.mime })
      return { answerText: input.text ?? '(voice)', understoodAs: 'Understood.', suggestedStore: { as: 'none', scopeLevel: 'case' } }
    },
    async handleContractorMessages(messages) {
      record('handleContractorMessages', messages)
    },
    async startLiveSession(input) {
      record('startLiveSession', input)
      return { ok: true, sessionId: 'live_1', sessionToken: 'live-token' }
    },
  }
}

/** A guest view that is easy to assert on: the headline carries the case's last seq. */
export function createFakeVisibility(pendingAsk: () => GuestAsk | undefined = () => undefined): VisibilityApi {
  const guestCase = (world: WorldState, caseId: CaseId): GuestCaseView => {
    const state = world.cases[caseId]
    if (state === undefined) throw new Error('unknown case')
    const ask = pendingAsk()
    return {
      caseId,
      language: state.language,
      headline: `seq ${state.lastSeq}`,
      handledBy: state.owner.kind === 'staff' ? 'team' : 'assistant',
      steps: [],
      messages: state.transcript.map((entry) => ({
        id: entry.id,
        from: entry.from === 'guest' ? 'guest' : entry.from === 'staff' ? 'team' : 'assistant',
        text: entry.text,
        at: entry.at,
        mediaIds: entry.mediaIds,
      })),
      ...(ask === undefined ? {} : { pendingAsk: ask }),
      canRequestHuman: true,
      canStartLiveSession: false,
      resolved: state.status === 'resolved',
      updatedAt: state.openedAt,
    }
  }
  return {
    guestCase,
    guestHome: (world, reservationId) => ({
      unitLabel: 'Flat',
      buildingName: 'House',
      checkIn: isoTime(new Date(0)),
      checkOut: isoTime(new Date(0)),
      language: 'en',
      cases: stateApi.casesOfReservation(world, reservationId).map((state) => guestCase(world, state.id)),
    }),
    staffInbox: (world) => ({
      questions: [],
      cases: [],
      tickets: [],
      notices: [],
      ruleProposals: [],
      issues: [],
      counts: { openCases: Object.keys(world.cases).length, waitingGuests: 0, openTickets: 0, questionsOpen: 0 },
      updatedAt: isoTime(new Date(world.seq * 1000)),
    }),
    staffCase: (world, caseId, events) => {
      const state = world.cases[caseId]
      if (state === undefined) throw new Error('unknown case')
      return {
        caseId,
        unitId: state.unitId,
        buildingId: state.buildingId,
        unitLabel: 'Flat',
        buildingName: 'House',
        guestName: 'Guest',
        language: state.language,
        status: state.status,
        category: state.category,
        handledBy: 'assistant',
        summary: [],
        facts: [],
        messages: [],
        notes: [],
        media: [],
        tickets: [],
        questions: [],
        decisions: [],
        timeline: events.map((event) => ({ seq: event.seq, at: event.at, type: event.payload.type, actor: event.actor.kind, text: event.payload.type })),
        signals: [],
      }
    },
    contractorJob: () => {
      throw new Error('not used by the HTTP layer')
    },
    guestMayReadMedia: (world, reservationId, mediaId) =>
      stateApi.casesOfReservation(world, reservationId).some((state) => state.media.some((item) => item.mediaId === mediaId)),
    toAnalyticsEvent: () => null,
  }
}

function createFakeKnowledge(): KnowledgeApi {
  return {
    react: () => [],
    resolve: () => undefined,
    lookupAttribute: () => undefined,
    bundleKey: (input) => `${input.kind}:${input.topic}`,
    findOpenQuestion: () => undefined,
    precedents: () => [],
    proposeRules: () => [],
    list: (world) =>
      Object.values(world.knowledge).map((entry) => ({
        knowledgeId: entry.id,
        kind: entry.kind,
        key: entry.key,
        value: entry.value,
        scope: entry.scope,
        scopeLabel: entry.scope.level,
        at: entry.at,
      })),
  }
}

export interface FakeChannel extends MessagingChannel {
  verified: WebhookRequest[]
}

/** Accepts webhooks whose x-test-signature header is GOOD_SIGNATURE; reads { messages: [...] } bodies. */
export function createFakeChannel(): FakeChannel {
  const verified: WebhookRequest[] = []
  return {
    channel: 'whatsapp',
    verified,
    send: async () => ({ providerMessageId: 'sent-1' }),
    verifyWebhook(request) {
      verified.push(request)
      return request.headers['x-test-signature'] === GOOD_SIGNATURE
    },
    parseInbound(body): InboundChannelMessage[] {
      if (typeof body !== 'object' || body === null || !('messages' in body) || !Array.isArray(body.messages)) throw new Error('bad body')
      return body.messages.map((text: unknown, index: number) => ({
        providerMessageId: `p${index}`,
        fromE164: '+491555550151',
        at: isoTime(new Date(0)),
        text: String(text),
      }))
    },
    parseStatus: (): ChannelStatus[] => [{ providerMessageId: 'p1', status: 'delivered', at: isoTime(new Date(0)) }],
    downloadMedia: async () => ({ bytes: new Uint8Array(0), mime: 'image/jpeg' }),
  }
}

function createFakeAnalytics(): Analytics & { ranges: unknown[] } {
  const ranges: unknown[] = []
  const report = async (range: unknown) => {
    ranges.push(range)
    return []
  }
  return {
    ranges,
    contractorPunctuality: report,
    coverageGaps: report,
    repeatReports: report,
    questionRate: report,
    resolutionTimes: report,
  }
}

export interface Harness {
  app: { fetch(request: Request, env?: unknown): Response | Promise<Response> }
  deps: HttpDeps
  engine: FakeEngine
  channel: FakeChannel
  analytics: ReturnType<typeof createFakeAnalytics>
  logger: ReturnType<typeof recordingLogger>
  clock: TestClock
  demoCalls: string[]
  guestToken(reservationId: string): string
  staffCookie(): Promise<string>
}

export const LOCAL_ENV = { incoming: { socket: { remoteAddress: '127.0.0.1' } } }

/** The request with the Host header a real client derives from the URL, unless it already carries one. */
export function withHost(request: Request): Request {
  if (request.headers.has('host')) return request
  const copy = new Request(request)
  copy.headers.set('host', new URL(request.url).host)
  return copy
}

export function createHarness(options: {
  demo?: boolean
  maxUploadBytes?: number
  pendingAsk?: () => GuestAsk | undefined
  mount?: HttpDeps['mount']
  app?: AppOptions
  rateCapacity?: number
  /** Extra environment for loadConfig, e.g. PUBLIC_BASE_URL. */
  env?: Record<string, string>
} = {}): Harness {
  const clock = testClock('2026-11-28T12:00:00.000Z')
  const directory = createDirectory(buildTinyReference())
  const ids = sequentialIds('t')
  const engine = createFakeEngine({ directory, ids, clock })
  const channel = createFakeChannel()
  const analytics = createFakeAnalytics()
  const logger = recordingLogger()
  const policyRules = { ...seedPolicyRules, media: { ...seedPolicyRules.media, maxUploadBytes: options.maxUploadBytes ?? seedPolicyRules.media.maxUploadBytes } }
  const config = loadConfig({
    DEMO_MODE: options.demo === false ? '0' : '1',
    STAFF_PASSCODE: PASSCODE,
    APP_SECRET: 'x'.repeat(40),
    PSEUDONYM_SECRET: 'y'.repeat(40),
    FEATURE_LIVE_INSPECTION: '1',
    ...options.env,
  })
  const tokens = createTokenService({ appSecret: config.secrets.app, staffPasscode: PASSCODE, clock, directory })
  const demoCalls: string[] = []
  const deps: HttpDeps = {
    engine,
    core: { visibility: createFakeVisibility(options.pendingAsk), knowledge: createFakeKnowledge() },
    directory,
    playbooks: playbookApi.parse(seedPlaybooks),
    policyRules,
    clock,
    ids,
    media: createMemoryMediaStore({ ids, clock }),
    tokens,
    rateLimiter: createRateLimiter({ capacity: options.rateCapacity ?? 10_000, refillPerSecond: 0, clock }),
    uploadValidator: createUploadValidator({ maxUploadBytes: policyRules.media.maxUploadBytes }),
    contractorChannel: channel,
    analytics,
    staff: [{ id: asId('s_1'), name: 'Staff One' }],
    logger,
    config,
    ...(options.mount === undefined ? {} : { mount: options.mount }),
    demo: {
      reset: async () => void demoCalls.push('reset'),
      outbox: () => [{ at: '2026-11-28T12:00:00.000Z', to: 'c_plumber', kind: 'text', text: 'Hello', quickReplies: [] }],
      simulateContractorMessage: async (message) => void demoCalls.push(`contractor:${message.fromE164}:${message.text ?? ''}`),
    },
  }
  // The login has its own limiter on real time; the tests give it a generous one on the test clock. A test of the
  // limits passes its own through options.app.
  const loginLimiter = createRateLimiter({ capacity: 10_000, refillPerSecond: 0, clock })
  const inner = createApp(deps, { pingMs: 50, webDistDir: '/nonexistent-web-dist', loginLimiter, ...options.app })
  // Requests in these tests come from this machine, like the replayer and the dev page do: a loopback socket, no
  // proxy headers and the Host header a client on this machine sends (a Request built from a URL has none). The
  // demo routes are local-only. A test can pass its own env, and then its own Host, to simulate a tunnel.
  const app = {
    fetch: (request: Request, env?: unknown): Response | Promise<Response> => inner.fetch(env === undefined ? withHost(request) : request, env ?? LOCAL_ENV),
  }

  return {
    app,
    deps,
    engine,
    channel,
    analytics,
    logger,
    clock,
    demoCalls,
    guestToken: (reservationId) => tokens.issueGuestToken(asId(reservationId)).token,
    async staffCookie() {
      const response = await app.fetch(new Request('http://localhost/api/staff/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-requested-with': 'backoffice' },
        body: JSON.stringify({ passcode: PASSCODE }),
      }))
      const cookie = response.headers.get('set-cookie')?.split(';')[0]
      if (cookie === undefined) throw new Error('login failed')
      return cookie
    },
  }
}

export function json(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${url}`, {
    method,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

/** Reads a JSON body as the given response type (the tests check the shape themselves). */
export async function body<T>(response: Response): Promise<T> {
  const parsed: unknown = await response.json()
  return parsed as T
}

export const asCase = (value: string): CaseId => asId<CaseId>(value)
export const asMedia = (value: string): MediaId => asId<MediaId>(value)
export const asQuestion = (value: string): QuestionId => asId<QuestionId>(value)
