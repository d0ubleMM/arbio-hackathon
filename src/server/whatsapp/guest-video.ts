import { createHmac } from 'node:crypto'
import { Hono } from 'hono'
import { z } from 'zod'
import type { CaseId, CaseState, HttpDeps, Reservation } from '@core/contracts'
import { liveCaseAccessible } from '@core/live-access'
import { requestsHumanCall } from '../../shared/human-call-intent'
import { readJson } from '../http/body'
import { limit } from '../http/guards'
import type { AppEnv } from '../http/types'
import type { WhatsAppConfig } from './provider'
import type { WhatsAppStore } from './store'
import type { VideoInviteBinding, VideoInvites } from './video-invites'

/** Identifies the case chosen on the booking page. The reference cannot start a camera. */
function requestRef(secret: string, stay: Reservation, cs: CaseState) {
  return createHmac('sha256', secret)
    .update(JSON.stringify(['whatsapp-video-request', stay.id, stay.guestId, stay.unitId, cs.id]))
    .digest('base64url')
    .slice(0, 16)
}
const requestPattern =
  /^(?:Video-Hilfe für mein Anliegen|Video help for my issue) \(Arbio ([A-Za-z0-9_-]{16})\)$/u
export function videoRequestRef(text: string) {
  return requestPattern.exec(text)?.[1]
}

export function guestVideo(
  deps: HttpDeps,
  db: WhatsAppStore,
  cfg: WhatsAppConfig,
  invites: VideoInvites,
) {
  function eligible(cs: CaseState | undefined, stay: Reservation | undefined): cs is CaseState {
    return (
      !!cs &&
      !!stay &&
      cs.reservationId === stay.id &&
      !!cs.guestId &&
      cs.guestId === stay.guestId &&
      deps.config.features.liveInspection &&
      liveCaseAccessible(cs, deps.directory, deps.clock.now())
    )
  }
  function pairedGuestPhone(stay: Reservation) {
    const phone = db.pairedStay(stay.id, stay.guestId)
    if (
      !phone ||
      cfg.crewPhones?.has(phone) ||
      (cfg.sandbox && (cfg.testPhone !== phone || cfg.testStay !== stay.id))
    )
      return
    return phone
  }
  function valid(binding: VideoInviteBinding) {
    const cs = deps.engine.world().cases[binding.caseId]
    const stay = deps.directory.getReservation(binding.reservationId)
    return (
      !!stay &&
      eligible(cs, stay) &&
      stay.unitId === binding.unitId &&
      stay.guestId === binding.guestId &&
      invites.matchesPhone(binding, pairedGuestPhone(stay))
    )
  }
  return {
    request(stay: Reservation, cs: CaseState) {
      if (!eligible(cs, stay) || (cfg.sandbox && (cfg.testStay !== stay.id || !cfg.testPhone))) return
      const ref = requestRef(deps.config.secrets.app, stay, cs)
      const message = cs.language.startsWith('de') ? 'Video-Hilfe für mein Anliegen' : 'Video help for my issue'
      const request = `${message} (Arbio ${ref})`
      const phone = db.pairedStay(stay.id, stay.guestId)
      if (phone && !pairedGuestPhone(stay)) return
      const pair = phone ? undefined : db.invite(stay.id, stay.guestId, +deps.clock.now(), true)
      const chat = `https://wa.me/${cfg.whatsappNumber}?text=`
      return {
        step: pair ? ('pair' as const) : ('request' as const),
        url: chat + encodeURIComponent(pair ? `START ${pair}\n${request}` : request),
        ...(pair && cfg.sandbox && cfg.joinPhrase ? { sandboxJoinUrl: chat + encodeURIComponent(cfg.joinPhrase) } : {}),
      }
    },
    requestedCase(stay: Reservation, ref: string) {
      return Object.values(deps.engine.world().cases).find(
        (cs) => eligible(cs, stay) && requestRef(deps.config.secrets.app, stay, cs) === ref,
      )
    },
    invite(cs: CaseState, phone: string, outboxRef: string) {
      const stay = deps.directory.getReservation(cs.reservationId)
      if (!stay || !eligible(cs, stay) || pairedGuestPhone(stay) !== phone) return
      const token = invites.issue({
        phone,
        outboxRef,
        caseId: cs.id,
        reservationId: stay.id,
        guestId: stay.guestId,
        unitId: stay.unitId,
      })
      if (!token) return
      const url = new URL('/live/', deps.config.publicBaseUrl)
      url.searchParams.set('lang', cs.language.startsWith('de') ? 'de' : 'en')
      url.hash = new URLSearchParams({ invite: token }).toString()
      return url.href
    },
    valid,
    sender(caseId: CaseId) {
      const cs = deps.engine.world().cases[caseId]
      const stay = cs && deps.directory.getReservation(cs.reservationId)
      return stay && eligible(cs, stay) ? pairedGuestPhone(stay) : undefined
    },
  }
}

