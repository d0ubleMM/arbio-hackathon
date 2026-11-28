/**
 * Composition root: the executable entry point (npm start). Wires the modules exactly as the manifest in
 * src/core/contracts/modules.ts names them, starts the engine and serves HTTP.
 *
 * Order matters in three places: the live sink is created before the engine (the live service is one of the
 * engine's deps, the sink finds the engine later); the snapshot is imported only on an empty log in demo mode;
 * WebSockets are attached once the HTTP server exists.
 */
import { createHmac } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { Server } from 'node:http'
import { join, resolve } from 'node:path'
import { serve } from '@hono/node-server'
import { asId } from '@core/contracts'
import type {
  AppConfig,
  Clock,
  CoreModules,
  EngineDeps,
  EventStore,
  HttpApp,
  HttpDeps,
  IdGenerator,
  LiveDirectory,
  LiveInspectionService,
  LiveSessionSink,
  Logger,
  Redactor,
  ReservationId,
  SimDeps,
} from '@core/contracts'
import { stateApi } from '@core/state'
import { playbookApi } from '@core/playbook'
import { policyApi } from '@core/policy'
import { decisionApi } from '@core/decision'
import { reconcilerApi } from '@core/reconciler'
import { visibilityApi } from '@core/visibility'
import { signalsApi } from '@core/signals'
import { knowledgeApi } from '@core/knowledge'
import { proactiveApi } from '@core/proactive'
import { seedPlaybooks, seedPolicyRules, seedReference } from '@data/seed'
import { applyDemoPhones, createDirectory, summarizeDemoPhones } from '@server/directory'
import { fixtureVerifyHandset } from './directory/verify-handset'
import {
  createLogger,
  createPseudonymizer,
  createRateLimiter,
  createRedactor,
  createSecretResolver,
  createTokenService,
  createUploadValidator,
} from '@server/security'
import { createFsMediaStore, createSqliteEventStore, createVerificationRequestStore } from '@server/store'
import { createEngine, createIdGenerator, createLiveSink, createRetentionSweep, createSettableClock, DEFAULT_RETENTION_DAYS, systemClock } from '@server/engine'
import type { EngineHandle, ResettableClock } from '@server/engine'
import { createSimRoutes, importSnapshot } from '@server/sim'
import { createGuestVoiceRoutes } from '@server/voice'
import { createClickHouseEventStore } from '@adapters/clickhouse'
import type { VonageVideoRoom } from '@adapters/vonage-video'
import { createApp, guestLinks, LIVE_SOCKET_PATH, reservationsWithOpenCases } from '@server/http'
import { loadConfigWithReport } from './config'
import { selectAdapters, type Adapters } from './http/wiring/adapters'
import { LIVE_BASE, LIVE_ROOM_AUDIO_PATH, liveAssetsApp, liveLogger, liveOrigins, livePageCsp, type LiveAssets } from './http/wiring/live'
import { mockOutbox } from './http/wiring/outbox'

const TICK_MS = 30_000
/** Shared token bucket: generous for a single-page app, tight for login and uploads (see COST in http/guards). */
const RATE = { capacity: 300, refillPerSecond: 5 }

function loadDotEnv(): void {
  try {
    process.loadEnvFile('.env')
  } catch {
    // No .env file: the environment alone configures the server.
  }
}

function coreModules(): CoreModules {
  return {
    state: stateApi,
    playbook: playbookApi,
    policy: policyApi,
    decision: decisionApi,
    reconciler: reconcilerApi,
    visibility: visibilityApi,
    signals: signalsApi,
    knowledge: knowledgeApi,
    proactive: proactiveApi,
  }
}

function eventStore(config: AppConfig, generatedAppSecret: boolean, ids: IdGenerator, logger: Logger): EventStore {
  const wantsClickHouse = process.env.CLICKHOUSE_EVENT_STORE?.trim() === '1'
  if (wantsClickHouse && config.clickhouse && !generatedAppSecret) {
    // A key of its own, derived from the app secret, so that the payload key is not reused elsewhere.
    const payloadKey = createHmac('sha256', config.secrets.app).update('clickhouse-payload:v1').digest('hex')
    logger.info('start.event_store', { store: 'clickhouse' })
    return createClickHouseEventStore(config.clickhouse, { logger, ids, payloadKey })
  }
  if (wantsClickHouse) logger.warn('start.event_store_fallback', { reason: config.clickhouse ? 'app_secret_generated' : 'clickhouse_not_configured' })
  logger.info('start.event_store', { store: 'sqlite' })
  return createSqliteEventStore({ path: join(config.dataDir, 'events.sqlite'), ids })
}

function logAdapters(adapters: Adapters, logger: Logger): void {
  for (const choice of adapters.report) logger.info('start.adapter', { port: choice.port, adapter: choice.adapter, real: choice.real })
}

