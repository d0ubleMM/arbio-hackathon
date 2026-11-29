import { seedPolicyRules } from '../../../data/seed/policy'
import { policyApi } from '../../core/policy'
import type { PolicyRules } from '../../core/contracts/policy'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { practiceRoutes } from '../practice/routes'
import { getPath } from 'hono/utils/url'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { PILOT_DIRECT_COOKIE, verifyLoginAttestation } from './login-transport'
import { PILOT_MIGRATED_COOKIE, pilotStaffToken } from './staff-cookie'
import { loadPilotReference } from './reference'
import {
  asId,
  type CaseId,
  type PlanId,
  type ReservationId,
  type StaffId,
  type TicketId,
} from '../../core/contracts/ids'
import type { GeminiConfig, GradiumConfig } from '../../core/contracts/config'
import type { CaseState, TicketState, WorldState } from '../../core/contracts/state'
import { createDirectory } from '../directory'
import { createRateLimiter, createRedactor, createSecretResolver, createUploadValidator } from '../security'
import { createFsMediaStore } from '../store'
import { createGuestReplyRoutes } from '../voice'
import { CallConflict, callLifecycle } from '../voice-handover/coordinator'
import { createVoiceCallRoutes } from '../voice-handover/routes'
import { latestReview } from '../voice-handover/proposal'
import { createPilotCases, PilotConflict, shortHeadline } from './cases'
import { createMainYield, mainCaseFor, MainOwnershipError, pilotTicketActor, type MainCaseOwnership } from './main-ownership'
import { createGeminiPerception } from '../../adapters/gemini'
import { routerPhotoReader, type ReadRouterPhoto } from './router-photo'
import { localWifiKey } from './wifi'
import { WIFI_CHECK } from '../../core/wifi'
import type { PilotWifiOptions } from './wifi'
import { legacyHeatingComplaint, pendingHeatingVideo } from './heating'
import { createPilotIntelligence } from './intelligence'
import { createWorkloadService } from './workload-service'
import { WorkloadOperationError } from './workload-operations'
import type { Team } from '../../core/contracts/common'
import { createMediaRetention } from './media-retention'
import { createGeminiRepairVisualReader } from './repair-visual'
import type { FrameScreen } from './realtime-privacy'
import { createRepairRoutes } from './repair-routes'
import { createPilotMediaRoutes } from './media'
import { createPilotInspectionRoutes } from './live'
import { createRealtimeRoutes, type PilotRealtimeOptions } from './realtime-routes'
import { externalTicketIntent, createPilotTicketBridge, type PilotTicketConnector } from './ticket-bridge'
import type { PilotStore } from './store'
import { AppointmentConflict } from './appointments'
import { extractVisitOptions } from './appointment-times'
import { createPilotServiceActions } from './service-actions'
import { createPilotEntryConsent, EntryConsentError } from './entry-consent'
import type { PilotVerifyProvider } from './verify-provider'
import { toPcm24k } from '../../adapters/gradium/guest-audio'
import { transcribeLocally } from '../../adapters/gradium/local-stt'

