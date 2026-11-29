import { createHash, randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { isVonageError } from '../../adapters/vonage/errors'
import { currentCompensationEntry } from '../../core/compensation-request'
import { asId, isoTime, type CaseId, type QuestionId, type StaffId } from '../../core/contracts/ids'
import { isServiceVoucherApproval, SERVICE_VOUCHER } from '../../core/contracts/service-recovery'
import type {
  CaseState, Directory, NewEvent, PolicyRules, QuestionAnswered, QuestionState, RateLimiter, Redactor, WorldState,
} from '../../core/contracts'
import { policyApi } from '../../core/policy'
import { serviceBookingAllows } from '../../core/service-recovery/state'
import { normalizeE164 } from '../directory'
import { MainOwnershipError, mainCaseFor } from './main-ownership'
import { pilotStaffToken } from './staff-cookie'
import type { PilotStore } from './store'
import type { PilotVerifyProvider } from './verify-provider'

const purpose = 'accept_compensation' as const
const actions = ['approve', 'reject', 'offer', 'done'] as const
type Action = typeof actions[number]
const staffInput = z.strictObject({ action: z.enum(actions), note: z.string().trim().max(1000).optional() })
const guestInput = z.strictObject({ accepted: z.boolean() })
const checkInput = z.strictObject({ challengeId: z.uuid(), code: z.string().regex(/^\d{6}$/) })
const ttl = 5 * 60_000
class Rejected extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 429 | 503, readonly code: string) { super(code) }
}
const fail = (status: Rejected['status'], code: string): never => { throw new Rejected(status, code) }
const digest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

