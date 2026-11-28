import { describe, expect, it } from 'vitest'
import { asId, type CaseState, type IsoTime, type PolicyRules, type VerificationPurpose, type VerificationState } from '@core/contracts'
import { policyApi } from './index'
import { T0, caseFixture, deepFreeze, millisAfter, minutesAfter, rulesFixture, verificationEntry } from './policy.fixtures'

const PURPOSE: VerificationPurpose = 'reveal_access_secret'
const MINUTE = 60_000

function caseWith(...verifications: VerificationState[]): CaseState {
  return caseFixture({ verifications })
}

function rulesValidFor(minutes: number): PolicyRules {
  const rules = rulesFixture()
  rules.verification.validForMinutes = minutes
  return rules
}

/** Validity with the fixture rules: a pass is valid for 30 minutes. */
function validAt(caseState: CaseState, now: IsoTime, purpose: VerificationPurpose = PURPOSE): boolean {
  return policyApi.verificationValid(caseState, purpose, rulesFixture(), now)
}

describe('verificationValid: status of the latest verification', () => {
  it('is false when the guest was never verified', () => {
    expect(validAt(caseWith(), T0)).toBe(false)
  })

  it('is true right after a pass', () => {
    expect(validAt(caseWith(verificationEntry(PURPOSE, 'passed', T0)), T0)).toBe(true)
  })

  it('is false while a code is only requested or after it failed', () => {
    expect(validAt(caseWith(verificationEntry(PURPOSE, 'requested', T0)), minutesAfter(T0, 1))).toBe(false)
    expect(validAt(caseWith(verificationEntry(PURPOSE, 'failed', T0, 3)), minutesAfter(T0, 1))).toBe(false)
  })

  it('counts the pass only for its own purpose', () => {
    const verified = caseWith(verificationEntry('accept_compensation', 'passed', T0))
    expect(validAt(verified, T0, 'accept_compensation')).toBe(true)
    expect(validAt(verified, T0, 'reveal_access_secret')).toBe(false)
    expect(validAt(verified, T0, 'entry_consent')).toBe(false)
    expect(validAt(verified, T0, 'change_reservation')).toBe(false)
  })

  it('lets the latest entry decide when a purpose was verified several times', () => {
    const passedThenFailed = caseWith(verificationEntry(PURPOSE, 'passed', T0), verificationEntry(PURPOSE, 'failed', minutesAfter(T0, 5)))
    const failedThenPassed = caseWith(verificationEntry(PURPOSE, 'failed', T0), verificationEntry(PURPOSE, 'passed', minutesAfter(T0, 5)))
    const passedThenRequested = caseWith(verificationEntry(PURPOSE, 'passed', T0), verificationEntry(PURPOSE, 'requested', minutesAfter(T0, 5)))
    expect(validAt(passedThenFailed, minutesAfter(T0, 6))).toBe(false)
    expect(validAt(failedThenPassed, minutesAfter(T0, 6))).toBe(true)
    expect(validAt(passedThenRequested, minutesAfter(T0, 6))).toBe(false)
  })

  it('finds the latest entry by time, whatever the order of the list', () => {
    const newestFirst = caseWith(verificationEntry(PURPOSE, 'failed', minutesAfter(T0, 5)), verificationEntry(PURPOSE, 'passed', T0))
    expect(validAt(newestFirst, minutesAfter(T0, 6))).toBe(false)
  })

  it('takes the entry stored last when two share the same instant', () => {
    expect(validAt(caseWith(verificationEntry(PURPOSE, 'requested', T0), verificationEntry(PURPOSE, 'passed', T0)), T0)).toBe(true)
    expect(validAt(caseWith(verificationEntry(PURPOSE, 'passed', T0), verificationEntry(PURPOSE, 'failed', T0)), T0)).toBe(false)
  })

  it('is not disturbed by verifications for other purposes', () => {
    const mixed = caseWith(
      verificationEntry(PURPOSE, 'passed', T0),
      verificationEntry('entry_consent', 'failed', minutesAfter(T0, 5)),
      verificationEntry('change_reservation', 'requested', minutesAfter(T0, 6)),
    )
    expect(validAt(mixed, minutesAfter(T0, 7))).toBe(true)
  })
})