/** The live package (live/src), typed through its own entry point. Imported only when the feature is on. */
type LivePackage = typeof import('../../live/src/index.ts')

interface LiveSetup {
  module: LivePackage
  service: LiveInspectionService
  assets: LiveAssets
  room?: VonageVideoRoom
  /** Days after resolution until a case's media is deleted; the live consent text names the same number. */
  retentionDays: number
}

async function videoRoom(logger: Logger): Promise<VonageVideoRoom | undefined> {
  if (process.env.LIVE_ROOM?.trim() !== 'vonage') return undefined
  try {
    const { createVonageVideoRoom, vonageVideoOptionsFromEnv } = await import('@adapters/vonage-video')
    const options = vonageVideoOptionsFromEnv(process.env)
    if (options === undefined) {
      logger.warn('start.live_room_unavailable', { reason: 'vonage_video_not_configured' })
      return undefined
    }
    return createVonageVideoRoom({ ...options, logger: { info: (message) => logger.info(`room: ${message}`), warn: (message) => logger.warn(`room: ${message}`) } })
  } catch (error) {
    logger.warn('start.live_room_unavailable', { reason: error instanceof Error ? error.name : 'unknown' })
    return undefined
  }
}

async function liveSetup(input: { config: AppConfig; logger: Logger; sink: LiveSessionSink }): Promise<LiveSetup | undefined> {
  if (!input.config.features.liveInspection) return undefined
  const module: LivePackage = await import('../../live/src/index.ts')
  const room = await videoRoom(input.logger)
  const logger = liveLogger(input.logger)
  const liveConfig = module.configFromEnv(process.env)
  const service = module.createLiveInspection({ sink: input.sink, config: liveConfig, logger, ...(room === undefined ? {} : { room }) })
  // The consent page names what the session really does: continuous room recording only when it is switched on,
  // and the retention period the session was configured with.
  // A continuous room recording is only named when a room exists to record it.
  const recordRoom = room !== undefined && liveConfig.recordRoom
  const retentionDays = liveConfig.retentionDays
  const assets = module.createLiveAssets({ vonageJoiner: room !== undefined, recordRoom, retentionDays, logger })
  input.logger.info('start.live', { room: room === undefined ? 'none' : 'vonage', recordRoom, retentionDays })
  return room === undefined ? { module, service, assets, retentionDays } : { module, service, assets, room, retentionDays }
}

interface Runtime {
  config: AppConfig
  logger: Logger
  directory: LiveDirectory
  clock: Clock
  settable?: ResettableClock
  engine: EngineHandle
  store: EventStore
  adapters: Adapters
  redactor: Redactor
  httpDeps: Omit<HttpDeps, 'mount'>
  simDeps?: SimDeps
  live?: LiveSetup
}

