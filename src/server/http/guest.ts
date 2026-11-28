import type { Context, Hono } from 'hono'
import type {
  Actor,
  CaseId,
  CaseState,
  EventPayload,
  GuestLiveStartResponse,
  GuestMediaResponse,
  HttpDeps,
  NewEvent,
  OkResponse,
  ReservationId,
  WorldState,
} from '@core/contracts'
import type { z } from 'zod'
import type { AppEnv, RouteContext } from './types'
import { mediaType, readJson, readLimited } from './body'
import { COST, guestCaseGrant, guestGrant, viewDeps } from './guards'
import { serveMedia } from './media'
import { conflict, fail } from './respond'
import { on } from './route'
import * as schema from './schemas'
import { viewStream } from './sse'

/** Path of the live engine's WebSocket (live/src/ws.ts default, attached in src/server/index.ts). */
export const LIVE_SOCKET_PATH = '/live/ws'
/** Where the composition root serves the live inspection page (live/client); it reads ?token= and ?lang=. */
export const LIVE_PAGE_PATH = '/live/'

const guestActor = (reservationId: ReservationId): Actor => ({ kind: 'guest', reservationId })

function guestCaseJson(c: Context<AppEnv>, deps: HttpDeps, caseId: CaseId): Response {
  return c.json(deps.core.visibility.guestCase(deps.engine.world(), caseId, viewDeps(deps)))
}

/** Appends the guest's events and answers with the guest's view of the case after the loop went quiet. */
async function submitAndView(c: Context<AppEnv>, deps: HttpDeps, reservationId: ReservationId, caseId: CaseId, payloads: EventPayload[]): Promise<Response> {
  const actor = guestActor(reservationId)
  const events: NewEvent[] = payloads.map((payload) => ({ actor, payload }))
  await deps.engine.submit(events)
  return guestCaseJson(c, deps, caseId)
}

/** Fact keys the agent asked this guest about: the open ask and every earlier question in the chat. */
function askedFactKeys(world: WorldState, caseState: CaseState, deps: HttpDeps): Set<string> {
  const keys = new Set<string>()
  for (const entry of caseState.transcript) {
    if (entry.from === 'agent' && entry.relatesTo?.factKey !== undefined) keys.add(entry.relatesTo.factKey)
  }
  const ask = deps.core.visibility.guestCase(world, caseState.id, viewDeps(deps)).pendingAsk
  if (ask?.kind === 'answer') keys.add(ask.factKey)
  return keys
}

type Answer = z.infer<typeof schema.guestAnswer>
type FindingAnswer = Extract<Answer, { kind: 'finding' }>

type AnswerOutcome = { ok: true; payload: EventPayload } | { ok: false; refusal: 'not_found' | 'conflict' }

const accept = (payload: EventPayload): AnswerOutcome => ({ ok: true, payload })
/** The answer refers to something this guest was never asked or shown. */
const NOT_ASKED: AnswerOutcome = { ok: false, refusal: 'conflict' }

/**
 * "Ist es das?" for one finding. The media must be one of this case's media that the guest may see (the fold
 * applies finding.confirmed to the event's case only); otherwise the same 404 as for unknown media, so a guest
 * cannot probe other reservations' media ids. An index the analysis does not have was never shown.
 */
function findingOutcome(answer: FindingAnswer, caseState: CaseState, world: WorldState, deps: HttpDeps): AnswerOutcome {
  const media = caseState.media.find((item) => item.mediaId === answer.mediaId)
  if (media === undefined || !deps.core.visibility.guestMayReadMedia(world, caseState.reservationId, answer.mediaId)) {
    return { ok: false, refusal: 'not_found' }
  }
  if (answer.index >= (media.analysis?.findings.length ?? 0)) return NOT_ASKED
  return accept({ type: 'finding.confirmed', caseId: caseState.id, mediaId: answer.mediaId, index: answer.index, confirmed: answer.confirmed })
}

/**
 * The event an answer stands for. A guest cannot answer a question that was not asked, accept compensation
 * that was not offered or report on a step that was not suggested.
 */
function answerOutcome(answer: Answer, caseState: CaseState, world: WorldState, deps: HttpDeps): AnswerOutcome {
  const caseId = caseState.id
  switch (answer.kind) {
    case 'fact':
      if (!askedFactKeys(world, caseState, deps).has(answer.factKey)) return NOT_ASKED
      return accept({
        type: 'guest.message_received',
        caseId,
        messageId: deps.ids.next('message'),
        text: answer.label,
        via: 'chat',
        mediaIds: [],
        structured: { factKey: answer.factKey, value: answer.value },
      })
    case 'self_help_result':
      if (!caseState.selfHelp.some((attempt) => attempt.stepId === answer.stepId)) return NOT_ASKED
      return accept({ type: 'self_help.result', caseId, stepId: answer.stepId, worked: answer.worked, via: 'guest_report' })
    case 'resolution':
      return accept(
        answer.note === undefined || answer.note === ''
          ? { type: 'resolution.reported', caseId, worked: answer.worked }
          : { type: 'resolution.reported', caseId, worked: answer.worked, note: answer.note },
      )
    case 'human_offer':
      if (caseState.humanOffer === undefined) return NOT_ASKED
      return accept({ type: 'human.offer_answered', caseId, accepted: answer.accepted })
    case 'compensation':
      if (!caseState.compensation.some((item) => item.ruleId === answer.ruleId && item.status === 'offered')) return NOT_ASKED
      return accept({ type: 'compensation.answered', caseId, ruleId: answer.ruleId, accepted: answer.accepted })
    case 'finding':
      return findingOutcome(answer, caseState, world, deps)
  }
}