export interface PilotConfig {
  /** Applied to both service decisions and voucher delivery. */
  policyRules?: PolicyRules
  realtime?: PilotRealtimeOptions
  repairFrameScreen?: FrameScreen
  origin: string
  localPractice?: boolean
  /** Public business contact only. Pilot reservations do not prove ownership of a main WhatsApp case. */
  guestWhatsAppNumber?: string
  /** Public main application origin when the pilot is mounted behind the main proxy. */
  shareBaseUrl?: string
  mainOwnsReservation?: MainCaseOwnership
  store: PilotStore
  readRouterPhoto?: ReadRouterPhoto
  wifi?: PilotWifiOptions
  mediaDir: string
  inactiveMediaRetentionDays?: number
  mediaRetentionDays?: number
  passcode: string
  packDir?: string
  /** Old releases used this subject for every login. It is revoked on upgrade. */
  staffId?: string
  loginProxyKey?: string
  gemini?: GeminiConfig
  speech?: GradiumConfig
  external?: { connector: PilotTicketConnector; webhookToken: string }
  simulateJobs?: boolean
  simulatedDelayMs?: number
  simulatedGuestUpdateMs?: number
  forecastUpdateMinutes?: number
  teamCapacity?: Partial<Record<Team, number>>
  meetingImportToken?: string
  verifyProvider?: PilotVerifyProvider
  ice?: { urls: string[]; secret: string }
}
class GuestAccessError extends Error {
  constructor(readonly status: 401 | 404) { super('Guest access unavailable') }
}
const hash = (s: string) => createHash('sha256').update(s).digest()
const same = (a: string, b: string) => timingSafeEqual(hash(a), hash(b))
const logger = { info() {}, warn() {}, error() {} }
export function pilotOrigin(value: string, setting: 'PILOT_PUBLIC_URL' | 'PILOT_SHARE_BASE_URL') {
  const url = URL.canParse(value) && new URL(value)
  if (!url || url.href !== url.origin + '/' || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) {
    throw new Error('Use a local HTTP origin or a public HTTPS origin for ' + setting)
  }
  return url
}
export function createPilotApp(config: PilotConfig) {
  const store = config.store,
    clock = store.clock
  const url = pilotOrigin(config.origin, 'PILOT_PUBLIC_URL')
  const shared = config.shareBaseUrl ? pilotOrigin(config.shareBaseUrl, 'PILOT_SHARE_BASE_URL') : undefined
  const shareOrigin = shared?.origin ?? url.origin
  const integrated = shareOrigin !== url.origin
  const localCameraPractice = config.localPractice === true && !shared && !config.mainOwnsReservation &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  const practiceGuestPrefix = '/api/local-practice/g/'
  const allowCameraStart = (request: Request) => localCameraPractice && new URL(request.url).pathname.startsWith(practiceGuestPrefix)
  const browserCamera = Boolean(config.realtime?.screenFrame)
  const cameraEntry = localCameraPractice ? { kind: 'practice' as const }
    : browserCamera ? { kind: 'browser' as const }
    : config.guestWhatsAppNumber && /^[1-9]\d{6,14}$/.test(config.guestWhatsAppNumber)
      ? { kind: 'whatsapp' as const, url: 'https://wa.me/' + config.guestWhatsAppNumber }
      : { kind: 'unavailable' as const }
  if (config.loginProxyKey && config.loginProxyKey.length < 32) throw Error('Use at least 32 characters for PILOT_LOGIN_PROXY_KEY')
  store.tokens.revokeStaffSubject(asId<StaffId>(config.staffId ?? 'pilot-operator'))
  if (config.passcode.length < 12) throw new Error('The operator password must be at least 12 characters')
  const { reference, partnerJobs, scopeRedactor, conversationHistory } = loadPilotReference(config.packDir)
  const directory = createDirectory(reference)
  store.bindGuestDirectory(directory)
  const servicePolicyRules = policyApi.parseRules(config.policyRules ?? seedPolicyRules)
  store.configureServiceRecovery({ directory, policyRules: servicePolicyRules })
  const redactor = scopeRedactor(
    createRedactor({ directory, secrets: createSecretResolver(reference.secrets) }),
  )
  const rateLimiter = createRateLimiter({ capacity: 45, refillPerSecond: 1, clock })
  const loginLimit = createRateLimiter({ capacity: 10, refillPerSecond: 1 / 15, clock })
  const media = createFsMediaStore({ dir: config.mediaDir, ids: store.ids, clock })
  const pruneClosedMedia = createMediaRetention(store, media, config.mediaRetentionDays, config.inactiveMediaRetentionDays)
  const perception = config.gemini && createGeminiPerception(config.gemini, { logger, clock })
  const readRouterPhoto = config.readRouterPhoto ?? (perception && routerPhotoReader(perception))
  const repairVisual = config.gemini && config.repairFrameScreen && createGeminiRepairVisualReader(config.gemini, { logger, clock }, config.repairFrameScreen)
  const cases = createPilotCases(
    store,
    { ...directory, conversationHistory },
    redactor,
    createPilotIntelligence({ directory, redactor, logger, config: config.gemini }),
    {...config.wifi,localJobs:!config.external},
  )
  const mainYield = createMainYield(store, config.mainOwnsReservation, directory.snapshotGuestAt)
  async function ownershipUnknown(id?: CaseId) {
    try { await mainYield.refresh(id); return false }
    catch (error) {
      if (error instanceof MainOwnershipError && error.status === 503) return true
      throw error
    }
  }
  const bridge = createPilotTicketBridge({
    store,
    directory,
    mode: config.external ? 'external' : config.simulateJobs ? 'simulated' : 'operational',
    connector: config.external?.connector,
    mainYield,
    simulatedDelayMs: config.simulatedDelayMs,
    simulatedGuestUpdateMs: config.simulatedGuestUpdateMs,
  })
  if (config.meetingImportToken && (config.meetingImportToken.length < 24 || config.meetingImportToken === config.external?.webhookToken))
    throw Error('Configure a separate meeting import token of at least 24 characters')
  const workload = createWorkloadService(store, directory, config.forecastUpdateMinutes, config.teamCapacity)
  const provider = config.verifyProvider?.testReservationId && bridge.source !== 'simulated' ? undefined : config.verifyProvider
  const entry = createPilotEntryConsent({
    store,
    directory,
    provider: provider && {
      mode: provider.mode,
      verification: provider.verification,
      recipient: (r) => provider.recipient(r.id),
      demoCodeFor: provider.demoCodeFor,
    },
  })
  function entryViews(cs: CaseState, tickets: Record<TicketId, TicketState>) {
    return cs.ticketIds.flatMap((ticketId) => {
      const view = entry.view(cs.id, ticketId)
      return view
        ? [
            {
              ...view,
              ticketId,
              label: tickets[ticketId].guestLabel,
              source: ticketSource(tickets[ticketId]),
              timezone: directory.getBuilding(cs.buildingId)?.timezone ?? 'UTC',
            },
          ]
        : []
    })
  }
  function wifiWorkRevision(caseId: CaseId, ticketId: TicketId) {
    return store.engine.eventsOfCase(caseId).findLast(({payload:p}) =>
      'ticketId' in p && p.ticketId === ticketId && ['ticket.created','ticket.accepted','ticket.work_reported','ticket.reopened','ticket.closed'].includes(p.type))?.seq ?? 0
  }
  function ticketSource(t: TicketState) {
    if (t.derivedFrom.workRuleId === WIFI_CHECK && store.engine.world().cases[t.caseIds[0]]?.facts[localWifiKey(t.id)]?.value === true) return 'internal'
    const creation = store.engine
      .eventsOfCase(t.caseIds[0])
      .find(
        (e) =>
          e.payload.type === 'ticket.external_synced' &&
          e.payload.operation === 'create' &&
          e.payload.ticketId === t.id,
      )?.payload
    if (creation?.type === 'ticket.external_synced')
      return creation.system === 'pilot-simulated' ? 'simulated' : creation.system === 'pilot-operational' ? 'operational' : 'external'
    if (store.engine.world().cases[t.caseIds[0]]?.facts[externalTicketIntent(t.id)]?.value === true) return 'external'
    return bridge.source
  }
  const guestView = (id: CaseId, unavailable = false, w = store.engine.world()) => {
    const c = w.cases[id],
      ledger = store.engine.eventsOfCase(id)
    const takingOver =
      c.owner.kind === 'staff' ||
      callLifecycle(ledger).phase !== 'assistant' ||
      latestReview(ledger)?.status === 'review'
    const ownedJobs = c.ticketIds.map((t) => w.tickets[t]).filter(t => t && !t.mergedInto)
    const assistantCanReply = !takingOver && !unavailable && !mainCaseFor(c)
    const request = assistantCanReply ? pendingHeatingVideo(c) : undefined
    const messageSeq = new Map(ledger.flatMap(({payload, seq}) =>
      payload.type === 'guest.message_received' || payload.type === 'agent.message_sent' || payload.type === 'staff.message_sent'
        ? [[payload.messageId, seq] as const] : []))
    const summary = {
      cameraEntry,
      aiAudioAvailable: Boolean(config.realtime) && assistantCanReply,
      language: c.language,
      handedToMain: Boolean(mainCaseFor(c)),
      ...(assistantCanReply && legacyHeatingComplaint(c) && {resumeHeatingVideo: true}),
      handledBy: takingOver ? ('team' as const) : ('assistant' as const),
      messages: c.transcript
        .filter((t) => t.from !== 'automation')
        .map((t) => ({
          id: t.id,
          at: t.at,
          seq: messageSeq.get(t.id),
          ...(request?.id === t.id && {mediaRequest: 'video' as const}),
          from: t.from === 'agent' ? 'assistant' : t.from === 'guest' ? 'guest' : 'team',
          text: t.text,
        })),
      unitLabel: directory.getUnit(c.unitId)?.label,
      headline: shortHeadline(c),
      status: c.status,
    }
    if (unavailable || mainCaseFor(c)) return {...summary, ...(unavailable && {ownershipUnavailable:true}), attachments:[], speechAvailable:false, appointments:[],
      entryConsents:[], tasks:[], canConfirmResolution:false}
    return {
      ...summary,
      speechAvailable: Boolean(config.speech),
      serviceVoucher: serviceActions.voucherView(c, w),
      attachments: ledger.flatMap(({ payload, at, seq }) =>
        payload.type === 'guest.media_received' && payload.origin === 'guest' &&
        (payload.kind === 'photo' || payload.kind === 'video') && !store.repairs.isRetired(payload.mediaId)
          ? [{ id: payload.mediaId, kind: payload.kind, at, seq, durationSeconds: payload.durationSeconds }]
          : [],
      ),
      routerPhoto: Boolean(c.playbookId === 'wifi' && readRouterPhoto && !takingOver && c.status !== 'resolved'),
      appointments: bridge.appointments.view(c, w, ledger),
      entryConsents: entryViews(c, w.tickets),
      plan:
        c.plan?.status === 'proposed' && !takingOver
          ? { id: c.plan.planId, version: c.plan.version, steps: c.plan.steps.map((s) => s.label) }
          : undefined,
      canConfirmResolution: cases.canConfirm(c, w),
      tasks: ownedJobs.map((t) => ({
        label: t.guestLabel,
        status: t.status,
        eta: t.window?.from,
        estimatedCompletion: ['closed','done_unconfirmed','declined'].includes(t.status) ? undefined : workload.guestEstimate(c,t.id),
        ticketSource: ticketSource(t),
      })),
    }
  }
  const serviceActions = createPilotServiceActions({
    store, directory, redactor, rateLimiter, origin: url.origin, policyRules: servicePolicyRules,
    verification: config.verifyProvider, refreshOwnership: id => mainYield.refresh(id, true), guestView,
  })
  const voiceDeps = {
    ids: store.ids,
    clock,
    engine: cases.engine,
    tokens: store.tokens,
    rateLimiter,
    directory: { ...directory, conversationHistory },
  }
  type Vars = { Bindings: { incoming?: { socket: { remoteAddress?: string } } }; Variables: { staffId: StaffId; guestCase: CaseState; ownershipUnavailable?: boolean } }
  function currentGuestCase(token: string, id: CaseId, expected?: ReservationId, world?: WorldState) {
    const grant = store.tokens.verifyGuestToken(token)
    if (!grant || (expected !== undefined && grant.reservationId !== expected)) throw new GuestAccessError(401)
    const current = (world ?? store.engine.world()).cases[id]
    if (!store.guestCanAccessCase(current, grant.reservationId)) throw new GuestAccessError(404)
    return current
  }
  function guestReply(c: Context<Vars>) {
    const initial = c.get('guestCase')
    const world = store.engine.world()
    const current = currentGuestCase(c.req.param('token')!, initial.id, initial.reservationId, world)
    if (mainCaseFor(current) && c.req.method !== 'GET') throw new MainOwnershipError(409)
    return c.json(guestView(current.id, c.get('ownershipUnavailable'), world))
  }
  const app = new Hono<Vars>({
    getPath(request) {
      // Both public namespaces reach the same token checks, upload limits and call coordinator.
      // Rewrite only route matching; the original request body, headers and origin are preserved.
      const path = getPath(request)
      if (localCameraPractice && /^\/api\/local-practice\/g\/[^/]+\/cases\/[^/]+\/pilot\/(?:realtime|inspection)\/start$/.test(path))
        return '/api/g/' + path.slice(practiceGuestPrefix.length)
      if (path.startsWith('/api/pilot/g/')) return '/api/g/' + path.slice('/api/pilot/g/'.length)
      return path.replace(/^\/api\/pilot\/cases\/([^/]+)\/call(?=\/|$)/, '/api/staff/cases/$1/call')
    },
  })
  app.onError((err, c) => {
    if (err instanceof GuestAccessError) return c.body(null,err.status)
    if (err instanceof MainOwnershipError) return c.json({ error: err.message }, err.status)
    if (err instanceof WorkloadOperationError) return c.json({error:'operation_rejected'},err.status)
    if (err instanceof EntryConsentError) return c.json({ error: err.code }, err.status)
    if (err instanceof AppointmentConflict || err instanceof PilotConflict)
      return c.json({ error: 'conflict' }, 409)
    return c.json({ error: 'temporarily_unavailable' }, 500)
  })
  app.use('*', async (c, next) => {
    c.header('cache-control', 'private, no-store')
    c.header('referrer-policy', 'no-referrer')
    c.header('x-content-type-options', 'nosniff')
    c.header('permissions-policy', 'camera=(self), microphone=(self), geolocation=()')
    c.header(
      'content-security-policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob: data:; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
    )
    const host = c.req.header('host'),
      origin = c.req.header('origin')
    if (host && host !== url.host) return c.body(null, 403)
    if (
      (origin && origin !== url.origin) ||
      (c.req.method !== 'GET' && c.req.header('sec-fetch-site') === 'cross-site')
    )
      return c.body(null, 403)
    await next()
  })
  const smallBody = bodyLimit({ maxSize: 32 * 1024, onError: (c) => c.body(null, 413) })
  const audioBody = bodyLimit({ maxSize: 5 * 1024 * 1024, onError: (c) => c.body(null, 413) })
  app.use('/api/pilot/*', (c, next) =>
    (c.req.path === '/api/pilot/practice/speech' || /^\/api\/pilot\/cases\/[^/]+\/jobs\/[^/]+\/offer$/.test(c.req.path))
      ? audioBody(c, next)
      : smallBody(c, next),
  )
  app.get('/healthz', (c) => c.json({ ok: true }))
  app.post('/api/pilot/integrations/meetings', async c => {
    if (!config.meetingImportToken) return c.body(null,404)
    if (!same(c.req.header('authorization') ?? '', 'Bearer '+config.meetingImportToken)) return c.body(null,401)
    if (!rateLimiter.take('meeting-import').ok) return c.body(null,429)
    const input=await c.req.json().catch(()=>null)
    if (input?.kind!=='meeting' || (Array.isArray(input.changes) && input.changes.length>0)) return c.body(null,400)
    // The normal worker publishes forecasts only after checking ownership. Its availability does
    // not affect the historical meeting receipt, which commits with the imported actions.
    return c.json(await workload.ops.importMeetingReceipt(input))
  })
  app.post('/api/pilot/integrations/jobs', async (c) => {
    if (!config.external) return c.body(null, 404)
    if (!same(c.req.header('authorization') ?? '', 'Bearer ' + config.external.webhookToken))
      return c.body(null, 401)
    const result = await bridge.report(await c.req.json().catch(() => null))
    return c.json({ result }, result === 'unavailable' ? 404 : result === 'invalid' ? 400 : 200)
  })
  app.get('/api/pilot/integrations/jobs/:externalId/entry-consent', async (c) => {
    if (!config.external) return c.body(null, 404)
    if (!same(c.req.header('authorization') ?? '', 'Bearer ' + config.external.webhookToken))
      return c.body(null, 401)
    const matches = Object.values(store.engine.world().tickets).filter(
      (t) => t.externalId === c.req.param('externalId'),
    )
    if (matches.length !== 1 || matches[0].caseIds.length !== 1 || ticketSource(matches[0]) !== 'external')
      return c.body(null, 404)
    const caseId = matches[0].caseIds[0]
    await mainYield.refresh(caseId,true)
    if (mainCaseFor(store.engine.world().cases[caseId])) return c.json({ consented:false, mayEnterNow:false })
    const v = entry.view(caseId, matches[0].id)
    const consented = v?.mode === 'vonage' && v.status === 'granted'
    const at = clock.now().valueOf()
    return c.json({
      consented,
      mayEnterNow: Boolean(consented && v && Date.parse(v.window.from) <= at && at < Date.parse(v.window.to)),
      visitId: v?.visitId,
      window: v?.window,
    })
  })
  app.post('/api/pilot/login', async (c) => {
    if (c.req.header('x-requested-with') !== 'backoffice') return c.body(null, 403)
    const claimedPeer = c.req.header('x-arbio-login-peer')
    if (new URL(c.req.url).pathname !== '/api/pilot/login') return c.body(null, 404)
    const peer = verifyLoginAttestation(config.loginProxyKey, claimedPeer)
    if (claimedPeer !== undefined && !peer) return c.json({error:'login_proxy_unavailable'}, 503)
    const address = c.env?.incoming?.socket.remoteAddress?.replace(/^::ffff:(?=\d+\.)/i, '')
    const allowance = loginLimit.take(peer?.bucket ?? 'socket/' + (address ?? 'in-process'))
    if (!allowance.ok) {
      if (allowance.retryAfterSeconds) c.header('retry-after', String(allowance.retryAfterSeconds))
      return c.body(null, 429)
    }
    const data = z
      .object({ passcode: z.string().min(1).max(512) })
      .safeParse(await c.req.json().catch(() => null))
    if (!data.success || !same(data.data.passcode, config.passcode)) return c.body(null, 401)
    const actor = asId<StaffId>('session-' + randomUUID())
    const grant = store.tokens.issueStaffSession(actor)
    // Only an attested proxy receives its historical wire cookie; it renames it for the browser.
    setCookie(c, peer ? 'arbio_staff' : PILOT_DIRECT_COOKIE, grant.sessionId, {
      httpOnly: true,
      sameSite: 'Strict',
      secure: url.protocol === 'https:' || peer?.secure === true,
      path: '/',
      expires: new Date(grant.expiresAt),
    })
    return c.json({ authenticated: true })
  })
  const session = (value: string | undefined) => store.tokens.verifyStaffSession(value ?? '')
  app.get('/api/pilot/me', c => {
    const token = pilotStaffToken(c)
    const active = session(token)
    if (active && token && getCookie(c,PILOT_DIRECT_COOKIE) === undefined && getCookie(c,PILOT_MIGRATED_COOKIE) === undefined) {
      setCookie(c,PILOT_MIGRATED_COOKIE,token,{path:'/',httpOnly:true,sameSite:'Strict',secure:url.protocol==='https:',
        expires:new Date(active.expiresAt)})
    }
    return c.json({authenticated:Boolean(active)})
  })
  app.use('/api/pilot/*', async (c, next) => {
    const active = session(pilotStaffToken(c))
    if (!active) return c.body(null, 401)
    if (c.req.method !== 'GET' && c.req.header('x-requested-with') !== 'backoffice') return c.body(null, 403)
    c.set('staffId', active.staffId)
    await next()
  })
  const practice = practiceRoutes(() => rateLimiter.take('practice-call').ok)
  app.route('/api/pilot/practice', practice)
  if (config.localPractice && !shared && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)) {
    app.route('/api/local-practice', practice)
  }
  app.use('/api/pilot/workload/*', async (c, next) => {
    if (c.req.method === 'GET' && c.req.path === '/api/pilot/workload') c.set('ownershipUnavailable',await ownershipUnknown())
    else await mainYield.refresh()
    await next()
  })
  app.get('/api/pilot/workload', c => c.json({...workload.view(),ownershipUnavailable:c.get('ownershipUnavailable') || undefined}))
  app.use('/api/pilot/cases/:id/*', async (c, next) => {
    const id = asId<CaseId>(c.req.param('id')!)
    const storedDetail = c.req.method === 'GET' && /^\/api\/pilot\/cases\/[^/]+$/.test(c.req.path)
    if (storedDetail) c.set('ownershipUnavailable',await ownershipUnknown(id))
    else await mainYield.refresh(id,true)
    if (c.req.method !== 'GET' && mainCaseFor(store.engine.world().cases[id])) throw new MainOwnershipError(409)
    await next()
  })
  app.use('/api/staff/cases/:id/call/*', async (c, next) => {
    if (!session(pilotStaffToken(c))) return c.body(null, 401)
    const id = asId<CaseId>(c.req.param('id')!)
    await mainYield.refresh(id,true)
    if (mainCaseFor(store.engine.world().cases[id])) throw new MainOwnershipError(409)
    await next()
  })
  for (const path of ['decisions','meetings','handoffs'] as const) {
    app.post('/api/pilot/workload/'+path, async c=>{
      if (!rateLimiter.take('workload-command:'+c.get('staffId')).ok) return c.body(null,429)
      const input=await c.req.json().catch(()=>null)
      if (path==='handoffs') await workload.delegate(c.get('staffId'),input)
      else {
        if (!input || (path==='meetings')!==(input.kind==='meeting')) return c.body(null,400)
        if (path==='meetings') return c.json(await workload.ops.staffMeetingReceipt(c.get('staffId'),input))
        await workload.ops.apply(c.get('staffId'),input)
        await workload.refresh()
      }
      return c.json({saved:true})
    })
  }
  app.post('/api/pilot/logout', (c) => {
    // Revoke any older pilot grant still in this browser. A main grant belongs to a separate store.
    for (const name of [PILOT_DIRECT_COOKIE,PILOT_MIGRATED_COOKIE,'arbio_staff']) {
      const value = getCookie(c,name)
      if (value) store.tokens.revokeStaffSession(value)
    }
    deleteCookie(c,PILOT_DIRECT_COOKIE,{path:'/'})
    deleteCookie(c,PILOT_MIGRATED_COOKIE,{path:'/'})
    return c.body(null, 204)
  })
  function deskRow(c: CaseState) {
    const mainCaseId = mainCaseFor(c)
    const ledger = store.engine.eventsOfCase(c.id)
    const call = callLifecycle(ledger)
    const review = !call.callId && latestReview(ledger)
    const owned = call.callId && call.owner ? { id: call.callId, owner: call.owner } :
      review && review.status === 'review' ? { id: review.callId, owner: review.staffId } : undefined
    const claimable = !mainCaseId && owned && (!store.tokens.hasActiveStaffSession(owned.owner) ||
      !store.callPresence.present(c.id, owned.id, owned.owner))
    return {
      id: c.id,
      mainCaseId,
      mainCaseUrl: integrated && mainCaseId ? new URL('/staff/case/'+encodeURIComponent(mainCaseId),shareOrigin).href : undefined,
      headline: shortHeadline(c),
      unitLabel: directory.getUnit(c.unitId)?.label ?? '',
      language: c.language,
      phase: call.phase,
      claimable: claimable || undefined,
      status: c.status,
    }
  }
  app.get('/api/pilot/desk', async (c) => {
    const unavailable = await ownershipUnknown()
    const list = Object.values(store.engine.world().cases).sort((a, b) => b.lastSeq - a.lastSeq)
    const reservations = directory
      .listReservations()
      .filter((r) => r.status !== 'cancelled')
      .map((r) => {
        const unit = directory.getUnit(r.unitId)
        return {
          id: r.id,
          unitLabel: unit?.label ?? '',
          buildingLabel: unit ? (directory.getBuilding(unit.buildingId)?.name ?? '') : '',
          checkIn: r.checkIn,
        }
      })
    return c.json({
      shareOrigin,
      ownershipUnavailable: unavailable || undefined,
      staffActor: c.get('staffId'),
      source: config.packDir ? 'configured' : 'arbio-pack',
      reservations,
      cases: list.map(deskRow),
    })
  })
  function invite(id: CaseId, r: ReservationId) {
    const grant = store.tokens.issueGuestToken(r)
    return {
      caseId: id,
      guestUrl: (shareOrigin + (integrated ? '/pilot/g/' : '/g/')) + encodeURIComponent(grant.token) + '/' + encodeURIComponent(id),
      expiresAt: grant.expiresAt,
    }
  }
  app.post('/api/pilot/cases', async (c) => {
    const body = z
      .strictObject({ reservationId: z.string().min(1).max(150), language: z.enum(['de', 'en']) })
      .safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    const r = directory.getReservation(asId<ReservationId>(body.data.reservationId)),
      unit = r && directory.getUnit(r.unitId)
    if (!r || !unit || r.status === 'cancelled') return c.body(null, 404)
    const requestId = c.req.header('idempotency-key')
    if (requestId && !z.uuid().safeParse(requestId).success) return c.body(null, 400)
    const id = await store.openCase({
      reservationId: r.id,
      unitId: unit.id,
      buildingId: unit.buildingId,
      language: body.data.language,
      requestId,
    }, () => {
      if (config.mainOwnsReservation?.(r.id)) throw new MainOwnershipError(409)
    })
    return c.json(invite(id, r.id), 201)
  })
  app.post('/api/pilot/cases/:id/invite', (c) => {
    const cs = store.engine.world().cases[asId<CaseId>(c.req.param('id'))]
    return cs && store.guestCanAccessCase(cs,cs.reservationId) ? c.json(invite(cs.id, cs.reservationId)) : c.body(null, 404)
  })
  const repair = createRepairRoutes({store, media, crewKey:config.loginProxyKey, origin: url.origin, shareOrigin: shared?.origin, limiter: rateLimiter,
    visual: repairVisual, redactor, assignee: bridge.assignee, fieldJobs:bridge.fieldJobs, activeJob:t=> {
      const source = ticketSource(t)
      return source === bridge.source || (source === 'operational' && bridge.source !== 'simulated')
    },
    mayEnter: (cs,t) => {
      if (!t.needsAccess || t.scope.level === 'building') return
      const consent = entry.view(cs.id,t.id)
      return Boolean(consent?.mode === 'vonage' && consent.status === 'granted' &&
        Date.parse(consent.window.from) <= clock.now().valueOf() && clock.now().valueOf() < Date.parse(consent.window.to))
    },
    refreshOwnership: config.mainOwnsReservation ? id => mainYield.refresh(id,true) : undefined,
    fieldAddress: cs => {
      const address = directory.getBuilding(cs.buildingId)?.address
      return address && [address.street,address.postalCode,address.city].filter(Boolean).join(', ')
    },
    unitLabel: cs => directory.getUnit(cs.unitId)?.label ?? '',
  })
  app.route('/', repair.router)
  function staffJob(t: TicketState, cs: CaseState) {
    return {
      id: t.id,
      ...repair.staffJob(cs, t),
      ...(t.derivedFrom.workRuleId === WIFI_CHECK ? {wifiDiagnostics:t.brief.problem, wifiRevision:wifiWorkRevision(cs.id,t.id),
        wifiAcceptedBy:t.contractorId && ticketSource(t) === 'internal' && t.status === 'accepted' ? String(t.contractorId) : undefined} : {}),
      title: t.title,
      team: t.team,
      status: t.status,
      externalId: ticketSource(t) === 'internal' ? undefined : t.externalId,
      eta: t.window?.from,
      ticketSource: ticketSource(t),
    }
  }
  app.get('/api/pilot/cases/:id/entry-demo', (c) => {
    if (provider?.mode !== 'demo' || config.external) return c.body(null, 404)
    const cs = store.engine.world().cases[asId<CaseId>(c.req.param('id'))]
    if (!cs) return c.body(null, 404)
    return c.json({
      codes: cs.ticketIds.flatMap((ticketId) => {
        const code = entry.demoCodeForStaff(cs.id, ticketId)
        return code ? [{ ticketId, code }] : []
      }),
    })
  })
  app.post('/api/pilot/cases/:id/jobs/:ticketId/wifi-status', async c => {
    const caseId = asId<CaseId>(c.req.param('id')), ticketId = asId<TicketId>(c.req.param('ticketId'))
    const staffId = c.get('staffId')
    const input = z.strictObject({action:z.enum(['accept','done']), revision:z.number().int().nonnegative()}).safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.body(null,400)
    const key = z.uuid().safeParse(c.req.header('idempotency-key'))
    if (!key.success) return c.body(null,400)
    const {action,revision} = input.data
    const actor = {kind:'staff',staffId} as const
    await store.transact(w => {
      const cs = w.cases[caseId], job = w.tickets[ticketId]
      if (!cs || !job || cs.facts[localWifiKey(ticketId)]?.value !== true || cs.status === 'resolved' ||
        !cs.ticketIds.includes(ticketId) || job.derivedFrom.workRuleId !== WIFI_CHECK || job.team !== 'central_ops' ||
        job.caseIds.length !== 1 || job.caseIds[0] !== caseId || mainCaseFor(cs)) throw new PilotConflict()
      const currentRevision = wifiWorkRevision(caseId,ticketId)
      if (revision !== currentRevision || job.status !== (action === 'accept' ? 'open' : 'accepted')) throw new PilotConflict()
      const contractorId = asId<import('@core/contracts').ContractorId>(staffId)
      if (action === 'accept') return [{actor,payload:{type:'ticket.accepted',ticketId,contractorId}}]
      const text = cs.language.startsWith('de') ? 'Unser Team hat die WLAN-Prüfung abgeschlossen. Funktioniert das Internet bei dir wieder?'
        : 'Our team has finished checking the Wi-Fi. Does the internet work for you again?'
      return [{actor,payload:{type:'ticket.work_reported',ticketId,contractorId,outcome:'done',details:{},confidence:1,sourceMessageId:store.ids.next('message')}},
        {actor,payload:{type:'resolution.check_sent',caseId,ticketIds:[ticketId]}},
        {actor:pilotTicketActor,payload:{type:'agent.message_sent',caseId,messageId:store.ids.next('message'),text,kind:'check',relatesTo:{ticketId}}}]
    },['wifi-status',caseId,ticketId,staffId,action,revision,key.data].join('/'))
    return c.json({saved:true})
  })
  let transcribingOffers = 0
  app.post('/api/pilot/cases/:id/jobs/:ticketId/offer', async (c) => {
    if (config.external) return c.body(null, 404)
    const world = store.engine.world(),
      cs = world.cases[asId<CaseId>(c.req.param('id'))]
    const job = world.tickets[asId<TicketId>(c.req.param('ticketId'))]
    if (
      !cs ||
      !job ||
      !cs.ticketIds.includes(job.id) ||
      job.caseIds.length !== 1 ||
      job.caseIds[0] !== cs.id ||
      !job.externalId ||
      job.team !== 'maintenance' ||
      ticketSource(job) !== 'simulated'
    )
      return c.body(null, 404)
    if (cs.status === 'resolved' || ['done_unconfirmed', 'closed', 'declined'].includes(job.status))
      return c.body(null, 409)
    const requestId = z.uuid().safeParse(c.req.header('idempotency-key'))
    if (!requestId.success) return c.body(null, 400)
    if (!rateLimiter.take('visit-offer:' + c.get('staffId')).ok) return c.body(null, 429)
    let text: string
    const mime = (c.req.header('content-type') ?? '').split(';')[0].trim()
    if (mime === 'application/json') {
      const input = z
        .strictObject({ text: z.string().trim().min(1).max(1200) })
        .safeParse(await c.req.json().catch(() => null))
      if (!input.success) return c.body(null, 400)
      text = input.data.text
    } else {
      if (
        ![
          'audio/webm',
          'audio/ogg',
          'audio/opus',
          'audio/wav',
          'audio/x-wav',
          'audio/mp4',
          'audio/mpeg',
          'audio/x-m4a',
        ].includes(mime)
      )
        return c.body(null, 415)
      const modelPath = process.env.LOCAL_WHISPER_MODEL
      if (!modelPath) return c.body(null, 503)
      if (transcribingOffers >= 2) return c.body(null, 429)
      transcribingOffers++
      try {
        const pcm = await toPcm24k(new Uint8Array(await c.req.arrayBuffer()), mime)
        if (pcm.byteLength > 24_000 * 2 * 35) return c.body(null, 413)
        text = await transcribeLocally({ modelPath }, pcm, cs.language)
      } catch {
        return c.body(null, 422)
      } finally {
        transcribingOffers--
      }
    }
    const windows = extractVisitOptions(
      text,
      clock.now(),
      directory.getBuilding(cs.buildingId)?.timezone ?? 'UTC',
    )
    if (!windows.length) return c.json({ error: 'unclear_times' }, 422)
    const result = await bridge.simulateOffer(job.externalId, requestId.data, windows)
    return c.json({ result }, result === 'unavailable' ? 409 : result === 'invalid' ? 400 : 200)
  })
  app.get('/api/pilot/cases/:id', (c) => {
    const w = store.engine.world(),
      cs = w.cases[asId<CaseId>(c.req.param('id'))]
    if (!cs) return c.body(null, 404)
    const transcript = cs.transcript.map((m) => ({ id: m.id, at: m.at, from: m.from, text: m.text }))
    if (c.get('ownershipUnavailable')) return c.json({...deskRow(cs),ownershipUnavailable:true,transcript,jobs:[],questions:[]})
    return c.json({
      ...deskRow(cs),
      shareOrigin,
      appointments: bridge.appointments.view(cs, w, store.engine.eventsOfCase(cs.id)),
      entryConsents: entryViews(cs, w.tickets),
      partnerJobs: partnerJobs(cs.reservationId, cs.language.startsWith('de') ? 'de' : 'en'),
      transcript,
      media: cs.media
        .filter((m) => m.origin === 'guest' && !store.repairs.isRetired(m.mediaId))
        .map((m) => ({
          id: m.mediaId,
          kind: m.kind,
          url: '/api/pilot/cases/' + cs.id + '/media/' + m.mediaId,
        })),
      jobs: cs.ticketIds
        .map((id) => w.tickets[id])
        .filter(Boolean)
        .map(t => staffJob(t, cs)),
      questions: cs.questionIds
        .map((id) => w.questions[id])
        .filter((q) => q?.status === 'open')
        .map((q) => ({ id: q.id, text: q.text, service: serviceActions.questionView(q, cs, c.get('staffId')) })),
    })
  })
  app.use('/api/g/:token/cases/:caseId/*', async (c, next) => {
    const token = c.req.param('token')!
    const cs = currentGuestCase(token, asId<CaseId>(c.req.param('caseId')!))
    const storedStatus = c.req.method === 'GET' && c.req.path.endsWith('/pilot')
    if (storedStatus) c.set('ownershipUnavailable',await ownershipUnknown(cs.id))
    else await mainYield.refresh(cs.id,true)
    const latest = currentGuestCase(token, cs.id, cs.reservationId)
    if (mainCaseFor(latest) && (c.req.method !== 'GET' || !c.req.path.endsWith('/pilot'))) throw new MainOwnershipError(409)
    c.set('guestCase', latest)
    await next()
  })
  app.get('/api/g/:token/cases/:caseId/pilot', guestReply)
  const guestBase = '/api/g/:token/cases/:caseId'
  app.post(guestBase + '/pilot/resume', bodyLimit({maxSize: 2048}), async c => {
    if (c.req.header('origin') !== url.origin) return c.body(null, 403)
    const cs = c.get('guestCase')
    if (!rateLimiter.take('guest-resume:' + cs.reservationId).ok) return c.body(null, 429)
    await cases.resumeHeating(cs.id, c.req.param('token')!)
    return guestReply(c)
  })
  const idValue = z.string().min(1).max(160)
  app.post(guestBase + '/appointments/select', bodyLimit({ maxSize: 2048 }), async (c) => {
    const input = z
      .strictObject({ ticketId: idValue, offerId: idValue, slotId: idValue.nullable() })
      .safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.body(null, 400)
    const cs = c.get('guestCase')
    if (!rateLimiter.take('visit-choice:' + cs.reservationId).ok) return c.body(null, 429)
    await bridge.appointments.select(
      cs.id,
      asId<TicketId>(input.data.ticketId),
      input.data.offerId,
      input.data.slotId,
    )
    // The periodic runner retries a failed connector write with the same idempotency key.
    await bridge.sync().catch(() => {})
    return guestReply(c)
  })
  for (const operation of ['start', 'confirm', 'revoke'] as const) {
    app.post(guestBase + '/entry/' + operation, bodyLimit({ maxSize: 2048 }), async (c) => {
      const shape = { ticketId: idValue, visitId: idValue }
      const schema =
        operation === 'confirm'
          ? z.strictObject({ ...shape, challengeId: idValue, code: z.string().regex(/^\d{6}$/) })
          : z.strictObject(shape)
      const input = schema.safeParse(await c.req.json().catch(() => null))
      if (!input.success) return c.body(null, 400)
      const cs = c.get('guestCase')
      if (!rateLimiter.take('entry:' + cs.reservationId).ok) return c.body(null, 429)
      const args = {
        caseId: cs.id,
        ticketId: asId<TicketId>(input.data.ticketId),
        visitId: input.data.visitId,
        token: c.req.param('token')!,
      }
      if (operation === 'start') return c.json(await entry.start(args))
      if (operation === 'revoke') return c.json(await entry.revoke(args))
      const body = input.data as typeof input.data & { challengeId: string; code: string }
      return c.json(await entry.confirm({ ...args, challengeId: body.challengeId, code: body.code }))
    })
  }
  for (const action of ['resolution', 'plan-confirm'] as const)
    app.post('/api/g/:token/cases/:caseId/' + action, bodyLimit({ maxSize: 2048 }), async (c) => {
      const cs = c.get('guestCase'),
        raw = await c.req.json().catch(() => null)
      if (action === 'resolution') {
        const b = z.strictObject({ worked: z.boolean() }).safeParse(raw)
        if (!b.success) return c.body(null, 400)
        await cases.resolution(cs.id, cs.reservationId, b.data.worked)
      } else {
        const b = z
          .strictObject({ id: z.string().min(1).max(150), version: z.number().int().positive() })
          .safeParse(raw)
        if (!b.success) return c.body(null, 400)
        await cases.confirmPlan(cs.id, cs.reservationId, asId<PlanId>(b.data.id), b.data.version)
      }
      return guestReply(c)
    })
  app.route('/', serviceActions.routes)
  app.route('/', createRealtimeRoutes({store, origin:url.origin, allowCameraStart: request => browserCamera || allowCameraStart(request), redactor, realtime:config.realtime,
    getUnit:directory.getUnit, refreshOwnership:id=>mainYield.refresh(id,true)}))
  app.route('/', createPilotInspectionRoutes({ store, origin: url.origin, rateLimiter, allowCameraStart }))
  app.route(
    '/',
    createPilotMediaRoutes({
      readRouterPhoto,
      store,
      media,
      validator: createUploadValidator({ maxUploadBytes: 16 * 1024 * 1024 }),
      origin: url.origin,
      rateLimiter,
    }),
  )
  app.route(
    '/',
    createGuestReplyRoutes({ ...voiceDeps, logger, config: { gradium: config.speech } }, redactor, guestView),
  )
  app.route(
    '/',
    createVoiceCallRoutes(voiceDeps, redactor, {
      readStaffToken: pilotStaffToken,
      ticketActor: pilotTicketActor,
      callPresence: store.callPresence,
      hasActiveStaffSession: store.tokens.hasActiveStaffSession,
      submitStaffCall: (id, lastSeq, events, claiming, authorized) => store.transact(() => {
        if (authorized && !authorized()) throw new CallConflict()
        if (claiming && store.tokens.hasActiveStaffSession(claiming.from) && store.callPresence.present(id, claiming.callId, claiming.from))
          throw new CallConflict()
        if ((store.engine.eventsOfCase(id).at(-1)?.seq ?? 0) !== lastSeq ||
            events.some(e => e.actor.kind === 'staff' && !store.tokens.hasActiveStaffSession(e.actor.staffId)))
          throw new CallConflict()
        return events
      }),
      speech: config.speech,
      logger,
      ice: config.ice,
      audioTransport: config.ice ? undefined : 'direct',
      origin: url.origin,
    }),
  )
  return { app, refreshWifi:cases.refreshWifi, store, bridge, reference, guestView, mainYield, pruneRepairUploads: repair.prune, pruneClosedMedia, workload }
}
