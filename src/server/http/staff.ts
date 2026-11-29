import { createHash } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { asId, isoTime } from '@core/contracts'
import { awaitsQuote, canAnswerQuote, quoteEnquiryTarget } from '@core/reconciler/quote-enquiry'
import { caseCallFiling } from '../ticketing/call-filing'
import type {
  BuildingId,
  CaseId,
  CaseState,
  EventPayload,
  HttpDeps,
  KnowledgeId,
  KnowledgeScope,
  MessageId,
  OkResponse,
  StaffCallRow,
  StaffCallSignal,
  StaffCaseView,
  StaffId,
  StaffInboxView,
  StaffMeResponse,
  TimeWindow,
  UnitId,
  WorldState,
} from '@core/contracts'
import { createPseudonymizer } from '@server/security'
import type { z } from 'zod'
import type { AppEnv, RouteContext } from './types'
import { mediaType, readJson, readLimited } from './body'
import { LOGIN_COST, own, permitsServiceVoucherDelivery, STAFF_COOKIE, staffGrant, validServiceVoucherAnswer, viewDeps } from './guards'
import { serveMedia } from './media'
import { conflict, fail, rateLimited } from './respond'
import { on, type Handler } from './route'
import * as schema from './schemas'
import { createStreamSlots, viewStream } from './sse'
import { callLifecycle } from '../voice-handover/coordinator'
import { latestReview } from '../voice-handover/proposal'
import { buildingNameOf, unitLabelOf } from '@core/visibility/shared'

/** A dictated answer is a few seconds of speech. */
const MAX_DICTATION_BYTES = 8 * 1024 * 1024
const DEFAULT_ANALYTICS_DAYS = 30
const MAX_ANALYTICS_DAYS = 400
const DAY_MS = 24 * 60 * 60 * 1000
/** Inbox streams one staff session may hold open at once (tabs of one browser). One more ends the oldest. */
export const MAX_STREAMS_PER_SESSION = 8
/** At most one log line per minute says that wrong passcodes keep coming in. */
const GUESSING_LOG_MS = 60_000

type StaffHandler = (c: Context<AppEnv>, staffId: StaffId, owner: StaffId) => Response | Promise<Response>

/** A staff route: session first, and the back-office header on everything that is not a GET. */
function staffOnly(deps: HttpDeps, handler: StaffHandler): Handler {
  return (c) => {
    const grant = staffGrant(c, deps, { mutating: c.req.method !== 'GET' })
    if (!grant.ok) return grant.response
    c.set('staffId', grant.staffId)
    return handler(c, grant.staffId, grant.sessionRef ? asId<StaffId>(grant.sessionRef) : grant.staffId)
  }
}

async function submitOk(c: Context<AppEnv>, deps: HttpDeps, staffId: StaffId, payload: EventPayload, when?: (world: WorldState) => boolean): Promise<Response> {
  const saved = await deps.engine.submit([{ actor: { kind: 'staff', staffId }, payload }], when)
  return saved.length ? c.json<OkResponse>({ ok: true }) : conflict(c)
}

function caseControl(deps: HttpDeps, owner: CaseState['owner'], viewer: StaffId): NonNullable<StaffCaseView['staffControl']> {
  if (owner.kind === 'agent') return 'available'
  if (owner.staffId === viewer) return 'mine'
  return deps.tokens.hasActiveStaffSession?.(owner.staffId) === false ? 'available' : 'other'
}

function scopeFits(deps: HttpDeps, scope: KnowledgeScope | { level: 'case' }): boolean {
  if (scope.level === 'unit') return deps.directory.getUnit(scope.unitId)?.buildingId === scope.buildingId
  if (scope.level === 'building') return deps.directory.getBuilding(scope.buildingId) !== undefined
  return true
}

function sameScope(a: KnowledgeScope, b: KnowledgeScope): boolean {
  if (a.level === 'unit') return b.level === 'unit' && a.unitId === b.unitId
  if (a.level === 'building') return b.level === 'building' && a.buildingId === b.buildingId
  return b.level === 'global'
}

