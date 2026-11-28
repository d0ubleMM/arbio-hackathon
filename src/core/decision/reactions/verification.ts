import { RESERVED_FACTS } from '@core/contracts'
import type { CaseState, CompensationAnswered, NewEvent, VerificationCompleted } from '@core/contracts'
import { agentMaySpeak, caseOf, emit, evaluatePolicy, factsAsserted, nowIso, requestVerification, type ReactionInput } from './context'
import { say } from './messages'
import { accessAnswers, entryConsentedAssertion, windowAssertions } from './plan'
import { offerPerson, pendingSystemAction, requestSystemAction } from './system-actions'

/**
 * After a one-time code: carry out what was waiting for it. A failed code never opens a way past the policy;
 * the guest is offered a person instead.
 */

function entryConsentAfterCode(input: ReactionInput, c: CaseState): NewEvent[] {
  const plan = c.plan
  if (plan === undefined || plan.status !== 'confirmed') return []
  if (c.facts[RESERVED_FACTS.accessMode]?.value === 'entry_consented') return []
  const access = accessAnswers(plan)
  if (access.entry !== 'allowed') return []
  const at = nowIso(input.deps)
  return emit(input, [factsAsserted(c.id, 'plan_confirmation', [entryConsentedAssertion(at, input), ...windowAssertions(access.window, at, input)])])
}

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
      return entryConsentAfterCode(input, c)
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
  const verdict = evaluatePolicy(input, c, { kind: 'guest_consent', purpose: 'accept_compensation' })
  if (verdict === undefined || verdict.outcome === 'allow') return []
  return verdict.outcome === 'needs_guest_verification' ? emit(input, requestVerification(input, c, 'accept_compensation')) : []
}
