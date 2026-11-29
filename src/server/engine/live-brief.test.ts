import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, LiveSessionBrief } from '@core/contracts'
import { BRIEF_LIMITS } from '@core/decision/reactions/live-limits'
import { createRedactor } from '../security/redactor'
import { createSecretResolver } from '../security/secrets'
import { fakeDirectory, OTHER_RESERVATION, testReference } from '../security/test-support'
import { briefForProvider } from './live-brief'

/** A redactor whose placeholder is much longer than the name it replaces. */
const redact = (text: string): string => text.replaceAll('Al', '[GUEST_FIRST_NAME_PLACEHOLDER]')

function brief(): LiveSessionBrief {
  const base = {
    caseRef: 'x',
    reference: [],
    openPoints: ['Al '.repeat(99).trim()],
    knownFacts: [
      { key: 'who', value: 'Al '.repeat(60).trim() },
      { key: 'list', value: ['Al Al Al Al Al Al Al Al Al Al Al Al Al Al Al Al Al Al Al Al Al Al Al Al Al Al'] },
      { key: 'count', value: 3 },
    ],
    selfHelp: [{ id: 's1', instruction: 'Al '.repeat(130).trim(), successCheck: 'Al '.repeat(99).trim() }],
  }
  return base as unknown as LiveSessionBrief
}

describe('briefForProvider', () => {
  it('keeps every redacted text within the live package limits and sets the case reference', () => {
    const caseId = asId<CaseId>('case_1')
    const out = briefForProvider(brief(), caseId, redact)
    expect(out.caseRef).toBe(caseId)
    for (const point of out.openPoints) expect(point.length).toBeLessThanOrEqual(BRIEF_LIMITS.text)
    const [who, list, count] = out.knownFacts
    expect(typeof who?.value === 'string' && who.value.length <= BRIEF_LIMITS.factText).toBe(true)
    expect(Array.isArray(list?.value) && list.value.every((item) => item.length <= BRIEF_LIMITS.factListItem)).toBe(true)
    expect(count?.value).toBe(3)
    const step = out.selfHelp[0]
    expect(step?.instruction.length).toBeLessThanOrEqual(BRIEF_LIMITS.instruction)
    expect((step?.successCheck ?? '').length).toBeLessThanOrEqual(BRIEF_LIMITS.text)
    expect(JSON.stringify(out)).not.toContain('Al Al')
  })

  it('redacts the booking guest in reference descriptions and preserves the approved selection', () => {
    const redact = createRedactor({ directory: fakeDirectory(testReference()), secrets: createSecretResolver([]) }).forReservation(OTHER_RESERVATION)
    const source: LiveSessionBrief = { ...brief(), reference: [
      { mediaRef: 'inventory-baseline', room: 'Bad von Li Wu', label: 'Waschbecken von Li Wu', cleaningComparisonApproved: true },
      { mediaRef: 'long', room: 'Li Wu '.repeat(9), label: 'Li Wu '.repeat(19) },
      { mediaRef: 'without-description' },
    ] }
    const out = briefForProvider(source, asId<CaseId>('case_1'), redact)
    expect(out.reference[0]).toEqual({ mediaRef: 'inventory-baseline', room: 'Bad von [GUEST_NAME]', label: 'Waschbecken von [GUEST_NAME]', cleaningComparisonApproved: true })
    expect(JSON.stringify(out.reference)).not.toContain('Li Wu')
    expect(out.reference[1]!.room!.length).toBeLessThanOrEqual(BRIEF_LIMITS.room)
    expect(out.reference[1]!.label!.length).toBeLessThanOrEqual(BRIEF_LIMITS.label)
    expect(out.reference[1]).not.toHaveProperty('cleaningComparisonApproved')
    expect(out.reference[2]).toEqual({ mediaRef: 'without-description' })
  })
})
