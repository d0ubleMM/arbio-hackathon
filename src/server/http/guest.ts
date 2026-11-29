import { completionReply, requestsWorkCheckRenewal } from '@core/guest-turns'
import { currentCompensationEntry, guestPlanSteps, canVerifyCompensation, currentServiceVoucher } from '../../core/compensation-request'
import type { Context, Hono } from 'hono'
import type {
  Actor,
  CaseId,
  CaseState,
  EventId,
  EventPayload,
  GuestCaseView,
  GuestVideoEntry,
  GuestMediaResponse,
  GuestMessageReceived,
  HttpDeps,
  NewEvent,
  OkResponse,
  ReservationId,
  WorldState,
} from '@core/contracts'
import type { z } from 'zod'
import type { AppEnv, RouteContext } from './types'
import { mediaType, readJson, readLimited } from './body'
import { COST, guestCaseGrant, guestGrant, limit, own, viewDeps } from './guards'
import { guestOwnsCase } from '@core/guest-access'
import { hasOpenFieldWork, selfHelpMayResolve } from '@core/ticket-desk'
import { liveCaseAccessible } from '@core/live-access'
import { detectGuestEmergency } from '@core/guest-emergency'
import { requestsHumanCall } from '@shared/human-call-intent'
import { handedToTeam } from '@core/visibility/shared'
import { callLifecycle } from '../voice-handover/coordinator'
import { latestReview } from '../voice-handover/proposal'
import { acceptsServiceReply, serviceBookingAllows, serviceReplyContext, serviceReplyTo } from '@core/service-recovery/state'
import { SERVICE_VOUCHER } from '@core/contracts/service-recovery'
import { hasServiceCallback } from '@core/service-recovery/service'
import { guestContact } from '../whatsapp/contact'
import { caseReleases } from '@core/visibility/guest-releases'
import { grantRelease, registerGuestRelease } from './guest-release'
import { serveMedia } from './media'
import { conflict, fail, rateLimited } from './respond'
import { on } from './route'
import * as schema from './schemas'
import { createStreamSlots, viewStream } from './sse'

/** Path of the live engine's WebSocket (live/src/ws.ts default, attached in src/server/index.ts). */
export const LIVE_SOCKET_PATH = '/live/ws'
/** Where the composition root serves the live inspection page (live/client); it reads ?token= and ?lang=. */
export const LIVE_PAGE_PATH = '/live/'

/**
 * Case streams one guest link may hold open at once. One more ends the oldest. The number leaves room for a
 * link that several people open at the same time (a demo link on a few phones), not for hundreds.
 */
export const MAX_STREAMS_PER_RESERVATION = 16
/**
 * Uploads that may be in flight at once: being received, or received and waiting for the engine, which works
 * on one at a time (transcoding and analysis take seconds). Each holds its whole body in memory.
 */
export const MAX_UPLOADS_IN_FLIGHT = { perReservation: 6, overall: 12 } as const
/** Photos, videos and voice messages a guest can add to one case. Stills of a live session do not count. */
export { MAX_GUEST_MEDIA_PER_CASE } from '../engine/media-budget'
import { MAX_GUEST_MEDIA_PER_CASE } from '../engine/media-budget'

const guestActor = (reservationId: ReservationId): Actor => ({ kind: 'guest', reservationId })

function withVideoAvailability(deps: HttpDeps, world: WorldState, view: GuestCaseView): GuestCaseView {
  const item = own(world.cases, view.caseId)
  if (!item || !deps.config.features.liveInspection || !liveCaseAccessible(item, deps.directory, deps.clock.now())) return view
  if (deps.guestBrowserVideo) return handedToTeam(item) ? view : { ...view, browserVideoAvailable: true }
  return deps.guestWhatsApp?.videoEntry && deps.guestWhatsApp.available(item.reservationId) ? { ...view, whatsappVideoAvailable: true } : view
}

function caseView(deps: HttpDeps, world: WorldState, caseId: CaseId): GuestCaseView {
  return withVideoAvailability(deps, world, deps.core.visibility.guestCase(world, caseId, viewDeps(deps)))
}