function registerCaseRoutes(app: Hono<AppEnv>, ctx: RouteContext): void {
  const { deps } = ctx

  on(app, 'guestHome', (c) => {
    const grant = guestGrant(c, deps, COST.read)
    if (!grant.ok) return grant.response
    return c.json(deps.core.visibility.guestHome(deps.engine.world(), grant.reservationId, viewDeps(deps)))
  })

  on(app, 'guestOpenCase', async (c) => {
    const grant = guestGrant(c, deps, COST.write)
    if (!grant.ok) return grant.response
    const body = await readJson(c, schema.guestOpenCase)
    if (!body.ok) return body.response
    const caseId = await deps.engine.openCase({
      reservationId: grant.reservationId,
      channel: 'web',
      source: 'guest',
      ...(body.data.language === undefined ? {} : { language: body.data.language }),
    })
    if (body.data.text === undefined) return guestCaseJson(c, deps, caseId)
    return submitAndView(c, deps, grant.reservationId, caseId, [
      { type: 'guest.message_received', caseId, messageId: deps.ids.next('message'), text: body.data.text, via: 'chat', mediaIds: [] },
    ])
  })

  on(app, 'guestCase', (c) => {
    const grant = guestCaseGrant(c, deps, COST.read)
    return grant.ok ? guestCaseJson(c, deps, grant.caseId) : grant.response
  })

  on(app, 'guestCaseStream', (c) => {
    const grant = guestCaseGrant(c, deps, COST.read)
    if (!grant.ok) return grant.response
    const { caseId, reservationId } = grant
    const token = c.req.param('token') ?? ''
    let seenSeq = -1
    return viewStream(c, {
      engine: deps.engine,
      logger: deps.logger,
      event: 'view',
      pingMs: ctx.options.pingMs,
      render: (world) => {
        if (world.cases[caseId]?.reservationId !== reservationId) throw new Error('case gone')
        return deps.core.visibility.guestCase(world, caseId, viewDeps(deps))
      },
      touches: (_batch, world) => {
        const lastSeq = world.cases[caseId]?.lastSeq ?? -1
        const touched = lastSeq !== seenSeq
        seenSeq = lastSeq
        return touched
      },
      // A link that stops being valid (stay over, link revoked) ends an open stream too.
      stillAllowed: () => deps.tokens.verifyGuestToken(token)?.reservationId === reservationId,
    })
  })

  on(app, 'guestMessage', async (c) => {
    const grant = guestCaseGrant(c, deps, COST.write)
    if (!grant.ok) return grant.response
    const body = await readJson(c, schema.guestMessage)
    if (!body.ok) return body.response
    return submitAndView(c, deps, grant.reservationId, grant.caseId, [
      { type: 'guest.message_received', caseId: grant.caseId, messageId: deps.ids.next('message'), text: body.data.text, via: 'chat', mediaIds: [] },
    ])
  })

  on(app, 'guestAnswer', async (c) => {
    const grant = guestCaseGrant(c, deps, COST.write)
    if (!grant.ok) return grant.response
    const body = await readJson(c, schema.guestAnswer)
    if (!body.ok) return body.response
    const outcome = answerOutcome(body.data, grant.caseState, deps.engine.world(), deps)
    if (!outcome.ok) return outcome.refusal === 'not_found' ? fail(c, 'not_found') : conflict(c)
    return submitAndView(c, deps, grant.reservationId, grant.caseId, [outcome.payload])
  })

  on(app, 'guestPlanConfirm', async (c) => {
    const grant = guestCaseGrant(c, deps, COST.write)
    if (!grant.ok) return grant.response
    const body = await readJson(c, schema.guestPlanConfirm)
    if (!body.ok) return body.response
    const plan = grant.caseState.plan
    const askIds = new Set(plan?.asks.map((ask) => ask.id) ?? [])
    const current = plan !== undefined && plan.planId === body.data.planId && plan.version === body.data.version && plan.status === 'proposed'
    if (!current || !Object.keys(body.data.answers).every((key) => askIds.has(key))) return conflict(c)
    return submitAndView(c, deps, grant.reservationId, grant.caseId, [
      { type: 'plan.confirmed', caseId: grant.caseId, planId: body.data.planId, version: body.data.version, answers: body.data.answers },
    ])
  })

  on(app, 'guestPlanCorrect', async (c) => {
    const grant = guestCaseGrant(c, deps, COST.write)
    if (!grant.ok) return grant.response
    const body = await readJson(c, schema.guestPlanCorrect)
    if (!body.ok) return body.response
    const plan = grant.caseState.plan
    if (plan === undefined || plan.planId !== body.data.planId || plan.version !== body.data.version || plan.status === 'superseded') return conflict(c)
    return submitAndView(c, deps, grant.reservationId, grant.caseId, [
      { type: 'plan.correction_requested', caseId: grant.caseId, planId: body.data.planId, version: body.data.version, text: body.data.text },
    ])
  })

  on(app, 'guestHuman', async (c) => {
    const grant = guestCaseGrant(c, deps, COST.write)
    if (!grant.ok) return grant.response
    const body = await readJson(c, schema.empty)
    if (!body.ok) return body.response
    return submitAndView(c, deps, grant.reservationId, grant.caseId, [{ type: 'human.requested', caseId: grant.caseId }])
  })
}

