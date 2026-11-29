import type { CaseState, CompensationAnswered, NewEvent, VerificationCompleted } from '@core/contracts'
import { SERVICE_VOUCHER } from '../../contracts/service-recovery'
import { agentMaySpeak, caseOf, emit, evaluatePolicy, requestVerification, type ReactionInput } from './context'
import { say } from './messages'
import { offerPerson, pendingSystemAction, requestSystemAction } from './system-actions'

/**
 * After a one-time code: carry out what was waiting for it. A failed code never opens a way past the policy;
 * the guest is offered a person instead.
 */

function systemActionAfterCode(input: ReactionInput, c: CaseState): NewEvent[] {
  const pending = pendingSystemAction(input, c)
  return pending === undefined ? [] : emit(input, requestSystemAction(input, c, pending))
}

export function onVerificationCompleted(input: ReactionInput<VerificationCompleted>): NewEvent[] {
  const p = input.event.payload
  const c = caseOf(input.world, p.caseId)
  if (c === undefined || c.status === 'resolved') return []
  if (!p.ok) {
    if (!agentMaySpeak(c)) return []
    const text = say(p.purpose === 'entry_consent' ? 'entryVerificationFailed' : 'verificationFailed', c.language)
    return emit(input, offerPerson(input, c, text))
  }
  switch (p.purpose) {
    case 'entry_consent':
      // The verifier commits the facts for the original visit in the same transaction as its pass.
      return []
    case 'reveal_access_secret':
    case 'change_reservation':
      return systemActionAfterCode(input, c)
    case 'accept_compensation':
      // The acceptance is already recorded; paying it out is the effects' work.
      return []
  }
}

export function onCompensationAnswered(input: ReactionInput<CompensationAnswered>): NewEvent[] {
  const p = input.event.payload
  if (!p.accepted) return []
  const c = caseOf(input.world, p.caseId)
  if (c === undefined) return []
  const consentCase = p.ruleId === SERVICE_VOUCHER
    ? { ...c, verifications: c.verifications.filter(check => check.purpose !== 'accept_compensation') } : c
  const verdict = evaluatePolicy(input, consentCase, { kind: 'guest_consent', purpose: 'accept_compensation' })
  if (verdict === undefined || verdict.outcome === 'allow') return []
  return verdict.outcome === 'needs_guest_verification' ? emit(input, requestVerification(input, consentCase, 'accept_compensation')) : []
}