function guestCaseJson(c: Context<AppEnv>, deps: HttpDeps, caseId: CaseId): Response {
  return c.json(caseView(deps, deps.engine.world(), caseId))
}

function currentCaseAccessError(c: Context<AppEnv>, deps: HttpDeps, reservationId: ReservationId, caseId: CaseId): Response | undefined {
  if (!guestOwnsCase(own(deps.engine.world().cases, caseId), deps.directory.getReservation(reservationId))) return fail(c, 'not_found')
  if (deps.tokens.verifyGuestToken(c.req.param('token') ?? '')?.reservationId !== reservationId) return fail(c, 'unauthorized')
}

/** Appends the guest's events and answers with the guest's view of the case after the loop went quiet. */
async function submitAndView(c: Context<AppEnv>, deps: HttpDeps, reservationId: ReservationId, caseId: CaseId, payloads: EventPayload[], when?: (world: WorldState) => boolean): Promise<Response> {
  const actor = guestActor(reservationId)
  const events: NewEvent[] = payloads.map((payload) => ({ actor, payload }))
  const token = c.req.param('token') ?? ''
  const current = (world:WorldState) => deps.tokens.verifyGuestToken(token)?.reservationId === reservationId &&
    guestOwnsCase(own(world.cases,caseId),deps.directory.getReservation(reservationId)) && (!when || when(world))
  const written = await deps.engine.submit(events, current, { atomic: events.length > 1 })
  const refused = currentCaseAccessError(c, deps, reservationId, caseId)
  if (refused) return refused
  if (written.length === 0) return conflict(c)
  return guestCaseJson(c, deps, caseId)
}

/** Only a new request made during the same assistant-owned episode may ring the desk. */
function callRequestRevision(deps: HttpDeps, world: WorldState, caseId: CaseId): number | undefined {
  const current = own(world.cases, caseId)
  if (!current || current.status === 'resolved' || handedToTeam(current)) return undefined
  const history = deps.engine.eventsOfCase(caseId)
  const call = callLifecycle(history)
  if (call.phase === 'assistant' && latestReview(history)?.status !== 'review') return call.phaseRevision
}

