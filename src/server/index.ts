import { encodeWav } from '../adapters/gradium/audio'
import { canExecuteLocally, localSpeechReady } from '../adapters/gradium/local-stt'
import { guestReviewPhoto } from './crew/guest-review-photo'
import { createCrewVisitAnalysis } from './crew/visit-analysis'
import { localFrameScreen } from './pilot/realtime-privacy'
import { checkArrivalDeadlines } from './crew/arrival'
import { createCasePhoneHandoff, phoneConfigFromEnv } from './phone-handoff'
import { createContactCalls } from './contact-calls'
import { configuredContacts, createContactTransport } from './contact-calls/provider'
import { openWhatsApp } from './whatsapp'
import { openBrowserVideo } from './http/browser-video'
import { metaConfig, metaWebhookPath } from './meta-whatsapp/graph'
import type { openMetaWhatsApp } from './meta-whatsapp'
import { deskWhatsAppConfig } from './whatsapp/provider'
import { openGuestLinks } from './security/guest-links'
import { inactiveRetentionDays } from './engine/retention'
import { demoResetJournal } from './demo-reset'
import { openWifiMonitoring, wifiReadingPath, wifiStateDir } from './wifi/monitoring'
import { wifiPublicLookup } from './wifi/public-reports'
import { configuredWifiProbe } from './wifi/probe'
import { ticketDraftMount } from './ticketing/call-draft'
import { localVoiceEmotion, recognizeVoiceEmotion } from '@adapters/voice-emotion'
/**
 * Composition root: the executable entry point (npm start). Wires the modules exactly as the manifest in
 * src/core/contracts/modules.ts names them, starts the engine and serves HTTP.
 *
 * Order matters in four places: the live sink is created before the engine (the live service is one of the
 * engine's deps, the sink finds the engine later); the snapshot is imported only on an empty log in demo mode;
 * WebSockets are attached once the HTTP server exists, behind the upgrade guard; and on stop the live sessions
 * end before the engine does, so that their results still reach the case.
 */
import { createHmac } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { Server } from 'node:http'
import { join, resolve } from 'node:path'
import { serve } from '@hono/node-server'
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
import { coreModules } from './engine/core-modules'
import { playbookApi } from '@core/playbook'
import { policyApi } from '@core/policy'
import { loadArbioSnapshot } from '@data/arbio'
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
import { cleaningBaselines } from './directory/cleaning-baselines'
import { createEngine, createIdGenerator, createLiveSink, createRetentionSweep, createSettableClock, DEFAULT_RETENTION_DAYS, systemClock } from '@server/engine'
import type { EngineHandle, ResettableClock } from '@server/engine'
import { ticketArtworkMount } from './ticket-artwork/routes'
import { createSimRoutes, importSnapshot } from '@server/sim'
import { createGuestVoiceRoutes } from '@server/voice'
import { createStaffVoiceNavRoutes } from './staff-voice-nav/routes'
import { createStaffVoiceTotpVerifier, decodeStaffVoiceTotpSecret } from './staff-voice-nav/totp'
import { clickHouseStreamKey, createClickHouseEventStore } from '@adapters/clickhouse'
import { checkpointPathForStream } from '@adapters/clickhouse/checkpoint'
import type { VonageVideoRoom } from '@adapters/vonage-video'
import { createApp, guestLinks, LIVE_SOCKET_PATH, reservationsWithOpenCases } from '@server/http'
import { loadConfigWithReport } from './config'
import { guardUpgrades } from './http/upgrade-guard'
import { selectAdapters, type Adapters } from './http/wiring/adapters'
import { bannerMode, demoBanner } from './http/wiring/banner'
import { listenHost } from './http/wiring/listen'
import { LIVE_BASE, LIVE_ROOM_AUDIO_PATH, liveAssetsApp, liveLogger, liveOrigins, livePageCsp, type LiveAssets } from './http/wiring/live'
import { mockOutbox } from './http/wiring/outbox'
import { keepServing } from './http/wiring/process-guard'
import { stopEngineAfterLive } from './http/wiring/shutdown'
import { deskCallsPresent } from './voice-handover/room'
import { relayCallsPresent } from './phone-handoff/audio-relay'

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


