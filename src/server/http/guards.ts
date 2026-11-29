import { guestOwnsCase } from '@core/guest-access'
import type { Context } from 'hono'
import { getCookie } from 'hono/cookie'
import type { CaseId, CaseState, HttpDeps, QuestionAnswered, QuestionState, ReservationId, StaffId, ViewDeps, WorldState } from '@core/contracts'
import { isServiceVoucherApproval, isServiceVoucherDelivery } from '@core/contracts/service-recovery'
import type { AppEnv } from './types'
import { fail, rateLimited } from './respond'
import { ids, parseId } from './schemas'
import { COST } from './costs'

export { COST } from './costs'

/** Same name as the voice call routes expect (src/server/voice-handover/routes.ts). */
export const STAFF_COOKIE = 'arbio_staff'

/**
 * Cost of a back-office login against the login's own bucket (RouteContext.loginLimiter, LOGIN_RATE in app.ts).
 * - attempt: every attempt, right or wrong, against the bucket of the client address (IPv6: its /64). An address
 *   whose bucket is empty is refused before the passcode is looked at.
 * - failure: only a wrong passcode, against one bucket for all addresses. It never refuses the right passcode,
 *   so wrong guesses from many addresses cannot lock the team out; when it is empty the guesser gets 429 and
 *   the log says that someone is guessing.
 * The price of never locking out the right passcode: nothing counts guesses across addresses any more. What
 * limits a guesser is the budget per address, which is only as good as the address the tunnel reports
 * (cloudflared sets cf-connecting-ip itself), and the length of the passcode.
 */
export const LOGIN_COST = { attempt: 2, failure: 1 } as const

export function viewDeps(deps: HttpDeps, ownerId?: StaffId): ViewDeps {
  return {
    directory: deps.directory, playbooks: deps.playbooks, policyRules: deps.policyRules, clock: deps.clock,
    ...(ownerId && { staffViewer: { ownerId, members: deps.staff, canReclaim: (id: StaffId) => deps.tokens.hasActiveStaffSession?.(id) === false } }),
  }
}

/**
 * The entry of a state map for an id that came from a request. Only the map's own entries count: "constructor",
 * "toString" and the like pass the id pattern, and a plain lookup would answer them with a member of
 * Object.prototype instead of undefined.
 */
export function own<K extends string, V>(map: Readonly<Record<K, V>>, key: K | undefined): V | undefined {
  return key !== undefined && Object.hasOwn(map, key) ? map[key] : undefined
}

export function validServiceVoucherAnswer(question: QuestionState, answer: Pick<QuestionAnswered, 'decision' | 'amount' | 'store'>): boolean {
  if (isServiceVoucherDelivery(question)) {
    return answer.decision !== undefined && answer.amount === undefined &&
      answer.store.as === 'none' && answer.store.scope.level === 'case'
  }
  return !isServiceVoucherApproval(question.subject) || answer.decision !== undefined
}

/** A voucher already approved by policy is offered by the operator currently responsible for its case. */
export function permitsServiceVoucherDelivery(
  world: WorldState,
  question: QuestionState,
  staffId: StaffId,
  ownerId: StaffId,
  hasActiveStaffSession: HttpDeps['tokens']['hasActiveStaffSession'],
): boolean {
  if (!isServiceVoucherDelivery(question)) return true
  const owner = own(world.cases, question.caseIds[0])?.owner
  return owner !== undefined && (owner.kind === 'agent' || owner.staffId === ownerId ||
    owner.staffId === staffId || hasActiveStaffSession?.(owner.staffId) === false)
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
  const caseState = own(deps.engine.world().cases, caseId)
  if (caseId === undefined || caseState === undefined || !guestOwnsCase(caseState,deps.directory.getReservation(grant.reservationId))) {
    return { ok: false, response: fail(c, 'not_found') }
  }
  return { ok: true, reservationId: grant.reservationId, caseId, caseState }
}

export type StaffGrant = { ok: true; staffId: StaffId; sessionRef?: string } | { ok: false; response: Response }

/** A valid session cookie, and for anything that changes state the header the back-office client sets. */
export function staffGrant(c: Context<AppEnv>, deps: HttpDeps, options: { mutating: boolean }): StaffGrant {
  if (options.mutating && c.req.header('x-requested-with') !== 'backoffice') return { ok: false, response: fail(c, 'forbidden') }
  const sessionId = getCookie(c, STAFF_COOKIE)
  const session = sessionId === undefined ? undefined : deps.tokens.verifyStaffSession(sessionId)
  if (session === undefined) return { ok: false, response: fail(c, 'unauthorized') }
  const limited = limit(c, deps, `staff:${session.staffId}`, options.mutating ? COST.write : COST.read)
  if (limited !== undefined) return { ok: false, response: limited }
  return { ok: true, ...session }
}