async function submitGuestText(c: Context<AppEnv>, deps: HttpDeps, reservationId: ReservationId, caseId: CaseId, text: string, checkId?: EventId) {
  const message: GuestMessageReceived = { type: 'guest.message_received', caseId, messageId: deps.ids.next('message'), text, via: 'chat', mediaIds: [], serviceReply: false }
  if (detectGuestEmergency(text)) return submitAndView(c, deps, reservationId, caseId, [message])
  if (requestsWorkCheckRenewal(text)) {
    const view = caseView(deps, deps.engine.world(), caseId)
    if (view.handledBy === 'team') return fail(c, 'completion_unavailable')
    if (!view.renewWorkCheckText && view.pendingAsk?.kind !== 'resolution') return fail(c, 'completion_unavailable')
    const result = await submitAndView(c, deps, reservationId, caseId, [message])
    if (!result.ok) return result
    return caseView(deps, deps.engine.world(), caseId).pendingAsk?.kind === 'resolution' ? result : fail(c, 'completion_unavailable')
  }
  const worked = completionReply(text)
  if (checkId && worked !== undefined) {
    const matches = (world: WorldState) => {
      const current = world.cases[caseId]
      return !!current && resolutionAnswerMatches({ kind: 'resolution', checkId, worked }, current, world, deps)
    }
    const answer = await submitAndView(c, deps, reservationId, caseId, [message, { type: 'resolution.reported', caseId, worked }], matches)
    if (answer.status !== 409 || matches(deps.engine.world())) return answer
    if (worked) return fail(c, 'completion_changed')
    const issuedHere = deps.engine.eventsOfCase(caseId).some(event => event.id === checkId &&
      event.payload.type === 'resolution.check_sent' && event.payload.caseId === caseId && event.payload.ticketIds.length > 0)
    if (!issuedHere) return fail(c, 'completion_changed')
    const reference = 'resolution/' + checkId
    const alreadyRecorded = (world: WorldState) => world.cases[caseId]?.transcript.some(turn =>
      turn.relatesTo?.workCheckKey === reference && turn.from === 'guest' && turn.text === text)
    const note = await submitAndView(c, deps, reservationId, caseId, [{ ...message, supersededWorkCheck: reference }],
      world => !alreadyRecorded(world))
    return note.status === 409 && alreadyRecorded(deps.engine.world()) ? guestCaseJson(c, deps, caseId) : note
  }
  const current = own(deps.engine.world().cases, caseId)
  const nativePending = () => deps.guestWhatsApp?.pendingCallback?.(reservationId) === true
  const serviceReply = current && serviceReplyContext(current, nativePending())
  if (current && serviceReply && serviceReplyTo(current, { ...message, serviceReply })) {
    return submitAndView(c, deps, reservationId, caseId, [{ ...message, serviceReply }], world => {
      const latest = own(world.cases, caseId)
      return latest !== undefined && serviceBookingAllows(latest, deps.directory.getReservation(reservationId)) &&
        acceptsServiceReply(latest) && latest.serviceFollowUp?.phase === serviceReply.phase && latest.serviceFollowUp.at === serviceReply.at &&
        !!serviceReply.nativeCallbackPending === nativePending()
    })
  }
  const callback = guestContact(text) === 'callback'
  const callbackAlreadyRequested = (world: WorldState) => {
    if (!callback) return false
    const stay = deps.directory.getReservation(reservationId)
    return nativePending() || (!!stay && hasServiceCallback(world, stay))
  }
  if (callbackAlreadyRequested(deps.engine.world())) return guestCaseJson(c, deps, caseId)
  const revision = requestsHumanCall(text) ? callRequestRevision(deps, deps.engine.world(), caseId) : undefined
  if (revision !== undefined) {
    const stillEligible = (world: WorldState) => callRequestRevision(deps, world, caseId) === revision && !callbackAlreadyRequested(world)
    // Request first: schedule the handover before any secondary inference from this message.
    const result = await submitAndView(c, deps, reservationId, caseId, [{ type: 'human.requested', caseId }, message], stillEligible)
    if (result.status !== 409 || stillEligible(deps.engine.world())) return result
    if (callbackAlreadyRequested(deps.engine.world())) return guestCaseJson(c, deps, caseId)
    // Ownership changed while queued. Retain the original chat line without ringing the desk twice.
  }
  return submitAndView(c, deps, reservationId, caseId, [message])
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
  if (media === undefined || !deps.core.visibility.guestMayReadMedia(world, caseState.reservationId, answer.mediaId, deps.directory.getReservation(caseState.reservationId)?.guestId)) {
    return { ok: false, refusal: 'not_found' }
  }
  if (answer.index >= (media.analysis?.findings.length ?? 0)) return NOT_ASKED
  return accept({ type: 'finding.confirmed', caseId: caseState.id, mediaId: answer.mediaId, index: answer.index, confirmed: answer.confirmed })
}

function resolutionAnswerMatches(answer: Extract<Answer, { kind: 'resolution' }>, c: CaseState, world: WorldState, deps: HttpDeps): boolean {
  if (!answer.checkId && !c.resolution.workCheck && !hasOpenFieldWork(world, c)) return true
  const ask = deps.core.visibility.guestCase(world, c.id, viewDeps(deps)).pendingAsk
  if (ask?.kind !== 'resolution') return false
  if (!ask.checkId) return !answer.checkId && selfHelpMayResolve(world, c)
  if (answer.checkId !== undefined) return answer.checkId === ask.checkId
  // An older client cannot identify its displayed question. A second check could be a different repair.
  const checks = deps.engine.eventsOfCase(c.id).filter(event => event.payload.type === 'resolution.check_sent' && event.payload.caseId === c.id)
  return checks.length === 1 && checks[0]?.id === ask.checkId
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
      if (!resolutionAnswerMatches(answer, caseState, world, deps)) return NOT_ASKED
      return accept(
        answer.note === undefined || answer.note === ''
          ? { type: 'resolution.reported', caseId, worked: answer.worked }
          : { type: 'resolution.reported', caseId, worked: answer.worked, note: answer.note },
      )
    case 'human_offer':
      if (caseState.humanOffer === undefined) return NOT_ASKED
      return accept({ type: 'human.offer_answered', caseId, accepted: answer.accepted })
    case 'compensation':
      if (caseState.status === 'resolved' && (answer.ruleId !== SERVICE_VOUCHER || !currentServiceVoucher(caseState, 'offered'))) return NOT_ASKED
      if (!caseState.compensation.some(item => item.ruleId === answer.ruleId && item.status === 'offered' &&
        (!answer.accepted || currentCompensationEntry(caseState, item)))) return NOT_ASKED
      return accept({ type: 'compensation.answered', caseId, ruleId: answer.ruleId, accepted: answer.accepted })
    case 'finding':
      return findingOutcome(answer, caseState, world, deps)
  }
}