async function build(): Promise<Runtime & { generated: string[] }> {
  const { config, generated } = loadConfigWithReport(process.env)
  const logger = createLogger({ level: 'info' })
  for (const name of generated) logger.info('start.secret_generated', { name })

  const reference = applyDemoPhones(seedReference, process.env)
  const phones = summarizeDemoPhones(seedReference, process.env)
  logger.info('start.demo_phones', { guestPhone: phones.guestPhoneApplied, contractors: phones.contractorIds.length, ignored: phones.ignored.length })
  const directory = createDirectory(reference)
  const settable = config.demoMode ? createSettableClock(new Date(directory.snapshotAt()), { logger }) : undefined
  const clock: Clock = settable ?? systemClock
  const ids = createIdGenerator()

  mkdirSync(resolve(config.dataDir), { recursive: true })
  const store = eventStore(config, generated.includes('APP_SECRET'), ids, logger)
  const media = createFsMediaStore({ dir: join(config.dataDir, 'media'), ids, clock })
  const verificationRequests = createVerificationRequestStore()

  const secrets = createSecretResolver(reference.secrets)
  const redactor = createRedactor({ directory, secrets })
  // Sessions, links and rate limits run on real time, so that a jump of the replayer's clock neither logs staff
  // out nor refills or drains a bucket.
  const tokens = createTokenService({ appSecret: config.secrets.app, staffPasscode: config.secrets.staffPasscode, clock: systemClock, directory })
  const rateLimiter = createRateLimiter({ ...RATE, clock: systemClock })
  const policyRules = policyApi.parseRules(seedPolicyRules)
  const uploadValidator = createUploadValidator({ maxUploadBytes: policyRules.media.maxUploadBytes })
  const playbooks = playbookApi.parse(seedPlaybooks)
  const core = coreModules()

  const adapters = selectAdapters(config, { logger, clock })
  logAdapters(adapters, logger)
  // Main currently imports Arbio's fictional seed. Real Verify must never use a seed phone or
  // the demo override shared by several guests. Bind a separate handset to one stay on wall time.
  const liveVerify = !!(config.vonageVerify ?? config.vonage)
  const handset = liveVerify && config.demoMode
    ? fixtureVerifyHandset(directory, process.env.PILOT_VERIFY_TEST_PHONE?.trim(), process.env.PILOT_VERIFY_TEST_RESERVATION?.trim(),
      systemClock.now, seedReference.guests)
    : undefined
  logger.info('start.verify_fixture', { bound: !!handset, reservationId: handset?.reservationId })

  let engine: EngineHandle | undefined
  const sink = createLiveSink({ media, uploadValidator, logger, host: () => engine })
  const live = await liveSetup({ config, logger, sink })

  const engineDeps: EngineDeps = {
    store,
    media,
    verificationRequests,
    verificationRecipient: (id: ReservationId) => handset?.recipient(id),
    directory,
    playbooks,
    policyRules,
    clock,
    ids,
    core,
    models: { perception: adapters.perception, decision: adapters.decision, speechToText: adapters.speechToText, textToSpeech: adapters.textToSpeech },
    channels: { contractor: adapters.contractor, verification: adapters.verification },
    sinks: { analytics: adapters.analyticsSink, tickets: adapters.tickets },
    security: { redactor, secrets, pseudonymizer: createPseudonymizer(config.secrets.pseudonym), uploadValidator, tokens },
    extensions: {
      ...(live === undefined ? {} : { live: live.service }),
      ...(adapters.lookup === undefined ? {} : { lookup: adapters.lookup }),
      ...(adapters.authenticity === undefined ? {} : { authenticity: adapters.authenticity }),
    },
    logger,
    config: { publicBaseUrl: config.publicBaseUrl, features: config.features, demoMode: config.demoMode },
  }
  const created = createEngine(engineDeps)
  engine = created

  const httpDeps: Omit<HttpDeps, 'mount'> = {
    engine: created,
    core: { visibility: core.visibility, knowledge: core.knowledge },
    directory,
    playbooks,
    policyRules,
    clock,
    ids,
    media,
    tokens,
    rateLimiter,
    uploadValidator,
    contractorChannel: adapters.contractor,
    analytics: adapters.analytics,
    staff: reference.staff,
    logger,
    config,
  }

  const runtime: Runtime & { generated: string[] } = { config, logger, directory, clock, engine: created, store, adapters, redactor, httpDeps, generated }
  if (settable !== undefined) {
    runtime.settable = settable
    runtime.simDeps = simDepsOf({ engine: created, directory, clock: settable, core, adapters, redactor, logger, store, media, verificationRequests })
  }
  if (live !== undefined) runtime.live = live
  return runtime
}

function simDepsOf(input: {
  engine: EngineHandle
  directory: LiveDirectory
  clock: ResettableClock
  core: CoreModules
  adapters: Adapters
  redactor: Redactor
  logger: Logger
  store: EventStore
  media: ReturnType<typeof createFsMediaStore>
  verificationRequests: ReturnType<typeof createVerificationRequestStore>
}): SimDeps {
  const { engine, directory, clock, adapters } = input
  return {
    engine,
    directory,
    clock,
    core: input.core,
    contractorChannel: adapters.replayChannel,
    outbox: () => mockOutbox(adapters.replayChannel, directory, input.redactor, 'address'),
    async reset(now?: Date) {
      await input.store.clear()
      await input.media.clear()
      input.verificationRequests.clearAll()
      adapters.replayChannel.clear()
      directory.reset()
      clock.reset(now ?? new Date(directory.snapshotAt()))
      await engine.reset()
      input.logger.info('demo.reset', { at: clock.now().toISOString() })
    },
    logger: input.logger,
  }
}

function demoHelpers(runtime: Runtime, simDeps: SimDeps): NonNullable<HttpDeps['demo']> {
  return {
    async reset() {
      await simDeps.reset()
      const imported = await importSnapshot(simDeps)
      runtime.logger.info('demo.snapshot_imported', imported)
    },
    outbox: () => mockOutbox(runtime.adapters.replayChannel, runtime.directory, runtime.redactor, 'id'),
    simulateContractorMessage: (message) => runtime.engine.handleContractorMessages([message]),
  }
}

/**
 * Routes of the guest voice and call handover teams, with the engine's redactor. createGuestVoiceRoutes already
 * contains createVoiceCallRoutes; mounting that again would split the call state in two.
 */
function voiceMounts(runtime: Runtime): { path: string; app: HttpApp }[] {
  const voice = createGuestVoiceRoutes(runtime.httpDeps, runtime.redactor)
  return [
    '/api/g/:token/cases/:caseId/messages/:messageId/speech',
    '/api/g/:token/cases/:caseId/call',
    '/api/staff/cases/:caseId/call',
  ].map((path) => ({ path, app: voice }))
}