describe('verificationValid: validity over time', () => {
  const passedAtT0 = caseWith(verificationEntry(PURPOSE, 'passed', T0))

  it('stays valid up to and including validForMinutes', () => {
    expect(validAt(passedAtT0, minutesAfter(T0, 1))).toBe(true)
    expect(validAt(passedAtT0, minutesAfter(T0, 29))).toBe(true)
    expect(validAt(passedAtT0, millisAfter(T0, 30 * MINUTE - 1))).toBe(true)
    expect(validAt(passedAtT0, minutesAfter(T0, 30))).toBe(true)
  })

  it('expires one millisecond later', () => {
    expect(validAt(passedAtT0, millisAfter(T0, 30 * MINUTE + 1))).toBe(false)
    expect(validAt(passedAtT0, minutesAfter(T0, 31))).toBe(false)
    expect(validAt(passedAtT0, minutesAfter(T0, 24 * 60))).toBe(false)
  })

  it('follows validForMinutes of the rules', () => {
    const after10 = minutesAfter(T0, 10)
    expect(policyApi.verificationValid(passedAtT0, PURPOSE, rulesValidFor(10), after10)).toBe(true)
    expect(policyApi.verificationValid(passedAtT0, PURPOSE, rulesValidFor(9), after10)).toBe(false)
    expect(policyApi.verificationValid(passedAtT0, PURPOSE, rulesValidFor(0.5), millisAfter(T0, 30_000))).toBe(true)
    expect(policyApi.verificationValid(passedAtT0, PURPOSE, rulesValidFor(0.5), millisAfter(T0, 30_001))).toBe(false)
  })

  it('with a validity of zero minutes only holds in the instant of the pass', () => {
    expect(policyApi.verificationValid(passedAtT0, PURPOSE, rulesValidFor(0), T0)).toBe(true)
    expect(policyApi.verificationValid(passedAtT0, PURPOSE, rulesValidFor(0), millisAfter(T0, 1))).toBe(false)
  })

  it('becomes valid again after a new pass', () => {
    const renewed = caseWith(verificationEntry(PURPOSE, 'passed', T0), verificationEntry(PURPOSE, 'passed', minutesAfter(T0, 45)))
    expect(validAt(caseWith(verificationEntry(PURPOSE, 'passed', T0)), minutesAfter(T0, 50))).toBe(false)
    expect(validAt(renewed, minutesAfter(T0, 50))).toBe(true)
    expect(validAt(renewed, minutesAfter(T0, 75))).toBe(true)
    expect(validAt(renewed, minutesAfter(T0, 76))).toBe(false)
  })

  it('accepts a pass stored just after the clock reading the caller holds', () => {
    const passedLater = caseWith(verificationEntry(PURPOSE, 'passed', millisAfter(T0, 40)))
    expect(validAt(passedLater, T0)).toBe(true)
  })

  it('accepts a pass dated up to one minute after now and nothing later', () => {
    expect(validAt(caseWith(verificationEntry(PURPOSE, 'passed', minutesAfter(T0, 1))), T0)).toBe(true)
    expect(validAt(caseWith(verificationEntry(PURPOSE, 'passed', millisAfter(T0, MINUTE + 1))), T0)).toBe(false)
    expect(validAt(caseWith(verificationEntry(PURPOSE, 'passed', minutesAfter(T0, 30))), T0)).toBe(false)
  })

  it('is valid exactly at the full minute of validForMinutes, also with a validity of one minute', () => {
    const passed = caseWith(verificationEntry(PURPOSE, 'passed', T0))
    expect(policyApi.verificationValid(passed, PURPOSE, rulesValidFor(1), minutesAfter(T0, 1))).toBe(true)
    expect(policyApi.verificationValid(passed, PURPOSE, rulesValidFor(1), millisAfter(T0, MINUTE + 1))).toBe(false)
  })

  it('compares instants, not strings', () => {
    const withoutMillis = asId<IsoTime>('2026-11-28T12:00:00Z')
    const withOffset = asId<IsoTime>('2026-11-28T13:20:00.000+01:00')
    expect(validAt(caseWith(verificationEntry(PURPOSE, 'passed', withoutMillis)), minutesAfter(T0, 30))).toBe(true)
    expect(validAt(caseWith(verificationEntry(PURPOSE, 'passed', T0)), withOffset)).toBe(true)
    expect(validAt(caseWith(verificationEntry(PURPOSE, 'passed', T0)), asId<IsoTime>('2026-11-28T13:31:00.000+01:00'))).toBe(false)
  })
})

describe('verificationValid: unreadable data never validates', () => {
  const unreadable = asId<IsoTime>('not a time')

  it('is false when the time of the pass cannot be read', () => {
    expect(validAt(caseWith(verificationEntry(PURPOSE, 'passed', unreadable)), T0)).toBe(false)
  })

  it('is false when the current time cannot be read', () => {
    expect(validAt(caseWith(verificationEntry(PURPOSE, 'passed', T0)), unreadable)).toBe(false)
  })

  it('lets an entry without a readable time block an older pass', () => {
    const blocked = caseWith(verificationEntry(PURPOSE, 'passed', T0), verificationEntry(PURPOSE, 'failed', unreadable))
    expect(validAt(blocked, minutesAfter(T0, 1))).toBe(false)
  })

  it('is false when validForMinutes is not a number', () => {
    const passed = caseWith(verificationEntry(PURPOSE, 'passed', T0))
    expect(policyApi.verificationValid(passed, PURPOSE, rulesValidFor(Number.NaN), T0)).toBe(false)
    expect(policyApi.verificationValid(passed, PURPOSE, rulesValidFor(-1), T0)).toBe(false)
  })
})

describe('verificationValid: purity', () => {
  it('does not mutate the case or the rules', () => {
    const caseState = deepFreeze(caseWith(verificationEntry(PURPOSE, 'failed', T0), verificationEntry(PURPOSE, 'passed', minutesAfter(T0, 2))))
    const rules = deepFreeze(rulesFixture())
    expect(policyApi.verificationValid(caseState, PURPOSE, rules, minutesAfter(T0, 3))).toBe(true)
  })
})