function registerCaseRoutes(app: Hono<AppEnv>, ctx: RouteContext): void {
  const { deps } = ctx
  const streams = createStreamSlots(MAX_STREAMS_PER_RESERVATION)

  on(app, 'guestHome', (c) => {
    const grant = guestGrant(c, deps, COST.read)
    if (!grant.ok) return grant.response
    const world = deps.engine.world()
    const home = deps.core.visibility.guestHome(world, grant.reservationId, viewDeps(deps))
    return c.json({ ...home, ...(deps.guestWhatsApp?.available(grant.reservationId) && { whatsappAvailable: true }),
      cases: home.cases.map(view => withVideoAvailability(deps, world, view)) })
  })

  on(app, 'guestWhatsApp', c => {
    const grant = guestGrant(c, deps, COST.write)
    if (!grant.ok) return grant.response
    const url = deps.guestWhatsApp?.invite(grant.reservationId)
    return url ? c.json({ url }) : fail(c, 'not_found')
  })

  on(app, 'guestOpenCase', async (c) => {
    const grant = guestGrant(c, deps, COST.write)
    if (!grant.ok) return grant.response
    const body = await readJson(c, schema.guestOpenCase)
    if (!body.ok) return body.response
    const token = c.req.param('token') ?? ''
    const expectedGuestId = deps.directory.getReservation(grant.reservationId)?.guestId
    if (!expectedGuestId || deps.tokens.verifyGuestToken(token)?.reservationId !== grant.reservationId) return fail(c,'unauthorized')
    const caseId = await deps.engine.openCase({
      expectedGuestId, reservationId: grant.reservationId,
      channel: 'web',
      source: 'guest',
      ...(body.data.language === undefined ? {} : { language: body.data.language }),
    }).catch(error => {
      if (deps.tokens.verifyGuestToken(token)?.reservationId !== grant.reservationId || deps.directory.getReservation(grant.reservationId)?.guestId !== expectedGuestId) return undefined
      throw error
    })
    if (!caseId || deps.tokens.verifyGuestToken(token)?.reservationId !== grant.reservationId) return fail(c,'unauthorized')
    if (body.data.text === undefined) return guestCaseJson(c, deps, caseId)
    return submitGuestText(c, deps, grant.reservationId, caseId, body.data.text)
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
        if (!guestOwnsCase(own(world.cases, caseId),deps.directory.getReservation(reservationId))) throw new Error('case gone')
        return caseView(deps, world, caseId)
      },
      touches: (_batch, world) => {
        const lastSeq = own(world.cases, caseId)?.lastSeq ?? -1
        const touched = lastSeq !== seenSeq
        seenSeq = lastSeq
        return touched
      },
      // A link that stops being valid (stay over, link revoked) ends an open stream too.
      stillAllowed: () => deps.tokens.verifyGuestToken(token)?.reservationId === reservationId && guestOwnsCase(own(deps.engine.world().cases,caseId),deps.directory.getReservation(reservationId)),
      slot: { slots: streams, key: reservationId },
    })
  })

  on(app, 'guestMessage', async (c) => {
    const grant = guestCaseGrant(c, deps, COST.write)
    if (!grant.ok) return grant.response
    const body = await readJson(c, schema.guestMessage)
    if (!body.ok) return body.response
    return submitGuestText(c, deps, grant.reservationId, grant.caseId, body.data.text, body.data.checkId)
  })

  on(app, 'guestAnswer', async (c) => {
    const grant = guestCaseGrant(c, deps, COST.write)
    if (!grant.ok) return grant.response
    const body = await readJson(c, schema.guestAnswer)
    if (!body.ok) return body.response
    const outcome = answerOutcome(body.data, grant.caseState, deps.engine.world(), deps)
    if (!outcome.ok) return outcome.refusal === 'not_found' ? fail(c, 'not_found') : conflict(c)
    const answer = body.data
    // A withdrawal or a second acceptance can arrive while another command holds the engine.
    const when = answer.kind === 'compensation' || answer.kind === 'resolution' ? (world: WorldState) => {
      const current = world.cases[grant.caseId]
      if (!current) return false
      if (answer.kind === 'resolution' && current.resolution.workCheck?.id !== grant.caseState.resolution.workCheck?.id) return false
      return answerOutcome(answer, current, world, deps).ok
    } : undefined
    return submitAndView(c, deps, grant.reservationId, grant.caseId, [outcome.payload], when)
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
    const playbook = grant.caseState.playbookId ? deps.playbooks.byId[grant.caseState.playbookId] : undefined
    if (plan.steps.length && !guestPlanSteps(grant.caseState, playbook).length) return conflict(c)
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
    const { caseId, reservationId } = grant
    const revision = callRequestRevision(deps, deps.engine.world(), caseId)
    const currentView = () => currentCaseAccessError(c, deps, reservationId, caseId) ?? guestCaseJson(c, deps, caseId)
    if (revision === undefined) return currentView()
    const stillEligible = (world: WorldState) => callRequestRevision(deps, world, caseId) === revision
    const response = await submitAndView(c, deps, reservationId, caseId, [{ type: 'human.requested', caseId }], stillEligible)
    if (response.status === 409 && !stillEligible(deps.engine.world())) return currentView()
    return response
  })
}

