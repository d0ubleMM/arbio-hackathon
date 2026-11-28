import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, LiveSessionBrief } from '@core/contracts'
import { BRIEF_LIMITS } from '@core/decision/reactions/live-limits'
import { briefForProvider } from './live-brief'

/** A redactor whose placeholder is much longer than the name it replaces. */
const redact = (text: string): string => text.replaceAll('Al', '[GUEST_FIRST_NAME_PLACEHOLDER]')

function brief(): LiveSessionBrief {
  const base = {
    caseRef: 'x',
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
})