/** The live entry this one replaces: same key, same scope, not retired. */
function superseded(world: WorldState, key: string, scope: KnowledgeScope): KnowledgeId | undefined {
  return Object.values(world.knowledge).find((entry) => !entry.retired && entry.key === key && sameScope(entry.scope, scope))?.id
}

/** The calls page path for one call: the WhatsApp AI desk has its own page, every other call joins on the case. */
export function callJoinPath(caseId: CaseId, kind: StaffCallRow['kind']): string {
  const base = '/staff/case/' + encodeURIComponent(caseId)
  return kind === 'whatsapp_ai' ? base + '/whatsapp-call' : base + '#call'
}

/** Adds the calls of open cases to the inbox view. Reading them changes no call. */
function withCalls(deps: HttpDeps, world: WorldState, view: StaffInboxView): StaffInboxView {
  if (!deps.phoneCallsWaiting && !deps.deskCallsWaiting) return view
  let signals: StaffCallSignal[]
  try {
    signals = [...(deps.phoneCallsWaiting?.() ?? []), ...(deps.deskCallsWaiting?.() ?? [])]
  } catch {
    deps.logger.warn('http.staff_calls_unavailable')
    return view
  }
  const calls: StaffCallRow[] = []
  const seen = new Set<CaseId>()
  for (const signal of signals) {
    const item = own(world.cases, signal.caseId)
    if (!item || item.status === 'resolved' || seen.has(item.id)) continue
    seen.add(item.id)
    const reservation = deps.directory.getReservation(item.reservationId)
    const guestName = reservation === undefined ? undefined : deps.directory.getGuest(reservation.guestId)?.displayName
    calls.push({
      caseId: item.id,
      unitLabel: unitLabelOf(deps.directory, item.unitId),
      buildingName: buildingNameOf(deps.directory, item.buildingId),
      ...(guestName ? { guestName } : {}),
      kind: signal.kind,
      state: signal.state,
      since: signal.since,
      joinPath: callJoinPath(item.id, signal.kind),
    })
  }
  // Waiting calls first, the newest wait on top.
  calls.sort((a, b) => Number(a.state !== 'waiting') - Number(b.state !== 'waiting') || b.since.localeCompare(a.since))
  return { ...view, calls }
}

function registerSession(app: Hono<AppEnv>, ctx: RouteContext): void {
  const { deps } = ctx
  const secure = deps.config.publicBaseUrl.startsWith('https://')
  let guessingLoggedAt = Number.NEGATIVE_INFINITY

  /** A wrong passcode: 401, or 429 once wrong passcodes from all addresses together have used up their budget. */
  const wrongPasscode = (c: Context<AppEnv>): Response => {
    const failures = ctx.loginLimiter.take('login:failures', LOGIN_COST.failure)
    if (failures.ok) return fail(c, 'unauthorized')
    const now = Date.now()
    if (now - guessingLoggedAt >= GUESSING_LOG_MS) {
      guessingLoggedAt = now
      deps.logger.warn('staff.login_guessing')
    }
    return rateLimited(c, failures.retryAfterSeconds)
  }

  on(app, 'staffLogin', async (c) => {
    if (c.req.header('x-requested-with') !== 'backoffice') return fail(c, 'forbidden')
    // The address pays for every attempt, before the passcode is looked at: an address that has used up its
    // attempts cannot guess on. The bucket for all addresses is charged by wrong passcodes only (wrongPasscode),
    // so guesses from many addresses never lock out someone who knows the passcode.
    const attempt = ctx.loginLimiter.take(`login:${c.get('clientAddress')}`, LOGIN_COST.attempt)
    if (!attempt.ok) return rateLimited(c, attempt.retryAfterSeconds)
    const body = await readJson(c, schema.staffLogin)
    if (!body.ok) return body.response
    const staff = deps.staff[0]
    if (staff === undefined) return fail(c, 'unavailable')
    if (!deps.tokens.checkStaffPasscode(body.data.passcode)) return wrongPasscode(c)
    const session = deps.tokens.issueStaffSession(staff.id)
    // A browser-session cookie: the token service enforces the expiry, so the cookie does not depend on which
    // clock (real or the replayer's) the server runs on.
    setCookie(c, STAFF_COOKIE, session.sessionId, { httpOnly: true, sameSite: 'Strict', secure, path: '/' })
    deps.logger.info('staff.login', { staff: staff.id })
    return c.json<OkResponse>({ ok: true })
  })

  on(app, 'staffLogout', (c) => {
    if (c.req.header('x-requested-with') !== 'backoffice') return fail(c, 'forbidden')
    const sessionId = getCookie(c, STAFF_COOKIE)
    if (sessionId !== undefined) deps.tokens.revokeStaffSession(sessionId)
    deleteCookie(c, STAFF_COOKIE, { path: '/', secure, httpOnly: true, sameSite: 'Strict' })
    return c.json<OkResponse>({ ok: true })
  })

  on(app, 'staffMe', staffOnly(deps, (c, staffId) => {
    const name = deps.staff.find((member) => member.id === staffId)?.name ?? ''
    return c.json<StaffMeResponse>({ staffId, name })
  }))
}