const input = z.strictObject({ invite: z.string().regex(/^[A-Za-z0-9_-]{43}$/), attempt: z.uuid() })
export interface VideoTeamAudio {
  available(caseId: CaseId): boolean
  selection(caseId: CaseId): string | null
  open(caseId: CaseId, ref: string, selection: string | null, authorized: () => boolean): Promise<string | undefined>
}
export function guestVideoStart(
  deps: HttpDeps,
  invites: VideoInvites,
  valid: (binding: VideoInviteBinding) => boolean,
  teamAudio?: VideoTeamAudio,
  base: '/api/guest-video/whatsapp' | '/api/guest-video/browser' = '/api/guest-video/whatsapp',
  mayAssist: (binding: VideoInviteBinding) => boolean = () => true,
) {
  const app = new Hono<AppEnv>()
  const validStart = (binding: VideoInviteBinding) => valid(binding) && mayAssist(binding)
  app.use(base + '/*', async (c, next) => {
    c.header('cache-control', 'no-store')
    c.header('referrer-policy', 'no-referrer')
    const origin = c.req.header('origin')
    if (c.req.header('sec-fetch-site') === 'cross-site' || (origin && origin !== new URL(deps.config.publicBaseUrl).origin))
      return c.json({ ok: false }, 403)
    await next()
  })
  app.post(base + '/team', async (c) => {
    const body = await readJson(c, input)
    if (!body.ok) return body.response
    if (!teamAudio) return c.json({ ok: false }, 503)
    const { invite, attempt } = body.data
    const grant = invites.handoff(invite, attempt, valid)
    if (!grant || grant.audioSelection === undefined) return c.json({ ok: false }, 403)
    const { caseId, reservationId } = grant.binding
    const limited = limit(c, deps, 'guest:' + reservationId, 1)
    if (limited) return limited
    const latest = () => deps.engine.world().cases[caseId]?.liveSession
    const live = latest()
    if (live?.sessionId !== grant.sessionId) return c.json({ ok: false }, 409)
    // The socket closes the camera before the inspection report enters the engine.
    if (live.status === 'started') return c.json({ pending: true }, 202)
    const authorized = () => {
      const current = latest()
      return (
        invites.handoff(invite, attempt, valid)?.ref === grant.ref &&
        current?.sessionId === grant.sessionId &&
        current.status === 'completed' &&
        current.endReason === 'needs_human'
      )
    }
    if (!authorized()) return c.json({ ok: false }, 409)
    const token = await teamAudio.open(caseId, grant.ref, grant.audioSelection, authorized)
    return token && authorized() ? c.json({ ok: true, token }) : c.json({ ok: false }, 409)
  })
  app.post(base + '/start', async (c) => {
    const body = await readJson(c, input)
    if (!body.ok) return body.response
    const { invite, attempt } = body.data
    const bindingForLimit = invites.inspect(invite, validStart)
    if (!bindingForLimit) return c.json({ ok: false }, 403)
    const limited = limit(c, deps, 'guest:' + bindingForLimit.reservationId, 1)
    if (limited) return limited
    const claim = invites.claim(invite, attempt, validStart)
    if (claim.kind === 'denied') return c.json({ ok: false }, 403)
    if (claim.kind === 'pending') return c.json({ ok: false }, 503)
    const { binding } = claim
    if (claim.kind === 'replay') {
      if (!deps.engine.isLiveSessionActive?.(binding.caseId, claim.session.sessionId))
        return c.json({ ok: false }, 409)
      const receipt = invites.handoff(invite, attempt, valid)
      return c.json({ ok: true, sessionToken: claim.session.sessionToken,
        ...(receipt?.audioSelection !== undefined && teamAudio?.available(binding.caseId) &&
          teamAudio.selection(binding.caseId) === receipt.audioSelection && { teamAudio: true }) })
    }
    let result: Awaited<ReturnType<typeof deps.engine.startLiveSession>>
    const audioSelection = teamAudio?.available(binding.caseId) ? teamAudio.selection(binding.caseId) : undefined
    const mayOfferAudio = () => audioSelection !== undefined && teamAudio?.available(binding.caseId) === true &&
      teamAudio.selection(binding.caseId) === audioSelection
    try {
      result = await deps.engine.startLiveSession({
        caseId: binding.caseId,
        onlyIfIdle: true,
        requestsTeamAudio: base === '/api/guest-video/browser' ? requestsHumanCall :
          audioSelection === undefined ? undefined : text => requestsHumanCall(text) && mayOfferAudio(),
        authorized: () => validStart(binding),
        shouldStart: () => !!invites.inspect(invite, validStart),
        finalizeStart: (session) => invites.settle(invite, attempt, session, audioSelection),
      })
    } catch {
      // An uncertain provider result must not create a second session on retry.
      return c.json({ ok: false }, 503)
    }
    if (!result.ok) {
      invites.fail(invite, attempt)
      return c.json({ ok: false }, result.reason === 'already_active' ? 409 : 403)
    }
    return c.json({ ok: true, sessionToken: result.sessionToken,
      ...(mayOfferAudio() && { teamAudio: true }) })
  })
  return app
}
