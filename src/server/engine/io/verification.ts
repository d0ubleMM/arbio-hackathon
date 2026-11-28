import type { CaseId, NewEvent, VerificationCompleted, VerificationPurpose, WorldState } from '@core/contracts'
import { attempt, newEvent, type IoContext } from './context'

/**
 * Checks a one-time code the guest typed. Attempts are counted here (the policy's maxAttempts) as well as by
 * the provider; the provider's request id never leaves the VerificationRequestStore.
 */

const CODE = /^\d{4,10}$/

export type VerificationCheck = { ok: boolean; reason?: string; events: NewEvent[] }

export async function checkVerification(ctx: IoContext, input: { caseId: CaseId; purpose: VerificationPurpose; code: string }, world: WorldState): Promise<VerificationCheck> {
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
  const max = deps.policyRules.verification.maxAttempts
  const attempts = deps.verificationRequests.bumpAttempts(input.caseId, input.purpose)

  const finish = async (ok: boolean, reason?: string): Promise<VerificationCheck> => {
    deps.verificationRequests.clear(input.caseId, input.purpose)
    if (!ok) await attempt(ctx, 'verification cancel', { caseId: input.caseId }, () => deps.channels.verification.cancel(pending.requestId), undefined)
    const payload: VerificationCompleted = { type: 'verification.completed', caseId: input.caseId, purpose: input.purpose, ok, attempts }
    const events = [newEvent({ kind: 'guest', reservationId: caseState.reservationId }, payload)]
    return reason === undefined ? { ok, events } : { ok, reason, events }
  }

  if (attempts > max) return finish(false, 'too_many_attempts')
  const code = typeof input.code === 'string' ? input.code.replace(/\s+/g, '') : ''
  const lastTry = attempts >= max
  if (!CODE.test(code)) return lastTry ? finish(false, 'too_many_attempts') : { ok: false, reason: 'wrong_code', events: [] }
  const result = await attempt(ctx, 'verification check', { caseId: input.caseId }, () => deps.channels.verification.check({ requestId: pending.requestId, code }), undefined)
  if (result === undefined) return { ok: false, reason: 'unavailable', events: [] }
  if (result.ok === true) return finish(true)
  if (result.reason === 'wrong_code' && !lastTry) return { ok: false, reason: 'wrong_code', events: [] }
  return finish(false, result.reason === 'wrong_code' ? 'too_many_attempts' : (result.reason ?? 'failed'))
}