function registerViews(app: Hono<AppEnv>, ctx: RouteContext): void {
  const { deps } = ctx
  const streams = createStreamSlots(MAX_STREAMS_PER_SESSION)

  on(app, 'staffInbox', staffOnly(deps, (c, _staffId, owner) => {
    const world = deps.engine.world()
    return c.json(withCalls(deps, world, deps.core.visibility.staffInbox(world, viewDeps(deps, owner))))
  }))

  on(app, 'staffInboxStream', staffOnly(deps, (c, _staffId, owner) => {
    // The session this stream was opened with: a logout in another tab or the session's expiry ends the stream
    // before the next batch or ping, not only at the client's next reconnect.
    const sessionId = getCookie(c, STAFF_COOKIE) ?? ''
    return viewStream(c, {
      engine: deps.engine,
      logger: deps.logger,
      event: 'inbox',
      pingMs: ctx.options.pingMs,
      render: (world) => withCalls(deps, world, deps.core.visibility.staffInbox(world, viewDeps(deps, owner))),
      touches: () => true,
      stillAllowed: () => deps.tokens.verifyStaffSession(sessionId) !== undefined,
      slot: { slots: streams, key: sessionId },
    })
  }))

  on(app, 'staffCase', staffOnly(deps, (c, _staffId, ownerId) => {
    const caseId = schema.parseId(schema.ids.case, c.req.param('caseId'))
    const world = deps.engine.world()
    const item = own(world.cases, caseId)
    if (caseId === undefined || !item) return fail(c, 'not_found')
    const events = deps.engine.eventsOfCase(caseId)
    const view = deps.core.visibility.staffCase(world, caseId, events, viewDeps(deps))
    const staffControl = caseControl(deps, item.owner, ownerId)
    return c.json<StaffCaseView>({ ...view, callTicketFiling: caseCallFiling(deps, caseId, events), staffControl, ...(staffControl === 'mine' && callLifecycle(events).deskChat && { canReturnChat: true }) })
  }))

  on(app, 'staffKnowledgeList', staffOnly(deps, (c) => c.json(deps.core.knowledge.list(deps.engine.world(), deps.directory))))

  on(app, 'staffMediaRead', staffOnly(deps, (c) => {
    const mediaId = schema.parseId(schema.ids.media, c.req.param('mediaId'))
    return mediaId === undefined ? fail(c, 'not_found') : serveMedia(c, deps.media, mediaId)
  }))

  on(app, 'staffAnalytics', staffOnly(deps, async (c) => {
    const report = schema.analyticsReport.safeParse(c.req.param('report'))
    const query = schema.analyticsQuery.safeParse(c.req.query())
    if (!report.success || !query.success) return fail(c, 'invalid_request')
    const range = analyticsRange(deps, query.data)
    if (range === undefined) return fail(c, 'invalid_request')
    try {
      return c.json(await runReport(deps, report.data, range))
    } catch {
      deps.logger.warn('http.analytics_failed', { report: report.data })
      return fail(c, 'unavailable')
    }
  }))
}

