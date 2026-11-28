import type { Context } from 'hono'
import { getCookie } from 'hono/cookie'
import type { CaseId, CaseState, HttpDeps, ReservationId, StaffId, ViewDeps } from '@core/contracts'
import type { AppEnv } from './types'
import { fail, rateLimited } from './respond'
import { ids, parseId } from './schemas'

/** Same name as the voice call routes expect (src/server/voice-handover/routes.ts). */
export const STAFF_COOKIE = 'arbio_staff'

/** Cost of one request against the shared token bucket, by kind of work. */
export const COST = {
  read: 1,
  write: 2,
  upload: 10,
  verification: 10,
  login: 50,
  /** Against one bucket for all addresses: forwarded addresses can be forged behind a tunnel. */
  loginOverall: 10,
} as const

export function viewDeps(deps: HttpDeps): ViewDeps {
  return { directory: deps.directory, playbooks: deps.playbooks, policyRules: deps.policyRules, clock: deps.clock }
}

/** undefined when the request may go on, otherwise the 429 response. */
export function limit(c: Context<AppEnv>, deps: HttpDeps, key: string, cost: number): Response | undefined {
  const taken = deps.rateLimiter.take(key, cost)
  return taken.ok ? undefined : rateLimited(c, taken.retryAfterSeconds)
}

export type GuestGrant = { ok: true; reservationId: ReservationId } | { ok: false; response: Response }

/** Verifies the link token first, then spends from the reservation's bucket. */
export function guestGrant(c: Context<AppEnv>, deps: HttpDeps, cost: number): GuestGrant {
  const access = deps.tokens.verifyGuestToken(c.req.param('token') ?? '')
  if (access === undefined) return { ok: false, response: fail(c, 'unauthorized') }
  const limited = limit(c, deps, `guest:${access.reservationId}`, cost)
  if (limited !== undefined) return { ok: false, response: limited }
  return { ok: true, reservationId: access.reservationId }
}

export type GuestCaseGrant =
  | { ok: true; reservationId: ReservationId; caseId: CaseId; caseState: CaseState }
  | { ok: false; response: Response }

/**
 * A case of this reservation. A malformed id, an unknown case and another reservation's case all get the
 * same 404, so a guest cannot probe which case ids exist.
 */
export function guestCaseGrant(c: Context<AppEnv>, deps: HttpDeps, cost: number): GuestCaseGrant {
  const grant = guestGrant(c, deps, cost)
  if (!grant.ok) return grant
  const caseId = parseId(ids.case, c.req.param('caseId'))
  const caseState = caseId === undefined ? undefined : deps.engine.world().cases[caseId]
  if (caseId === undefined || caseState === undefined || caseState.reservationId !== grant.reservationId) {
    return { ok: false, response: fail(c, 'not_found') }
  }
  return { ok: true, reservationId: grant.reservationId, caseId, caseState }
}

export type StaffGrant = { ok: true; staffId: StaffId } | { ok: false; response: Response }

/** A valid session cookie, and for anything that changes state the header the back-office client sets. */
export function staffGrant(c: Context<AppEnv>, deps: HttpDeps, options: { mutating: boolean }): StaffGrant {
  if (options.mutating && c.req.header('x-requested-with') !== 'backoffice') return { ok: false, response: fail(c, 'forbidden') }
  const sessionId = getCookie(c, STAFF_COOKIE)
  const session = sessionId === undefined ? undefined : deps.tokens.verifyStaffSession(sessionId)
  if (session === undefined) return { ok: false, response: fail(c, 'unauthorized') }
  const limited = limit(c, deps, `staff:${session.staffId}`, options.mutating ? COST.write : COST.read)
  if (limited !== undefined) return { ok: false, response: limited }
  return { ok: true, staffId: session.staffId }
}