function eventStore(config: AppConfig, generatedAppSecret: boolean, ids: IdGenerator, logger: Logger): EventStore {
  const wantsClickHouse = process.env.CLICKHOUSE_EVENT_STORE?.trim() === '1'
  if (wantsClickHouse && config.clickhouse && !generatedAppSecret) {
    // A key of its own, derived from the app secret, so that the payload key is not reused elsewhere.
    const payloadKey = createHmac('sha256', config.secrets.app).update('clickhouse-payload:v1').digest('hex')
    logger.info('start.event_store', { store: 'clickhouse' })
    return createClickHouseEventStore(config.clickhouse, { logger, ids, payloadKey }, {
      checkpointPath: checkpointPathForStream(config.dataDir, clickHouseStreamKey(config.clickhouse)),
    })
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
  nativeVoice?: LiveInspectionService
  geminiCaller: boolean
  module: LivePackage
  /** The package's own type: besides the contract's methods it has close(), which a stop needs. */
  service: LiveInspectionService & { close(): Promise<void> }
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
  const liveConfig = { ...module.configFromEnv(process.env), localWhisper: input.config.localWhisper }
  if (process.env.ARBIO_TICKET_DESK==='1' && !liveConfig.realtime && (liveConfig.brain!=='gemini' || liveConfig.voice!=='gradium')) {
    input.config.features.liveInspection=false
    input.logger.warn('start.live_unavailable',{reason:'visual_model_or_voice_unconfigured'})
    return undefined
  }
  const room = await videoRoom(input.logger)
  const logger = liveLogger(input.logger)
  const service = module.createLiveInspection({ sink: input.sink, config: liveConfig, logger,
    recognizeEmotion: liveConfig.localWhisper ? (pcm, language) => recognizeVoiceEmotion(encodeWav(pcm, 16_000), localVoiceEmotion, language) : undefined,
    ...(room === undefined ? {} : { room }) })
  // The consent page names what the session really does: continuous room recording only when it is switched on,
  // and the retention period the session was configured with.
  // A continuous room recording is only named when a room exists to record it.
  const recordRoom = room !== undefined && liveConfig.recordRoom
  const retentionDays = liveConfig.retentionDays
  const assets = module.createLiveAssets({ geminiLive: !!liveConfig.realtime,
    localSpeechUnavailable: liveConfig.brain !== 'mock' && !liveConfig.localWhisper, vonageJoiner: room !== undefined, recordRoom, retentionDays, logger })
  input.logger.info('start.live', { room: room === undefined ? 'none' : 'vonage', recordRoom, retentionDays })
  return { module, service, assets, retentionDays, ...(room && {room}),
    ...(liveConfig.realtime && liveConfig.localWhisper && liveConfig.gradium && { nativeVoice: service }), geminiCaller:!!liveConfig.realtime && !room }
}

interface Runtime {
  contactCalls: ReturnType<typeof createContactCalls>
  phone?: ReturnType<typeof createCasePhoneHandoff>
  whatsapp?: ReturnType<typeof openWhatsApp>
  metaWhatsApp?: ReturnType<typeof openMetaWhatsApp>
  browserVideo?: ReturnType<typeof openBrowserVideo>
  guestLinks: ReturnType<typeof openGuestLinks>
  wifi: ReturnType<typeof openWifiMonitoring>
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
  simDeps?: SimDeps & { recoverReset(): Promise<void> }
  live?: LiveSetup
}

async function build(): Promise<Runtime & { generated: string[] }> {
  const { config, generated } = loadConfigWithReport(process.env)
  const remoteEvents = !!config.clickhouse && process.env.CLICKHOUSE_EVENT_STORE?.trim() === '1' && !generated.includes('APP_SECRET')
  const target = JSON.stringify([config.clickhouse && clickHouseStreamKey(config.clickhouse), remoteEvents ? 'clickhouse' : 'sqlite'])
  const journal = demoResetJournal(join(config.dataDir, 'demo-reset.sqlite'), target)
  if (!config.demoMode && journal.pending())
    throw Error('Complete the pending simulation reset in its original configuration before startup')
  const logger = createLogger({ level: 'info' })
  for (const name of generated) logger.info('start.secret_generated', { name })

  const packDir = process.env.ARBIO_PACK_DIR?.trim()
  const source = packDir ? loadArbioSnapshot(packDir) : seedReference
  const catalog = await cleaningBaselines(config.demoMode ? applyDemoPhones(source, process.env) : source, process.env.ARBIO_CLEANING_REFERENCE_DIR?.trim())
  const reference = catalog.reference
  if (config.demoMode) {
    const phones = summarizeDemoPhones(source, process.env)
    logger.info('start.demo_phones', { guestPhone: phones.guestPhoneApplied, contractors: phones.contractorIds.length, ignored: phones.ignored.length })
  }
  const directory = createDirectory(reference)
  const settable = config.demoMode ? createSettableClock(new Date(directory.snapshotAt()), { logger }) : undefined
  const clock: Clock = settable ?? systemClock
  const ids = createIdGenerator()

  mkdirSync(resolve(config.dataDir), { recursive: true, mode: 0o700 })
  const store = eventStore(config, generated.includes('APP_SECRET'), ids, logger)
  const media = createFsMediaStore({ dir: join(config.dataDir, 'media'), ids, clock })
  await catalog.install(media)
  const verificationRequests = createVerificationRequestStore()

  const secrets = createSecretResolver(reference.secrets)
  const redactor = createRedactor({ directory, secrets })
  // Sessions, links and rate limits run on real time, so that a jump of the replayer's clock neither logs staff
  // out nor refills or drains a bucket.
  const guestLinks = openGuestLinks(join(config.dataDir,'guest-links.sqlite'),config.secrets.app)
  const tokens = createTokenService({ guestLinks, appSecret: config.secrets.app, staffPasscode: config.secrets.staffPasscode, clock: systemClock, directory })
  const rateLimiter = createRateLimiter({ ...RATE, clock: systemClock })
  const policyRules = policyApi.parseRules(seedPolicyRules)
  const uploadValidator = createUploadValidator({ maxUploadBytes: policyRules.media.maxUploadBytes })
  const playbooks = playbookApi.parse(seedPlaybooks)
  const core = coreModules()

  if (!localSpeechReady(config.localWhisper)) {
    logger.warn('start.local_speech_unavailable', { reason: config.localWhisper ? 'model_or_cli_unusable' : 'model_unconfigured' })
    config.localWhisper = undefined
  }
  const localSpeechAvailable = config.localWhisper !== undefined && canExecuteLocally('ffmpeg')
  if (config.localWhisper && !localSpeechAvailable) logger.warn('start.local_recorded_speech_unavailable', { reason: 'ffmpeg_unusable' })
  const adapters = selectAdapters(config, { logger, clock },{ ticketDesk:!config.demoMode && process.env.ARBIO_TICKET_DESK === '1' })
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
  const sink = createLiveSink({
    media, uploadValidator, logger, host: () => engine,
    cleaningComparison: { directory, clock, redactor, perception: adapters.perception,
      beforeWork: (c, area, world) => engine && guestReviewPhoto({engine, directory, clock}, c, area, world),
      screenFrame: localFrameScreen(process.env.PILOT_VISION_GUARD_BIN?.trim() || resolve('var/pilot-realtime-vision')),
    },
  })
  const live = await liveSetup({ config, logger, sink })

  const wifi = openWifiMonitoring(wifiStateDir(),configuredWifiProbe(process.env.WIFI_PROBES))
  const realLookup = adapters.report.some(choice => choice.port === 'lookup' && choice.real) ? adapters.lookup : undefined
  const engineDeps: EngineDeps = {
    store,
    media,
    verificationRequests,
    ...(liveVerify ? { verificationRecipient: (id: ReservationId) => handset?.recipient(id) } : {}),
    directory,
    playbooks,
    policyRules,
    clock,
    ids,
    core,
    models: {
      perception: adapters.perception,
      decision: adapters.decision,
      speechToText: adapters.speechToText,
      localSpeechToText: localSpeechAvailable ? adapters.localSpeechToText : undefined,
      textToSpeech: adapters.textToSpeech,
      voiceEmotion: localSpeechAvailable ? localVoiceEmotion : undefined,
    },
    channels: { contractor: adapters.contractor, verification: adapters.verification },
    sinks: { analytics: adapters.analyticsSink },
    security: { redactor, secrets, pseudonymizer: createPseudonymizer(config.secrets.pseudonym), uploadValidator, tokens },
    extensions: {
      wifiProbe:wifi.probe,
      // Off unless WIFI_PUBLIC_LOOKUP=1: the look-up asks outside news sources and is not needed for the diagnosis.
      wifiPublicReports:wifiPublicLookup(process.env, realLookup),
      ...(live === undefined ? {} : { live: live.service }),
      ...(adapters.lookup === undefined ? {} : { lookup: adapters.lookup, lookupSimulated: adapters.report.some(choice => choice.port === 'lookup' && !choice.real) }),
      ...(adapters.authenticity === undefined ? {} : { authenticity: adapters.authenticity }),
    },
    logger,
    config: { publicBaseUrl: config.publicBaseUrl, features: config.features, demoMode: config.demoMode, ...(config.guestHelpPhone ? {guestHelpPhone:config.guestHelpPhone} : {}) },
  }
  const created = createEngine(engineDeps)
  engine = created

  const httpDeps: Omit<HttpDeps, 'mount'> = {
    redactor, secrets, localSpeechAvailable,
    crewVisitAnalysis: createCrewVisitAnalysis(process.env.CREW_REPAIR_VISUAL_ENABLED !== '0' ? config.gemini : undefined,
      {logger,clock},localFrameScreen(process.env.PILOT_VISION_GUARD_BIN?.trim() || resolve('var/pilot-realtime-vision')),
      config.localWhisper || config.gradium ? adapters.speechToText : undefined),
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

  const wa = deskWhatsAppConfig(process.env, logger)
  const meta = metaConfig(process.env)
  const native = wa?.nativeCalling && wa.privateKeyPath ? { ...wa.nativeCalling, privateKeyPath:wa.privateKeyPath } : undefined
  const contactCalls = createContactCalls(httpDeps, join(config.dataDir, 'contact-calls.sqlite'),
    input => adapters.perception.interpretExternalMessage(input),
    native ? {config:native, transport:createContactTransport(native,logger), numbers:configuredContacts(process.env.ARBIO_WHATSAPP_CONTACT_PHONES,logger)} : undefined)
  const runtime: Runtime & { generated: string[] } = { contactCalls, guestLinks, wifi, config, logger, directory, clock, engine: created, store, adapters, redactor, httpDeps, generated }
  if (wa || meta) {
    runtime.phone = createCasePhoneHandoff({deps:httpDeps,directory:config.dataDir,config:phoneConfigFromEnv(process.env),
      deskIntake: process.env.ARBIO_SERVICE_CALL_TICKETS === 'desk',
      operatorFiling: wa?.operatorFiling ?? process.env.ARBIO_WHATSAPP_CALL_TICKETS !== 'automatic',
      nativeLive: live?.nativeVoice,
      nativeCalling: wa?.nativeCalling, agentCalling: live?.geminiCaller === true,
      cloudBridge: meta && {
        busy: id => runtime.metaWhatsApp?.busy(id) === true,
        active: ref => runtime.metaWhatsApp?.staffActive(ref) === true,
        status: id => runtime.metaWhatsApp?.status(id),
        sender: id => runtime.metaWhatsApp?.senderForCase(id),
      },
      resolveWhatsAppCase: phone => runtime.whatsapp?.caseForIncomingCall(phone),
      resolveVideoSender: caseId => runtime.whatsapp?.videoSender(caseId),
      resolveSender:(caseId:import('@core/contracts').CaseId) => runtime.whatsapp?.senderForCase(caseId)})
    httpDeps.phoneTicketFiling = runtime.phone.ticketFiling
    httpDeps.phoneCallsWaiting = runtime.phone.callsWaiting
  }
  // "Team anrufen" from the guest page: a desk call with the guest connected appears in the "Anrufe" folder.
  httpDeps.deskCallsWaiting = () => [...deskCallsPresent(), ...relayCallsPresent()].map(call => ({
    caseId: call.caseId as import('@core/contracts').CaseId, kind: 'browser' as const,
    state: call.staff ? 'connected' as const : 'waiting' as const, since: new Date(call.since).toISOString() as import('@core/contracts').IsoTime,
  }))
  if (wa && runtime.phone) {
    runtime.whatsapp = openWhatsApp(httpDeps,store,wa,{browserAssistant:!!live?.nativeVoice,onContactPermission:contactCalls.receivePermission,phone:runtime.phone.invite,phoneControls:runtime.phone,videoTeamAudio:runtime.phone.openVideoAudio,agentRooms:live?.geminiCaller?runtime.phone.agentRooms:undefined,crewInterpret:input=>adapters.perception.interpretContractorMessage(input),crewSpeechToText:config.localWhisper || config.gradium ? adapters.speechToText : undefined})
  }
  if (live?.nativeVoice) {
    runtime.browserVideo = openBrowserVideo(httpDeps, join(config.dataDir, 'browser-video-invites.sqlite'), guestLinks.find, runtime.phone?.openVideoAudio)
    httpDeps.guestBrowserVideo = runtime.browserVideo.issue
  }
  if (runtime.whatsapp) httpDeps.guestWhatsApp = runtime.whatsapp.guestWhatsApp
  if (meta && runtime.phone) {
    if (!live?.nativeVoice || !config.localWhisper || !config.gradium)
      throw new Error('Meta WhatsApp calling needs live Gemini, local whisper.cpp and Gradium announcements')
    const { openMetaWhatsApp } = await import('./meta-whatsapp')
    const { createMetaPrompts } = await import('./meta-whatsapp/consent')
    const { createLocalSpeechToText, createGradiumTextToSpeech } = await import('@adapters/gradium')
    runtime.metaWhatsApp = openMetaWhatsApp(httpDeps, store, meta, {
      live: live.nativeVoice, local: createLocalSpeechToText(config.localWhisper, {logger, clock}),
      prompt: createMetaPrompts(createGradiumTextToSpeech(config.gradium, {logger, clock})),
      human: runtime.phone.startCloudHuman, busy: runtime.phone.cloudCaseBusy, revokeNotes:runtime.phone.revokeCloudNotes,
    })
    const primary = runtime.metaWhatsApp.guestWhatsApp, vonage = httpDeps.guestWhatsApp
    httpDeps.guestWhatsApp = {
      available: stay => primary.available(stay) || vonage?.available(stay) === true,
      invite: stay => primary.invite(stay) ?? vonage?.invite(stay),
      pendingCallback: vonage?.pendingCallback,
      videoEntry: vonage?.videoEntry,
    }
  }
  if (settable !== undefined) {
    runtime.settable = settable
    runtime.simDeps = simDepsOf({ journal, engine: created, directory, clock: settable, core, adapters, redactor, logger, store, media, verificationRequests, restoreReferenceMedia: () => catalog.install(media) })
  }
  if (live !== undefined) runtime.live = live
  return runtime
}

function simDepsOf(input: {
  journal: ReturnType<typeof demoResetJournal>
  engine: EngineHandle
  directory: LiveDirectory
  clock: ResettableClock
  core: CoreModules
  adapters: Adapters
  redactor: Redactor
  logger: Logger
  store: EventStore
  media: ReturnType<typeof createFsMediaStore>
  restoreReferenceMedia(): Promise<void>
  verificationRequests: ReturnType<typeof createVerificationRequestStore>
}): SimDeps & { recoverReset(): Promise<void> } {
  const { engine, directory, clock, adapters } = input
  return {
    engine,
    directory,
    clock,
    core: input.core,
    contractorChannel: adapters.replayChannel,
    outbox: () => mockOutbox(adapters.replayChannel, directory, input.redactor, 'address'),
    async recoverReset() {
      const at = input.journal.pending()
      if (at) await this.reset(at)
    },
    async reset(now?: Date) {
      await engine.reset(async () => {
        const at = input.journal.begin(now ?? new Date(directory.snapshotAt()))
        if (!await adapters.analyticsSink.clear()) throw new Error('Could not clear demo analytics')
        await input.store.clear()
        await input.media.clear()
        await input.restoreReferenceMedia()
        input.verificationRequests.clearAll()
        adapters.replayChannel.clear()
        directory.reset()
        clock.reset(at)
      }, input.journal.finish)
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
  const voice = createGuestVoiceRoutes(runtime.httpDeps, runtime.redactor, undefined, runtime.phone?.isNativeBridge)
  return [
    '/api/g/:token/cases/:caseId/messages/:messageId/speech',
    '/api/g/:token/cases/:caseId/call',
    '/api/staff/cases/:caseId/call',
  ].map((path) => ({ path, app: voice }))
}

function mounts(runtime: Runtime, persistArtwork: boolean): { path: string; app: HttpApp }[] {
  const list: { path: string; app: HttpApp }[] = [{path:wifiReadingPath,app:runtime.wifi.app}]
  list.push({path:'/api/staff/contact-calls',app:runtime.contactCalls.app},{path:'/api/contact-calls/provider',app:runtime.contactCalls.app})
  list.push(ticketDraftMount(runtime.httpDeps, runtime.redactor))
  list.push(ticketArtworkMount(runtime.httpDeps, runtime.redactor, persistArtwork))
  if (runtime.phone) list.push({path:'/api/phone',app:runtime.phone.app},{path:'/api/staff/cases/:id/phone',app:runtime.phone.app})
  if (runtime.browserVideo) list.push({ path: '/api/guest-video/browser', app: runtime.browserVideo.app })
  if (runtime.metaWhatsApp) list.push({path:metaWebhookPath,app:runtime.metaWhatsApp.app})
  if (runtime.whatsapp) list.push({path:'/webhooks/whatsapp',app:runtime.whatsapp.app},{path:'/api/staff/whatsapp',app:runtime.whatsapp.app},{path:'/api/guest-video/whatsapp',app:runtime.whatsapp.app})
  if (runtime.simDeps !== undefined) list.push({ path: '/api/dev/sim', app: createSimRoutes(runtime.simDeps) })
  try {
    list.push(...voiceMounts(runtime))
  } catch (error) {
    runtime.logger.warn('start.voice_routes_unavailable', { reason: error instanceof Error ? error.name : 'unknown' })
  }
  const totpSecret = runtime.config.secrets.staffVoiceTotp
  list.push({
    path: '/api/staff/voice-nav',
    app: createStaffVoiceNavRoutes(runtime.httpDeps, runtime.redactor, {
      securityClock: systemClock,
      ...(totpSecret ? { verifySecondFactor: createStaffVoiceTotpVerifier(decodeStaffVoiceTotpSecret(totpSecret), systemClock) } : {}),
    }),
  })
  if (runtime.live !== undefined) {
    const csp = livePageCsp(
      runtime.config.publicBaseUrl,
      runtime.live.room !== undefined,
      liveOrigins(runtime.config.publicBaseUrl, runtime.config.port, runtime.config.demoMode),
    )
    list.push({ path: LIVE_BASE, app: liveAssetsApp(runtime.live.assets, csp) })
  }
  return list
}

/**
 * The demo text for the operator's terminal. Straight to stdout, never through the logger: it contains guest
 * links. What it shows depends on where the output goes (see wiring/banner.ts; DEMO_BANNER=short for a
 * projected terminal).
 */
function printDemoBanner(runtime: Runtime, generated: string[]): void {
  const { config } = runtime
  const openCases = reservationsWithOpenCases(runtime.engine.world())
  const links = guestLinks({ directory: runtime.directory, tokens: runtime.httpDeps.tokens, publicBaseUrl: config.publicBaseUrl, openCases })
  const text = demoBanner({
    mode: bannerMode(process.env.DEMO_BANNER, process.stdout.isTTY === true),
    links,
    openReservations: new Set<string>(openCases),
    snapshotAt: runtime.directory.snapshotAt(),
    port: config.port,
    passcode: { value: config.secrets.staffPasscode, generated: generated.includes('STAFF_PASSCODE') },
  })
  process.stdout.write(text)
}

async function main(): Promise<void> {
  loadDotEnv()
  const runtime = await build()
  const { config, logger, engine } = runtime
  await runtime.simDeps?.recoverReset()
  await engine.start()
  runtime.whatsapp?.start()
  runtime.metaWhatsApp?.start()

  if (runtime.simDeps !== undefined && (await runtime.store.lastSeq()) === 0) {
    const imported = await importSnapshot(runtime.simDeps)
    logger.info('start.snapshot_imported', imported)
  }

  const httpDeps: HttpDeps = {
    ...runtime.httpDeps,
    mount: mounts(runtime, !runtime.generated.includes('APP_SECRET')),
    ...(runtime.simDeps === undefined ? {} : { demo: demoHelpers(runtime, runtime.simDeps) }),
  }
  const repairVisual = httpDeps.crewVisitAnalysis?.video
  const app = createApp(httpDeps, { repairVisual, crewJobLink: runtime.whatsapp?.crewJobLink })
  // Loopback unless HOST says otherwise: the tunnel and the dev proxy connect from this machine, and nothing
  // else should reach the server over plain HTTP.
  const bind = listenHost(process.env.HOST)
  if (bind.ignored) logger.warn('start.host_ignored', { reason: 'not_an_ip_address', listening: bind.hostname })
  let listening = false
  const server = serve({ fetch: app.fetch, port: config.port, hostname: bind.hostname }, (info) => {
    listening = true
    logger.info('start.listening', { port: info.port, host: info.address })
  })
  server.on('error', (error: Error) => {
    if (listening) return logger.error('http.server_error', { error: error.name })
    // The port is taken or the address cannot be bound: that is a failed start, not something to keep serving through.
    process.stderr.write(`The server could not start: ${error.message}\n`)
    process.exit(1)
  })

  if (runtime.live !== undefined && server instanceof Server) {
    const live = runtime.live
    // The live package's listeners sit behind the guard: they see an upgrade request only for their own path
    // and within the client's budget, and whatever they throw is caught (see http/upgrade-guard.ts).
    const reception = runtime.phone?.nativeReception
    const nativeMedia = reception && await import('./phone-handoff/native-media')
    const paths = [LIVE_SOCKET_PATH]
    if (live.room) paths.push(LIVE_ROOM_AUDIO_PATH)
    if (nativeMedia) paths.push(nativeMedia.NATIVE_MEDIA_PATH)
    const sockets = guardUpgrades(server, {
      paths,
      rateLimiter: runtime.httpDeps.rateLimiter,
      logger,
    })
    if (nativeMedia && reception) nativeMedia.attachNativeMedia(sockets, reception.authorize)
    live.module.attachLiveWebSocket(sockets, live.service, { path: LIVE_SOCKET_PATH, allowedOrigins: liveOrigins(config.publicBaseUrl, config.port, config.demoMode), logger: liveLogger(logger) })
    if (live.room !== undefined) live.module.attachRoomAudioWebSocket(sockets, live.room, { path: LIVE_ROOM_AUDIO_PATH })
  }
  // From here on an error nobody catches is logged and the server keeps serving (a failed start still exits).
  keepServing(logger)

  // Media of resolved cases is deleted after the retention period the live consent text promises.
  const retention = createRetentionSweep({ media: runtime.httpDeps.media, clock: runtime.clock, logger, retentionDays: runtime.live?.retentionDays ?? DEFAULT_RETENTION_DAYS,
    withWorld: work => engine.withMediaWriter(work),
    idle: {days:inactiveRetentionDays(process.env.MEDIA_INACTIVE_RETENTION_DAYS), lastEventAt:id=>engine.eventsOfCase(id).at(-1)?.at} })
  const ticker = setInterval(() => {
    engine
      .tick()
      .then(() => checkArrivalDeadlines(runtime.httpDeps))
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
      await runtime.metaWhatsApp?.stop()
      await runtime.whatsapp?.stop()
      await runtime.phone?.close()
      await runtime.contactCalls.close()
      await stopEngineAfterLive({ live: runtime.live?.service, engine, logger })
      await runtime.live?.room?.closeAll()
      await runtime.adapters.analyticsSink.close()
      runtime.browserVideo?.close()
      runtime.guestLinks.close()
      runtime.wifi.close()
      await runtime.store.close?.()
    } catch (error) {
      logger.error('stop.failed', { error: error instanceof Error ? error.name : 'unknown' })
    }
    process.exit(0)
  }
  process.on('SIGINT', () => void stop('SIGINT'))
  process.on('SIGTERM', () => void stop('SIGTERM'))

  if (runtime.simDeps) printDemoBanner(runtime, runtime.generated)
}

main().catch((error: unknown) => {
  process.stderr.write(`The server could not start: ${error instanceof Error ? error.message : 'unknown error'}\n`)
  process.exit(1)
})