function analyticsRange(deps: HttpDeps, query: z.infer<typeof schema.analyticsQuery>): TimeWindow | undefined {
  const toMs = query.to === undefined ? deps.clock.now().getTime() : Date.parse(query.to)
  const fromMs = query.from === undefined ? toMs - DEFAULT_ANALYTICS_DAYS * DAY_MS : Date.parse(query.from)
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs || toMs - fromMs > MAX_ANALYTICS_DAYS * DAY_MS) return undefined
  return { from: isoTime(new Date(fromMs)), to: isoTime(new Date(toMs)) }
}

async function runReport(deps: HttpDeps, report: z.infer<typeof schema.analyticsReport>, range: TimeWindow): Promise<unknown[]> {
  switch (report) {
    case 'punctuality': {
      const rows = await deps.analytics.contractorPunctuality(range)
      if (rows.length === 0) return rows
      const pseudonymizer = createPseudonymizer(deps.config.secrets.pseudonym)
      const byKey = new Map<string, string>()
      for (const contractor of deps.directory.listContractors()) {
        byKey.set(contractor.id, contractor.name)
        byKey.set(pseudonymizer.pseudonym('contractor', contractor.id), contractor.name)
      }
      return rows.map((row) => {
        const contractorName = row.contractorName ?? byKey.get(row.contractorKey)
        return contractorName ? { ...row, contractorName } : row
      })
    }
    case 'coverage':
      return deps.analytics.coverageGaps(range)
    case 'repeats': {
      const rows = await deps.analytics.repeatReports(range)
      return rows.map((row) => {
        const building = deps.directory.getBuilding(asId<BuildingId>(row.buildingId))
        const unit = deps.directory.getUnit(asId<UnitId>(row.unitId))
        return {
          ...row,
          ...(building ? { buildingName: building.name } : {}),
          ...(unit ? { unitLabel: unit.label } : {}),
        }
      })
    }
    case 'questions':
      return deps.analytics.questionRate(range)
    case 'resolution':
      return deps.analytics.resolutionTimes(range)
  }
}