function mounts(runtime: Runtime): { path: string; app: HttpApp }[] {
  const list: { path: string; app: HttpApp }[] = []
  if (runtime.simDeps !== undefined) list.push({ path: '/api/dev/sim', app: createSimRoutes(runtime.simDeps) })
  try {
    list.push(...voiceMounts(runtime))
  } catch (error) {
    runtime.logger.warn('start.voice_routes_unavailable', { reason: error instanceof Error ? error.name : 'unknown' })
  }
  if (runtime.live !== undefined) {
    const csp = livePageCsp(runtime.config.publicBaseUrl, runtime.live.room !== undefined)
    list.push({ path: LIVE_BASE, app: liveAssetsApp(runtime.live.assets, csp) })
  }
  return list
}

function printDemoBanner(runtime: Runtime, generated: string[]): void {
  const { config } = runtime
  const openCases = reservationsWithOpenCases(runtime.engine.world())
  const links = guestLinks({ directory: runtime.directory, tokens: runtime.httpDeps.tokens, publicBaseUrl: config.publicBaseUrl, openCases })
  const lines = [
    '',
    'Arbio case engine, demo mode',
    `  Back office: ${links.staffUrl}`,
    generated.includes('STAFF_PASSCODE') ? `  Staff passcode (generated for this run): ${config.secrets.staffPasscode}` : '  Staff passcode: as set in STAFF_PASSCODE',
    `  Snapshot time: ${runtime.directory.snapshotAt()}`,
    '  Guest links (* = open case):',
    ...links.links.slice(0, 20).map((link) => `   ${openCases.has(asId<ReservationId>(link.reservationId)) ? '*' : ' '} ${link.guestName}, ${link.unitLabel} (${link.buildingName}): ${link.url}`),
    ...(links.links.length > 20 ? [`    ... and ${links.links.length - 20} more at ${config.publicBaseUrl}/api/dev/links`] : []),
    `  Day replayer: point sim/ at ${config.publicBaseUrl} (endpoints under /api/dev/sim)`,
    '',
  ]
  process.stdout.write(`${lines.join('\n')}\n`)
}

async function main(): Promise<void> {
  loadDotEnv()
  const runtime = await build()
  const { config, logger, engine } = runtime
  await engine.start()

  if (runtime.simDeps !== undefined && (await runtime.store.lastSeq()) === 0) {
    const imported = await importSnapshot(runtime.simDeps)
    logger.info('start.snapshot_imported', imported)
  }

  const httpDeps: HttpDeps = {
    ...runtime.httpDeps,
    mount: mounts(runtime),
    ...(runtime.simDeps === undefined ? {} : { demo: demoHelpers(runtime, runtime.simDeps) }),
  }
  const app = createApp(httpDeps)
  const server = serve({ fetch: app.fetch, port: config.port }, (info) => logger.info('start.listening', { port: info.port }))

  if (runtime.live !== undefined && server instanceof Server) {
    const live = runtime.live
    live.module.attachLiveWebSocket(server, live.service, { path: LIVE_SOCKET_PATH, allowedOrigins: liveOrigins(config.publicBaseUrl, config.port, config.demoMode), logger: liveLogger(logger) })
    if (live.room !== undefined) live.module.attachRoomAudioWebSocket(server, live.room, { path: LIVE_ROOM_AUDIO_PATH })
  }

  // Media of resolved cases is deleted after the retention period the live consent text promises.
  const retention = createRetentionSweep({ media: runtime.httpDeps.media, clock: runtime.clock, logger, retentionDays: runtime.live?.retentionDays ?? DEFAULT_RETENTION_DAYS })
  const ticker = setInterval(() => {
    engine
      .tick()
      .then(() => retention.run(engine.world()))
      .catch((error: unknown) => logger.error('engine.tick_failed', { error: error instanceof Error ? error.name : 'unknown' }))
  }, TICK_MS)

  let stopping = false
  const stop = async (signal: string): Promise<void> => {
    if (stopping) return
    stopping = true
    logger.info('stop', { signal })
    clearInterval(ticker)
    server.close()
    try {
      await engine.stop()
      await runtime.live?.room?.closeAll()
      await runtime.adapters.analyticsSink.close()
      await runtime.store.close?.()
    } catch (error) {
      logger.error('stop.failed', { error: error instanceof Error ? error.name : 'unknown' })
    }
    process.exit(0)
  }
  process.on('SIGINT', () => void stop('SIGINT'))
  process.on('SIGTERM', () => void stop('SIGTERM'))

  if (config.demoMode) printDemoBanner(runtime, runtime.generated)
}

main().catch((error: unknown) => {
  process.stderr.write(`The server could not start: ${error instanceof Error ? error.message : 'unknown error'}\n`)
  process.exit(1)
})
