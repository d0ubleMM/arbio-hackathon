import { describe, expect, it } from 'vitest'
import type { PolicyVerdict, VerificationPurpose, VerificationState } from '@core/contracts'
import { policyApi } from './index'
import { T0, caseFixture, inputFixture, millisAfter, minutesAfter, rulesFixture, verificationEntry, type InputOptions } from './policy.fixtures'

/* Fixture rules: requiredFor is reveal_access_secret and entry_consent; a pass is valid for 30 minutes. */

function consent(purpose: VerificationPurpose, verifications: VerificationState[] = [], options: InputOptions = {}): PolicyVerdict {
  return policyApi.evaluate(inputFixture({ kind: 'guest_consent', purpose }, { ...options, case: caseFixture({ verifications }) }))
}

describe('guest_consent', () => {
  it('asks for the one-time code of a mandatory purpose that was never passed', () => {
    expect(consent('entry_consent')).toEqual({
      outcome: 'needs_guest_verification',
      verification: 'entry_consent',
      ruleIds: ['consent.verification'],
      reasons: expect.any(Array),
    })
  })

  it('allows the consent while the pass is valid, up to the minute it expires', () => {
    const passed = [verificationEntry('entry_consent', 'passed', T0)]
    expect(consent('entry_consent', passed)).toMatchObject({ outcome: 'allow', ruleIds: [] })
    expect(consent('entry_consent', passed, { now: minutesAfter(T0, 30) }).outcome).toBe('allow')
    expect(consent('entry_consent', passed, { now: millisAfter(minutesAfter(T0, 30), 1) })).toMatchObject({
      outcome: 'needs_guest_verification',
      verification: 'entry_consent',
    })
  })

  it('does not accept a pass for another purpose, a failed or a pending code', () => {
    expect(consent('entry_consent', [verificationEntry('reveal_access_secret', 'passed', T0)]).outcome).toBe('needs_guest_verification')
    expect(consent('entry_consent', [verificationEntry('entry_consent', 'failed', T0, 3)]).outcome).toBe('needs_guest_verification')
    expect(consent('entry_consent', [verificationEntry('entry_consent', 'requested', T0)]).outcome).toBe('needs_guest_verification')
  })

  it('allows a purpose for which the rules require no code', () => {
    expect(consent('accept_compensation')).toMatchObject({ outcome: 'allow', ruleIds: [] })
    const rules = rulesFixture()
    rules.verification.requiredFor = ['accept_compensation']
    expect(consent('accept_compensation', [], { rules })).toMatchObject({ outcome: 'needs_guest_verification', verification: 'accept_compensation' })
    expect(consent('entry_consent', [], { rules }).outcome).toBe('allow')
  })

  it('requires the code when the list of mandatory purposes cannot be read', () => {
    const rules = rulesFixture()
    rules.verification.requiredFor = 'entry_consent' as unknown as VerificationPurpose[]
    expect(consent('accept_compensation', [], { rules }).outcome).toBe('needs_guest_verification')
  })

  it.each(['open_door', 'toString', '', 'ENTRY_CONSENT'])('denies the purpose "%s", which the contract does not know', (purpose) => {
    expect(consent(purpose as VerificationPurpose)).toMatchObject({ outcome: 'deny', ruleIds: ['consent.unknown_purpose'] })
  })

  it('is not changed by a category a person always handles', () => {
    const fire = caseFixture({ category: 'gas_or_fire', verifications: [verificationEntry('entry_consent', 'passed', T0)] })
    expect(policyApi.evaluate(inputFixture({ kind: 'guest_consent', purpose: 'entry_consent' }, { case: fire })).outcome).toBe('allow')
  })
})