function registerQuestions(app: Hono<AppEnv>, ctx: RouteContext): void {
  const { deps } = ctx

  on(app, 'staffQuestionInterpret', staffOnly(deps, async (c) => {
    const questionId = schema.parseId(schema.ids.question, c.req.param('questionId'))
    if (questionId === undefined || own(deps.engine.world().questions, questionId) === undefined) return fail(c, 'not_found')
    const contentType = mediaType(c.req.header('content-type'))
    if (!contentType.startsWith('audio/')) {
      const body = await readJson(c, schema.staffInterpret)
      if (!body.ok) return body.response
      return c.json(await deps.engine.interpretStaffAnswer({ questionId, text: body.data.text }))
    }
    if (deps.localSpeechAvailable === false) return fail(c, 'speech_unavailable')
    const body = await readLimited(c.req.raw, Math.min(MAX_DICTATION_BYTES, deps.policyRules.media.maxUploadBytes))
    if (!body.ok) return fail(c, body.reason === 'too_large' ? 'too_large' : 'invalid_request')
    const checked = deps.uploadValidator.validate({ bytes: body.bytes, declaredMime: contentType, kind: 'audio' })
    if (!checked.ok) return fail(c, checked.reason === 'too_large' ? 'too_large' : 'invalid_request')
    return c.json(await deps.engine.interpretStaffAnswer({ questionId, audio: { bytes: body.bytes, mime: checked.mime } }))
  }))

  on(app, 'staffQuestionRequestQuote', staffOnly(deps, async (c, staffId) => {
    const questionId = schema.parseId(schema.ids.question, c.req.param('questionId'))
    const world = deps.engine.world()
    const question = own(world.questions, questionId)
    if (questionId === undefined || question === undefined) return fail(c, 'not_found')
    const target = quoteEnquiryTarget(world, question, deps.directory, deps.clock.now().getTime())
    if (question.status !== 'open' || !target) return conflict(c)
    if (target.outstanding) return c.json<OkResponse>({ ok: true })
    const event = { actor: { kind: 'staff' as const, staffId },
      payload: { type: 'question.quote_requested' as const, questionId, staffId } }
    const saved = await deps.engine.submit([event], (latest) => {
      const current = own(latest.questions, questionId)
      const currentTarget = current && quoteEnquiryTarget(latest, current, deps.directory, deps.clock.now().getTime())
      return current?.status === 'open' && currentTarget?.ticket.id === target.ticket.id &&
        currentTarget.contractorId === target.contractorId && !currentTarget.outstanding
    })
    if (saved.length > 0) return c.json<OkResponse>({ ok: true })
    const latest = deps.engine.world()
    const current = own(latest.questions, questionId)
    const outstanding = current && quoteEnquiryTarget(latest, current, deps.directory, deps.clock.now().getTime())
    return outstanding?.ticket.id === target.ticket.id && outstanding.contractorId === target.contractorId && outstanding.outstanding
      ? c.json<OkResponse>({ ok: true }) : conflict(c)
  }))

  on(app, 'staffQuestionAnswer', staffOnly(deps, async (c, staffId, owner) => {
    const questionId = schema.parseId(schema.ids.question, c.req.param('questionId'))
    const question = own(deps.engine.world().questions, questionId)
    if (questionId === undefined || question === undefined) return fail(c, 'not_found')
    const body = await readJson(c, schema.staffAnswer)
    if (!body.ok) return body.response
    if (question.status !== 'open') return conflict(c)
    if (!validServiceVoucherAnswer(question, body.data) || !scopeFits(deps, body.data.store.scope)) return fail(c, 'invalid_request')
    const { value, decision, amount, ...rest } = body.data
    const payload: EventPayload = {
      type: 'question.answered',
      questionId,
      staffId,
      ...rest,
      ...(value === undefined ? {} : { value }),
      ...(decision === undefined ? {} : { decision }),
      ...(amount === undefined ? {} : { amount }),
    }
    return submitOk(c, deps, staffId, payload, (latest) => {
      const current = own(latest.questions, questionId)
      if (current?.status !== 'open') return false
      const now = deps.clock.now().getTime()
      return validServiceVoucherAnswer(current, payload) &&
        permitsServiceVoucherDelivery(latest, current, staffId, owner, deps.tokens.hasActiveStaffSession) &&
        canAnswerQuote(current, payload, now, awaitsQuote(latest, current, deps.directory, now))
    })
  }))
}

function registerCaseActions(app: Hono<AppEnv>, ctx: RouteContext): void {
  const { deps } = ctx
  const caseOf = (c: Context<AppEnv>) => {
    const caseId = schema.parseId(schema.ids.case, c.req.param('caseId'))
    return own(deps.engine.world().cases, caseId) === undefined ? undefined : caseId
  }

  async function submitOwned(c: Context<AppEnv>, id: CaseId, staffId: StaffId, ownerId: StaffId, payload: EventPayload, chatReturn = false) {
    let alreadySaved = false
    const permitted = (world: WorldState) => {
      const item = own(world.cases, id)
      if (!item) return false
      if (payload.type === 'staff.message_sent') {
        const existing = item.transcript.find(message => message.id === payload.messageId)
        if (existing) {
          alreadySaved = existing.from === 'staff' && existing.text === payload.text
          return false
        }
      }
      const control = caseControl(deps, item.owner, ownerId)
      if (chatReturn && !callLifecycle(deps.engine.eventsOfCase(id)).deskChat) return false
      if (payload.type === 'case.taken_over' && payload.via === 'chat') {
        const events = deps.engine.eventsOfCase(id)
        if (!callLifecycle(events).callId && latestReview(events)?.status === 'review') return false
      }
      return control === 'mine' || (payload.type === 'case.taken_over' && control === 'available')
    }
    const saved = await deps.engine.submit([{ actor: {kind: 'staff', staffId}, payload }], permitted)
    return saved.length || alreadySaved ? c.json<OkResponse>({ok:true}) : conflict(c)
  }

  on(app, 'staffTakeover', staffOnly(deps, async (c, staffId, owner) => {
    const caseId = caseOf(c)
    if (caseId === undefined) return fail(c, 'not_found')
    const body = await readJson(c, schema.staffTakeover)
    if (!body.ok) return body.response
    return submitOwned(c, caseId, staffId, owner, { type: 'case.taken_over', caseId, staffId: owner, ...body.data })
  }))

  on(app, 'staffReturn', staffOnly(deps, async (c, staffId, owner) => {
    const caseId = caseOf(c)
    if (caseId === undefined) return fail(c, 'not_found')
    const body = await readJson(c, schema.staffReturn)
    if (!body.ok) return body.response
    const note = body.data.note
    return submitOwned(c, caseId, staffId, owner, { type: 'case.returned_to_agent', caseId, staffId, ...(note && { note }) }, body.data.via === 'chat')
  }))

  on(app, 'staffMessage', staffOnly(deps, async (c, staffId, owner) => {
    const caseId = caseOf(c)
    if (caseId === undefined) return fail(c, 'not_found')
    const body = await readJson(c, schema.staffMessage)
    if (!body.ok) return body.response
    const { requestId, text } = body.data
    const messageId = requestId
      ? asId<MessageId>('msg_' + createHash('sha256').update(JSON.stringify([caseId, owner, requestId])).digest('hex'))
      : deps.ids.next('message')
    return submitOwned(c, caseId, staffId, owner, { type: 'staff.message_sent', caseId, staffId, messageId, text })
  }))
}