function registerVerificationAndLive(app: Hono<AppEnv>, ctx: RouteContext): void {
  const { deps } = ctx

  on(app, 'guestVerificationStart', async (c) => {
    const grant = guestCaseGrant(c, deps, COST.verification)
    if (!grant.ok) return grant.response
    const body = await readJson(c, schema.guestVerificationStart)
    if (!body.ok) return body.response
    const { purpose } = body.data
    if (purpose === 'accept_compensation' && !canVerifyCompensation(grant.caseState)) return conflict(c)
    // A code is sent only where the case asks for one: a check for this purpose that is open, or that failed and
    // may be tried again. A link holder cannot start checks nobody asked for (each one is an event in the log
    // and a message to the phone on the booking).
    const asked = grant.caseState.verifications.some((item) => item.purpose === purpose && item.status !== 'passed')
    const canRefresh = purpose === 'reveal_access_secret' && caseReleases(deps.engine.world(), grant.caseState, deps.directory, deps.clock.now())
      .some(item => item.name !== 'wifi_password' || !!deps.policyRules.systemActions.share_wifi_credentials.verification)
    if (!asked && !canRefresh) return conflict(c)
    // "Send again" is allowed, but not as fast as a script can ask: per case and purpose.
    const limited = limit(c, deps, `verify:${grant.caseId}:${purpose}`, COST.verificationStart)
    if (limited !== undefined) return limited
    const token = c.req.param('token') ?? ''
    const result = await deps.engine.startVerification({ caseId: grant.caseId, purpose },
      () => deps.tokens.verifyGuestToken(token)?.reservationId === grant.reservationId)
    return c.json<OkResponse>({ ok: result.ok })
  })

  on(app, 'guestVerificationCheck', async (c) => {
    const grant = guestCaseGrant(c, deps, COST.verification)
    if (!grant.ok) return grant.response
    const body = await readJson(c, schema.guestVerificationCheck)
    if (!body.ok) return body.response
    if (body.data.purpose === 'accept_compensation' && !canVerifyCompensation(grant.caseState)) return conflict(c)
    const token = c.req.param('token') ?? ''
    const result = await deps.engine.checkVerification({ caseId: grant.caseId, purpose: body.data.purpose, code: body.data.code },
      () => deps.tokens.verifyGuestToken(token)?.reservationId === grant.reservationId)
    if (result.ok && body.data.purpose === 'reveal_access_secret') await grantRelease(c, deps, grant)
    return c.json<OkResponse>(result.reason === undefined ? { ok: result.ok } : { ok: result.ok, reason: result.reason })
  })

  on(app, 'guestLiveStart', async (c) => {
    const grant = guestCaseGrant(c, deps, COST.write)
    if (!grant.ok) return grant.response
    if (!deps.config.features.liveInspection) return fail(c, 'unavailable')
    const body = await readJson(c, schema.empty)
    if (!body.ok) return body.response
    // Recheck after reading the request. A booking correction can change the guest or apartment mid-request.
    const { caseId, reservationId } = grant
    const denied = currentCaseAccessError(c, deps, reservationId, caseId)
    if (denied) return denied
    if (!liveCaseAccessible(own(deps.engine.world().cases, caseId), deps.directory, deps.clock.now())) return fail(c, 'unavailable')
    const entry = deps.guestBrowserVideo
      ? deps.guestBrowserVideo(c.req.param('token') ?? '', caseId)
      : deps.guestWhatsApp?.available(reservationId) && deps.guestWhatsApp.videoEntry?.(reservationId, caseId)
    return entry ? c.json<GuestVideoEntry>(entry) : fail(c, 'unavailable')
  })
}