function registerVerificationAndLive(app: Hono<AppEnv>, ctx: RouteContext): void {
  const { deps } = ctx

  on(app, 'guestVerificationStart', async (c) => {
    const grant = guestCaseGrant(c, deps, COST.verification)
    if (!grant.ok) return grant.response
    const body = await readJson(c, schema.guestVerificationStart)
    if (!body.ok) return body.response
    const result = await deps.engine.startVerification({ caseId: grant.caseId, purpose: body.data.purpose })
    return c.json<OkResponse>({ ok: result.ok })
  })

  on(app, 'guestVerificationCheck', async (c) => {
    const grant = guestCaseGrant(c, deps, COST.verification)
    if (!grant.ok) return grant.response
    const body = await readJson(c, schema.guestVerificationCheck)
    if (!body.ok) return body.response
    const result = await deps.engine.checkVerification({ caseId: grant.caseId, purpose: body.data.purpose, code: body.data.code })
    return c.json<OkResponse>(result.reason === undefined ? { ok: result.ok } : { ok: result.ok, reason: result.reason })
  })

  on(app, 'guestLiveStart', async (c) => {
    const grant = guestCaseGrant(c, deps, COST.write)
    if (!grant.ok) return grant.response
    if (!deps.config.features.liveInspection) return fail(c, 'unavailable')
    const body = await readJson(c, schema.empty)
    if (!body.ok) return body.response
    const result = await deps.engine.startLiveSession({ caseId: grant.caseId })
    const response: GuestLiveStartResponse = result.ok
      ? { ok: true, sessionToken: result.sessionToken, socketPath: LIVE_SOCKET_PATH, pagePath: LIVE_PAGE_PATH }
      : { ok: false, reason: result.reason }
    return c.json(response)
  })
}

/** "1" or "0"; a missing header means not captured live. undefined for anything else. */
function headerFlag(value: string | undefined): boolean | undefined {
  if (value === '1') return true
  if (value === '0' || value === undefined) return false
  return undefined
}

function registerMedia(app: Hono<AppEnv>, ctx: RouteContext): void {
  const { deps } = ctx

  on(app, 'guestMedia', async (c) => {
    const grant = guestCaseGrant(c, deps, COST.upload)
    if (!grant.ok) return grant.response
    const kind = schema.mediaKind.safeParse(c.req.header('x-media-kind'))
    const capturedLive = headerFlag(c.req.header('x-captured-live'))
    const durationHeader = c.req.header('x-duration-seconds')
    const duration = durationHeader === undefined ? undefined : schema.durationSeconds.safeParse(durationHeader)
    const declaredMime = mediaType(c.req.header('content-type'))
    if (!kind.success || capturedLive === undefined || duration?.success === false || declaredMime === '') return fail(c, 'invalid_request')
    const body = await readLimited(c.req.raw, deps.policyRules.media.maxUploadBytes)
    if (!body.ok) return fail(c, body.reason === 'too_large' ? 'too_large' : 'invalid_request')
    const checked = deps.uploadValidator.validate({ bytes: body.bytes, declaredMime, kind: kind.data })
    if (!checked.ok) return c.json<GuestMediaResponse>({ ok: false, reason: checked.reason })
    const result = await deps.engine.ingestGuestMedia({
      caseId: grant.caseId,
      bytes: body.bytes,
      declaredMime,
      kind: kind.data,
      capturedLive,
      ...(duration?.success === true ? { durationSeconds: duration.data } : {}),
    })
    return c.json<GuestMediaResponse>(result.ok ? { ok: true, mediaId: result.mediaId } : { ok: false, reason: result.reason })
  })

  on(app, 'guestMediaRead', async (c) => {
    const grant = guestGrant(c, deps, COST.read)
    if (!grant.ok) return grant.response
    const mediaId = schema.parseId(schema.ids.media, c.req.param('mediaId'))
    if (mediaId === undefined || !deps.core.visibility.guestMayReadMedia(deps.engine.world(), grant.reservationId, mediaId)) {
      return fail(c, 'not_found')
    }
    return serveMedia(c, deps.media, mediaId)
  })
}

export function registerGuestRoutes(app: Hono<AppEnv>, ctx: RouteContext): void {
  registerCaseRoutes(app, ctx)
  registerVerificationAndLive(app, ctx)
  registerMedia(app, ctx)
}