function registerKnowledgeAndRules(app: Hono<AppEnv>, ctx: RouteContext): void {
  const { deps } = ctx

  on(app, 'staffKnowledgeAdd', staffOnly(deps, async (c, staffId) => {
    const body = await readJson(c, schema.staffKnowledgeAdd)
    if (!body.ok) return body.response
    const { key, value, scope, note } = body.data
    if (!scopeFits(deps, scope)) return fail(c, 'invalid_request')
    const replaces = superseded(deps.engine.world(), key, scope)
    return submitOk(c, deps, staffId, {
      type: 'knowledge.stored',
      knowledgeId: deps.ids.next('knowledge'),
      kind: 'fact',
      key,
      value,
      scope,
      author: { kind: 'staff', staffId },
      trust: 'confirmed',
      ...(replaces === undefined ? {} : { supersedes: replaces }),
      ...(note === undefined || note === '' ? {} : { note }),
    })
  }))

  on(app, 'staffKnowledgeRetire', staffOnly(deps, async (c, staffId) => {
    const knowledgeId = schema.parseId(schema.ids.knowledge, c.req.param('knowledgeId'))
    const entry = own(deps.engine.world().knowledge, knowledgeId)
    if (knowledgeId === undefined || entry === undefined) return fail(c, 'not_found')
    const body = await readJson(c, schema.staffKnowledgeRetire)
    if (!body.ok) return body.response
    if (entry.retired) return conflict(c)
    return submitOk(c, deps, staffId, { type: 'knowledge.retired', knowledgeId, staffId, reason: body.data.reason })
  }))

  on(app, 'staffRuleDecide', staffOnly(deps, async (c, staffId) => {
    const ruleProposalId = schema.parseId(schema.ids.ruleProposal, c.req.param('ruleProposalId'))
    const proposal = own(deps.engine.world().ruleProposals, ruleProposalId)
    if (ruleProposalId === undefined || proposal === undefined) return fail(c, 'not_found')
    const body = await readJson(c, schema.staffRuleDecide)
    if (!body.ok) return body.response
    if (proposal.status !== 'proposed') return conflict(c)
    return submitOk(c, deps, staffId, { type: 'rule.decided', ruleProposalId, staffId, approved: body.data.approved })
  }))
}

export function registerStaffRoutes(app: Hono<AppEnv>, ctx: RouteContext): void {
  registerSession(app, ctx)
  registerViews(app, ctx)
  registerQuestions(app, ctx)
  registerCaseActions(app, ctx)
  registerKnowledgeAndRules(app, ctx)
}
