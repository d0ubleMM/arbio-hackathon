import type { CaseId, EventId, NewEvent, VerificationCompleted, VerificationPurpose, WorldState } from '@core/contracts'
import { confirmedEntry } from '@core/decision/reactions/plan'
import { attempt, newEvent, type IoContext } from './context'

/**
 * Checks a one-time code the guest typed. Attempts are counted here (the policy's maxAttempts) as well as by
 * the provider; the provider's request id never leaves the VerificationRequestStore.
 */

const CODE = /^\d{4,10}$/

export type VerificationCheck = { ok: boolean; reason?: string; events: NewEvent[] }

export async function checkVerification(ctx: IoContext, input: { caseId: CaseId; purpose: VerificationPurpose; code: string; requestEventId?: EventId }, world: WorldState): Promise<VerificationCheck> {
  const { deps } = ctx
  const caseState = world.cases[input.caseId]
  if (caseState === undefined) return { ok: false, reason: 'not_found', events: [] }
  const recipient = deps.verificationRecipient?.(caseState.reservationId)
  if (deps.verificationRecipient && !recipient) {
    deps.verificationRequests.clear(input.caseId, input.purpose)
    return { ok: false, reason: 'unavailable', events: [] }
  }
  const pending = deps.verificationRequests.find(input.caseId, input.purpose, recipient)
  if (pending === undefined) return { ok: false, reason: 'not_found', events: [] }
  if (input.requestEventId && pending.requestEventId !== input.requestEventId) return { ok: false, reason: 'stale', events: [] }
  const entryForRequest = () => {
    const entry = confirmedEntry(caseState, ctx.now())
    return entry?.confirmationId === pending.entryConfirmationId ? entry : undefined
  }
  const max = deps.policyRules.verification.maxAttempts
  const attempts = deps.verificationRequests.bumpAttempts(input.caseId, input.purpose)

  const finish = async (ok: boolean, reason?: string): Promise<VerificationCheck> => {
    const entry = ok && input.purpose === 'entry_consent' ? entryForRequest() : undefined
    if (ok && input.purpose === 'entry_consent' && !entry) {
      ok = false
      reason = 'consent_changed'
    }
    deps.verificationRequests.clear(input.caseId, input.purpose)
    if (!ok) await attempt(ctx, 'verification cancel', { caseId: input.caseId }, () => deps.channels.verification.cancel(pending.requestId), undefined)
    const payload: VerificationCompleted = { type: 'verification.completed', caseId: input.caseId, purpose: input.purpose, ok, attempts }
    const actor = { kind: 'guest' as const, reservationId: caseState.reservationId }
    const events: NewEvent[] = entry
      ? [{ actor, payload, causedBy: entry.confirmationId }, { actor, payload: entry.facts, causedBy: entry.confirmationId }]
      : [newEvent(actor, payload)]
    return reason === undefined ? { ok, events } : { ok, reason, events }
  }

  if (input.purpose === 'entry_consent' && !entryForRequest()) return finish(false, 'consent_changed')
  if (attempts > max) return finish(false, 'too_many_attempts')
  const code = typeof input.code === 'string' ? input.code.replace(/\s+/g, '') : ''
  const lastTry = attempts >= max
  if (!CODE.test(code)) return lastTry ? finish(false, 'too_many_attempts') : { ok: false, reason: 'wrong_code', events: [] }
  const result = await attempt(ctx, 'verification check', { caseId: input.caseId }, () => deps.channels.verification.check({ requestId: pending.requestId, code }), undefined)
  if (deps.verificationRecipient && deps.verificationRecipient(caseState.reservationId) !== recipient) {
    deps.verificationRequests.clear(input.caseId, input.purpose)
    return { ok: false, reason: 'stale', events: [] }
  }
  if (result === undefined) return { ok: false, reason: 'unavailable', events: [] }
  if (result.ok === true) return finish(true)
  if (result.reason === 'wrong_code' && !lastTry) return { ok: false, reason: 'wrong_code', events: [] }
  return finish(false, result.reason === 'wrong_code' ? 'too_many_attempts' : (result.reason ?? 'failed'))
}