export function createPilotServiceActions(deps: {
  store: PilotStore
  directory: Pick<Directory, 'getReservation' | 'getGuest'>
  policyRules: PolicyRules
  redactor: Redactor
  rateLimiter: RateLimiter
  origin: string
  verification?: PilotVerifyProvider
  refreshOwnership(id: CaseId): Promise<void>
  guestView(id: CaseId): unknown
}) {
  const { store, directory, policyRules } = deps
  const provider = deps.verification?.mode === 'vonage' && !deps.verification.testReservationId
    ? deps.verification.verification : undefined
  const now = () => isoTime(store.clock.now())
  const routes = new Hono()
  type Challenge = { id: string; scope: string; requestId: string; expires: number; attempts: number; checking: boolean }
  const challenges = new Map<CaseId, Challenge>()
  const starting = new Set<CaseId>()

  function findCase(world: WorldState, id: CaseId) {
    const c = Object.hasOwn(world.cases, id) ? world.cases[id] : undefined
    if (!c) return fail(404, 'unknown_case')
    return c
  }

  function booking(c: CaseState) {
    const stay = directory.getReservation(c.reservationId)
    return stay && serviceBookingAllows(c, stay) ? stay : undefined
  }

  function voucher(c: CaseState) {
    const item = c.compensation.find(entry => entry.ruleId === SERVICE_VOUCHER && currentCompensationEntry(c, entry))
    const limit = policyRules.money.serviceRecoveryVoucher
    if (!item || !limit || !Number.isSafeInteger(item.requested.amountMinor) ||
        item.requested.amountMinor <= 0 || item.requested.currency !== limit.currency) return
    if (item.amount && (!Number.isSafeInteger(item.amount.amountMinor) ||
        item.amount.amountMinor <= 0 || item.amount.amountMinor > limit.amountMinor ||
        item.amount.amountMinor > item.requested.amountMinor || item.amount.currency !== limit.currency)) return
    return item
  }

  function recipient(c: CaseState) {
    const stay = booking(c)
    if (!provider || !stay) return
    const phone = deps.verification?.recipient(stay.id)
    const bookingPhone = directory.getGuest(stay.guestId)?.phoneE164
    if (phone && bookingPhone && normalizeE164(bookingPhone) === phone && /^\+[1-9]\d{6,14}$/.test(phone)) return phone
  }

  function consent(c: CaseState, world: WorldState, freshProof = false) {
    const stay = booking(c)
    if (!stay) return
    // A purpose pass from a different offer cannot authorize this voucher.
    const subjectCase = freshProof ? c : { ...c, verifications: c.verifications.filter(check => check.purpose !== purpose) }
    return policyApi.evaluate({ subject: { kind: 'guest_consent', purpose }, case: subjectCase, reservation: stay, world, rules: policyRules, now: now() })
  }

  function voucherView(c: CaseState, world: WorldState) {
    if (mainCaseFor(c) || !booking(c)) return
    const item = voucher(c)
    if (!item?.amount || (item.status !== 'offered' && item.status !== 'accepted' && item.status !== 'declined')) return
    const verdict = item.status === 'offered' ? consent(c, world) : undefined
    return { status: item.status, amount: item.amount, canAccept: verdict?.outcome === 'allow',
      verificationAvailable: verdict?.outcome === 'needs_guest_verification' && Boolean(recipient(c)) }
  }

  function staffOwnsService(c: CaseState, staffId: StaffId) {
    return c.owner.kind !== 'staff' || c.owner.staffId === staffId || !store.tokens.hasActiveStaffSession(c.owner.staffId)
  }

  function questionView(question: QuestionState, c: CaseState, staffId: StaffId) {
    if (!staffOwnsService(c, staffId) || mainCaseFor(c) || question.caseIds.length !== 1 || question.caseIds[0] !== c.id) return
    const key = question.bundleKey
    const item = voucher(c)
    if (key === 'service/voucher/' + c.id && isServiceVoucherApproval(question.subject) &&
        question.team === policyRules.money.approvalTeam && item?.status === 'proposed' && question.amount) {
      const choices: Action[] = booking(c) ? ['approve', 'reject'] : ['reject']
      return { kind: 'voucher_approval' as const, actions: choices, amount: question.amount }
    }
    if (question.subject.kind !== 'free') return
    if (key === 'service/deliver-voucher/' + c.id && item?.status === 'approved' && item.amount && booking(c))
      return { kind: 'voucher_delivery' as const, actions: ['offer'] as Action[], amount: item.amount }
    if (key === 'service/make-right/' + c.id || key === 'service/callback/' + c.reservationId || key.startsWith('service/fault/') ||
        key.startsWith('service/review/' + c.id + '/'))
      return { kind: 'task' as const, actions: ['done'] as Action[] }
  }

  function allowGuest(world: WorldState, id: CaseId, token: string) {
    const grant = store.tokens.verifyGuestToken(token)
    if (!grant) return fail(401, 'invalid_link')
    const c = findCase(world, id)
    if (!store.guestCanAccessCase(c, grant.reservationId)) return fail(404, 'unknown_case')
    if (mainCaseFor(c)) return fail(409, 'case_transferred')
    if (!booking(c)) return fail(409, 'booking_changed')
    return c
  }

  function answerVoucher(c: CaseState, accepted: boolean): NewEvent {
    return { actor: { kind: 'guest', reservationId: c.reservationId },
      payload: { type: 'compensation.answered', caseId: c.id, ruleId: SERVICE_VOUCHER, accepted } }
  }

  function verifyScope(c: CaseState, token: string, phone: string) {
    const item = voucher(c)
    return digest(c.id, c.reservationId, c.guestId, c.unitId, token, phone, item?.at, item?.amount)
  }

  function offeredForVerification(c: CaseState, world: WorldState) {
    if (voucher(c)?.status !== 'offered' || consent(c, world)?.outcome !== 'needs_guest_verification')
      return fail(409, 'offer_changed')
    const phone = recipient(c)
    if (!phone || !provider) return fail(503, 'verification_unavailable')
    return phone
  }

  function guestResponse(id: CaseId, token: string) {
    allowGuest(store.engine.world(), id, token)
    return deps.guestView(id)
  }

  function take(key: string) {
    if (!deps.rateLimiter.take('pilot-service:' + key).ok) fail(429, 'rate_limited')
  }

  const staffPath = '/api/pilot/cases/:id/service/questions/:questionId'
  const guestPath = '/api/g/:token/cases/:caseId/service/voucher'
  for (const path of [staffPath, guestPath, guestPath + '/verification/*'])
    routes.use(path, bodyLimit({ maxSize: 2048, onError: c => c.body(null, 413) }))
  routes.onError((error, c) => {
    if (error instanceof Rejected) return c.json({ error: error.code }, error.status)
    if (error instanceof MainOwnershipError) return c.json({ error: 'case_transferred' }, error.status)
    return c.json({ error: 'service_unavailable' }, 503)
  })
  routes.post(staffPath, async ctx => {
    if (ctx.req.header('x-requested-with') !== 'backoffice' ||
        (ctx.req.header('origin') && ctx.req.header('origin') !== deps.origin)) return ctx.body(null, 403)
    const token = pilotStaffToken(ctx)
    const session = store.tokens.verifyStaffSession(token ?? '')
    if (!session) return ctx.body(null, 401)
    const id = asId<CaseId>(ctx.req.param('id'))
    const qid = asId<QuestionId>(ctx.req.param('questionId'))
    take(session.staffId)
    const body = staffInput.safeParse(await ctx.req.json().catch(() => null))
    if (!body.success) return ctx.body(null, 400)
    const { action, note } = body.data
    const staffId = session.staffId
    await deps.refreshOwnership(id)
    await store.transact(world => {
      if (store.tokens.verifyStaffSession(token ?? '')?.staffId !== staffId) return fail(401, 'session_expired')
      const c = findCase(world, id)
      if (mainCaseFor(c)) return fail(409, 'case_transferred')
      const q = Object.hasOwn(world.questions, qid) ? world.questions[qid] : undefined
      if (!q || !staffOwnsService(c, staffId) || q.caseIds.length !== 1 || q.caseIds[0] !== id)
        return fail(404, 'unknown_question')
      if (q.status === 'answered' && q.answer?.staffId === staffId && (q.answer.decision ?? q.answer.value) === action) return []
      const view = questionView(q, c, staffId)
      if (q.status !== 'open' || !view?.actions.includes(action)) return fail(409, 'question_changed')
      const actor = { kind: 'staff', staffId } as const
      const redact = deps.redactor.forReservation(c.reservationId)
      const text = note ? redact(note).slice(0, 1000) : action
      const payload: QuestionAnswered = { type: 'question.answered', questionId: q.id, staffId, via: 'tap',
        answerText: text, understoodAs: text, store: { as: 'none', scope: { level: 'case' } },
        ...(action === 'approve' || action === 'reject'
          ? { decision: action, ...(action === 'approve' && { amount: view.amount }) }
          : { value: action }) }
      const events: NewEvent[] = [{ actor, payload }]
      const amount = voucher(c)?.amount
      if (action === 'offer' && amount) events.push({ actor,
        payload: { type: 'compensation.offered', caseId: c.id, ruleId: SERVICE_VOUCHER, amount } })
      return events
    })
    return ctx.json({ ok: true })
  })
  routes.post(guestPath, async ctx => {
    if (ctx.req.header('origin') !== deps.origin) return ctx.body(null, 403)
    const id = asId<CaseId>(ctx.req.param('caseId') ?? ''), token = ctx.req.param('token') ?? ''
    const first = allowGuest(store.engine.world(), id, token)
    take(first.reservationId)
    const body = guestInput.safeParse(await ctx.req.json().catch(() => null))
    if (!body.success) return ctx.body(null, 400)
    const { accepted } = body.data
    await deps.refreshOwnership(id)
    await store.transact(world => {
      const c = allowGuest(world, id, token), item = voucher(c)
      if (item?.status === (accepted ? 'accepted' : 'declined')) return []
      if (item?.status !== 'offered' || !item.amount) return fail(409, 'offer_changed')
      if (accepted && consent(c, world)?.outcome !== 'allow') return fail(409, 'verification_required')
      return [answerVoucher(c, accepted)]
    })
    return ctx.json(guestResponse(id, token))
  })
  routes.post(guestPath + '/verification/start', async ctx => {
    if (ctx.req.header('origin') !== deps.origin) return ctx.body(null, 403)
    if (!z.strictObject({}).safeParse(await ctx.req.json().catch(() => null)).success) return ctx.body(null, 400)
    const id = asId<CaseId>(ctx.req.param('caseId') ?? ''), token = ctx.req.param('token') ?? ''
    await deps.refreshOwnership(id)
    const world = store.engine.world(), c = allowGuest(world, id, token), phone = offeredForVerification(c, world)
    take(c.reservationId)
    const scope = verifyScope(c, token, phone)
    for (const [caseId, item] of challenges) if (item.expires <= Date.now()) challenges.delete(caseId)
    const existing = challenges.get(id)
    if (existing?.scope === scope && existing.attempts < policyRules.verification.maxAttempts)
      return ctx.json({ challengeId: existing.id, expiresAt: isoTime(new Date(existing.expires)) })
    if (starting.has(id) || starting.size >= 16 || challenges.size >= 128) return fail(429, 'verification_busy')
    starting.add(id)
    const effectId = store.ids.next('effect')
    try {
      await store.transact(current => {
        const cs = allowGuest(current, id, token)
        if (scope !== verifyScope(cs, token, offeredForVerification(cs, current))) return fail(409, 'offer_changed')
        const time = store.clock.now().getTime()
        const recent = Object.values(current.cases).flatMap(other =>
          other.reservationId === cs.reservationId || recipient(other) === phone ? store.engine.eventsOfCase(other.id)
            .filter(e => e.payload.type === 'verification.requested' && e.payload.purpose === purpose && time - Date.parse(e.at) < 3_600_000) : [])
        if (recent.length >= 3 || recent.some(event => event.payload.type === 'verification.requested' &&
            time - Date.parse(event.at) < ttl && !store.rejectedVoucherSms.has(event.payload.effectId))) return fail(429, 'resend_limited')
        return [{ actor: { kind: 'guest', reservationId: cs.reservationId },
          payload: { type: 'verification.requested', caseId: cs.id, purpose, channel: 'sms', effectId } }]
      })
      let requestId: string
      try {
        const started = await provider!.start({ toE164: phone, channel: 'sms', locale: c.language, brand: 'Arbio' })
        requestId = started.requestId
      } catch (error) {
        // A network timeout can follow a successful send. Keep its reservation until expiry in that case.
        if (isVonageError(error) && ['auth', 'payment', 'invalid_request', 'config'].includes(error.kind)) {
          store.rejectedVoucherSms.record(effectId)
        }
        return fail(503, 'verification_unavailable')
      }
      if (!requestId || requestId.length > 256) return fail(503, 'verification_unavailable')
      try {
        await deps.refreshOwnership(id)
        const current = store.engine.world(), cs = allowGuest(current, id, token)
        if (scope !== verifyScope(cs, token, offeredForVerification(cs, current))) return fail(409, 'offer_changed')
      } catch (error) {
        void provider!.cancel(requestId).catch(() => {})
        throw error
      }
      if ([...challenges.values()].some(item => item.requestId === requestId)) return fail(503, 'verification_unavailable')
      const challengeId = randomUUID()
      const expires = Date.now() + ttl
      challenges.set(id, { id: challengeId, scope, requestId, attempts: 0, checking: false, expires })
      return ctx.json({ challengeId, expiresAt: isoTime(new Date(expires)) })
    } finally { starting.delete(id) }
  })
  routes.post(guestPath + '/verification/check', async ctx => {
    if (ctx.req.header('origin') !== deps.origin) return ctx.body(null, 403)
    const data = checkInput.safeParse(await ctx.req.json().catch(() => null))
    if (!data.success) return ctx.body(null, 400)
    const id = asId<CaseId>(ctx.req.param('caseId') ?? ''), token = ctx.req.param('token') ?? ''
    await deps.refreshOwnership(id)
    const world = store.engine.world(), c = allowGuest(world, id, token)
    take(c.reservationId)
    if (voucher(c)?.status === 'accepted') return ctx.json(guestResponse(id, token))
    const p = challenges.get(id), phone = offeredForVerification(c, world)
    if (!p || p.id !== data.data.challengeId || p.scope !== verifyScope(c, token, phone)) return fail(403, 'invalid_challenge')
    if (p.expires <= Date.now()) return fail(410, 'challenge_expired')
    if (p.checking) return fail(409, 'verification_busy')
    if (p.attempts >= policyRules.verification.maxAttempts) return fail(429, 'attempts_exhausted')
    p.checking = true
    p.attempts++
    let verified = false
    try {
      const result = await provider!.check({ requestId: p.requestId, code: data.data.code })
      if (!result.ok) {
        if (result.reason === 'expired' || result.reason === 'not_found') {
          if (challenges.get(id) === p) challenges.delete(id)
          return fail(410, 'challenge_expired')
        }
        if (result.reason === 'too_many_attempts') p.attempts = policyRules.verification.maxAttempts
        return fail(p.attempts >= policyRules.verification.maxAttempts ? 429 : 403, 'wrong_code')
      }
      verified = true
      await deps.refreshOwnership(id)
      await store.transact(current => {
        const cs = allowGuest(current, id, token)
        if (challenges.get(id) !== p || p.expires <= Date.now() || p.scope !== verifyScope(cs, token, offeredForVerification(cs, current)))
          return fail(409, 'offer_changed')
        const passed: CaseState = { ...cs, verifications: [...cs.verifications,
          { purpose, status: 'passed', attempts: p.attempts, at: now() }] }
        if (consent(passed, current, true)?.outcome !== 'allow') return fail(409, 'verification_required')
        return [{ actor: { kind: 'guest', reservationId: cs.reservationId },
          payload: { type: 'verification.completed', caseId: cs.id, purpose, ok: true, attempts: p.attempts } }, answerVoucher(cs, true)]
      })
      return ctx.json(guestResponse(id, token))
    } finally {
      p.checking = false
      if (verified && challenges.get(id) === p) challenges.delete(id)
    }
  })
  return { routes, questionView, voucherView }
}