/** "1" or "0"; a missing header means not captured live. undefined for anything else. */
function headerFlag(value: string | undefined): boolean | undefined {
  if (value === '1') return true
  if (value === '0' || value === undefined) return false
  return undefined
}

/**
 * Counts the uploads in flight, per reservation and overall. take() returns the function that gives the place
 * back, or undefined when there is none.
 */
function createUploadSlots(max: { perReservation: number; overall: number }): { take(reservationId: ReservationId): (() => void) | undefined } {
  const inFlight = new Map<ReservationId, number>()
  let overall = 0
  return {
    take(reservationId) {
      const mine = inFlight.get(reservationId) ?? 0
      if (mine >= max.perReservation || overall >= max.overall) return undefined
      inFlight.set(reservationId, mine + 1)
      overall += 1
      let released = false
      return () => {
        if (released) return
        released = true
        overall -= 1
        const left = (inFlight.get(reservationId) ?? 1) - 1
        if (left <= 0) inFlight.delete(reservationId)
        else inFlight.set(reservationId, left)
      }
    },
  }
}

function registerMedia(app: Hono<AppEnv>, ctx: RouteContext): void {
  const { deps } = ctx
  const uploads = createUploadSlots(MAX_UPLOADS_IN_FLIGHT)

  on(app, 'guestMedia', async (c) => {
    const grant = guestCaseGrant(c, deps, COST.upload)
    if (!grant.ok) return grant.response
    const kind = schema.mediaKind.safeParse(c.req.header('x-media-kind'))
    const capturedLive = headerFlag(c.req.header('x-captured-live'))
    const durationHeader = c.req.header('x-duration-seconds')
    const duration = durationHeader === undefined ? undefined : schema.durationSeconds.safeParse(durationHeader)
    const declaredMime = mediaType(c.req.header('content-type'))
    if (!kind.success || capturedLive === undefined || duration?.success === false || declaredMime === '') return fail(c, 'invalid_request')
    if (kind.data === 'audio' && deps.localSpeechAvailable === false) return fail(c, 'speech_unavailable')
    const nativePending = () => deps.guestWhatsApp?.pendingCallback?.(grant.reservationId) === true
    const followUp = kind.data === 'audio' && serviceBookingAllows(grant.caseState, deps.directory.getReservation(grant.reservationId))
      ? serviceReplyContext(grant.caseState, nativePending()) : undefined
    const resolvedFollowUp = grant.caseState.status === 'resolved'
    const allows = (current: CaseState) => {
      if ((current.status === 'resolved') !== resolvedFollowUp || resolvedFollowUp && !followUp) return false
      return !followUp || (serviceBookingAllows(current, deps.directory.getReservation(grant.reservationId)) &&
        acceptsServiceReply(current) && current.serviceFollowUp?.phase === followUp.phase &&
        current.serviceFollowUp.at === followUp.at && !!followUp.nativeCallbackPending === nativePending())
    }
    if (!allows(grant.caseState)) return c.json<GuestMediaResponse>({ ok: false, reason: 'unknown_case' })
    if (grant.caseState.media.filter((item) => item.origin === 'guest').length >= MAX_GUEST_MEDIA_PER_CASE) {
      return c.json<GuestMediaResponse>({ ok: false, reason: 'too_many' })
    }
    // The place is taken before a single byte of the body is read and kept until the engine has answered.
    const release = uploads.take(grant.reservationId)
    if (release === undefined) return rateLimited(c, 2)
    try {
      const body = await readLimited(c.req.raw, deps.policyRules.media.maxUploadBytes)
      if (!body.ok) return fail(c, body.reason === 'too_large' ? 'too_large' : 'invalid_request')
      const checked = deps.uploadValidator.validate({ bytes: body.bytes, declaredMime, kind: kind.data })
      if (!checked.ok) return c.json<GuestMediaResponse>({ ok: false, reason: checked.reason })
      const result = await deps.engine.ingestGuestMedia({
        caseId: grant.caseId,
        bytes: body.bytes,
        serviceReply: followUp ?? false,
        declaredMime,
        kind: kind.data,
        // What the guest's device says about itself (taken with the in-app camera or picked from the gallery).
        // The server cannot check it; views must present it as the device's statement, not as a finding.
        capturedLive,
        ...(duration?.success === true ? { durationSeconds: duration.data } : {}),
      }, world => {
        const current = own(world.cases, grant.caseId)
        return deps.tokens.verifyGuestToken(c.req.param('token') ?? '')?.reservationId === grant.reservationId &&
          !!current && guestOwnsCase(current,deps.directory.getReservation(grant.reservationId)) && allows(current) &&
          current.resolution.reopenCount === grant.caseState.resolution.reopenCount
      })
      if (!result.ok && result.reason === 'processing_busy') return rateLimited(c, 5)
      return c.json<GuestMediaResponse>(result.ok ? { ok: true, mediaId: result.mediaId } : { ok: false, reason: result.reason })
    } finally {
      release()
    }
  })

  on(app, 'guestMediaRead', async (c) => {
    const grant = guestGrant(c, deps, COST.read)
    if (!grant.ok) return grant.response
    const mediaId = schema.parseId(schema.ids.media, c.req.param('mediaId'))
    const booking = deps.directory.getReservation(grant.reservationId)
    if (!booking || mediaId === undefined || !deps.core.visibility.guestMayReadMedia(deps.engine.world(), grant.reservationId, mediaId,booking.guestId)) {
      return fail(c, 'not_found')
    }
    const response = await serveMedia(c, deps.media, mediaId)
    return deps.tokens.verifyGuestToken(c.req.param('token') ?? '')?.reservationId === grant.reservationId ? response : fail(c,'unauthorized')
  })
}

export function registerGuestRoutes(app: Hono<AppEnv>, ctx: RouteContext): void {
  registerGuestRelease(app, ctx.deps)
  registerCaseRoutes(app, ctx)
  registerVerificationAndLive(app, ctx)
  registerMedia(app, ctx)
  const { deps } = ctx
  on(app, 'mediaSigned', async (c) => {
    const mediaId = schema.parseId(schema.ids.media, c.req.param('mediaId'))
    const query = c.req.query()
    const access = mediaId === undefined ? undefined : deps.tokens.verifyMediaAccess(mediaId, { exp: query.exp, aud: query.aud, sig: query.sig })
    if (mediaId === undefined || access === undefined) return fail(c, 'not_found')
    return serveMedia(c, deps.media, mediaId, 'short')
  })
}
