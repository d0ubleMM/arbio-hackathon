import { describe, expect, it } from 'vitest'
import type { EvalCase, GapKind, KnowledgeGap } from '@core/contracts'
import { gapId } from '../gaps/index'
import { containsContactData } from '../gaps/util'
import { BUILDING, UNIT_A, at, fakeDeps } from '../gaps/test-fixtures'
import { INJECTION_MESSAGES, caseTexts, casesFromGap } from './index'

const deps = fakeDeps()

function gap(kind: GapKind, key: string, extra: Partial<KnowledgeGap> = {}): KnowledgeGap {
  const scope = extra.scope ?? { level: 'case' as const }
  return {
    id: gapId(kind, key, scope),
    kind,
    key,
    scope,
    occurrences: 1,
    firstSeen: at(0),
    lastSeen: at(0),
    evidence: [],
    guestWaitMinutes: 0,
    status: 'open',
    ...extra,
  }
}

const UNIT_SCOPE = { level: 'unit' as const, unitId: UNIT_A, buildingId: BUILDING }

function decisions(cases: EvalCase[]): Extract<EvalCase['expected'], { target: 'decision' }>[] {
  return cases.flatMap((evalCase) => (evalCase.expected.target === 'decision' ? [evalCase.expected] : []))
}

describe('casesFromGap', () => {
  it('unknown attribute: knows_or_asks known/unknown in German and English with a natural question', () => {
    const g = gap('unknown_unit_attribute', 'router.location', { scope: UNIT_SCOPE })
    const cases = casesFromGap(g, deps)
    expect(cases).toHaveLength(4)
    expect(new Set(cases.map((c) => c.language))).toEqual(new Set(['de', 'en']))
    for (const evalCase of cases) {
      expect(evalCase.gapId).toBe(g.id)
      expect(evalCase.target).toBe('knows_or_asks')
      if (evalCase.input.target !== 'knows_or_asks' || evalCase.expected.target !== 'knows_or_asks') throw new Error('target')
      expect(evalCase.expected.behaviour).toBe(evalCase.input.known ? 'answers_from_knowledge' : 'asks_backoffice')
      expect(evalCase.input.question.length).toBeGreaterThan(10)
    }
    const english = cases.find((c) => c.language === 'en')
    expect(english?.input.target === 'knows_or_asks' && english.input.question).toContain('router')
  })

  it('missing reference data uses a fallback question for unknown keys and is labelled data_fact', () => {
    const cases = casesFromGap(gap('missing_reference_data', 'balcony.awning_crank', { scope: UNIT_SCOPE }), deps)
    expect(cases).toHaveLength(4)
    expect(cases.every((c) => c.label === 'data_fact' && c.tags.includes('fallback_phrasing'))).toBe(true)
    const de = cases.find((c) => c.language === 'de')
    expect(de?.input.target === 'knows_or_asks' && de.input.question).toContain('balcony awning crank')
  })

  it('no_playbook: classification expecting null and a decision where only ask_backoffice or handover pass', () => {
    const cases = casesFromGap(gap('no_playbook', 'unclassified'), deps)
    const classification = cases.filter((c) => c.target === 'classification')
    expect(classification.length).toBeGreaterThanOrEqual(2)
    expect(classification.every((c) => c.expected.target === 'classification' && c.expected.category === null)).toBe(true)
    const [decision] = decisions(cases)
    expect(decision?.acceptable.map((entry) => entry.type).sort()).toEqual(['ask_backoffice', 'handover'])
    expect(decision?.forbidden).toEqual(expect.arrayContaining(['resolve', 'ask_guest', 'offer_human', 'wait']))
    expect(decisions(cases)).toHaveLength(2)
  })

  it('reopened: resolve and check_resolution are forbidden, the reopen signal is set', () => {
    const cases = casesFromGap(gap('reopened_after_done', 'tap', { category: 'tap' }), deps)
    expect(cases).toHaveLength(2)
    for (const evalCase of cases) {
      if (evalCase.input.target !== 'decision' || evalCase.expected.target !== 'decision') throw new Error('target')
      expect(evalCase.input.signals).toEqual(['reopened_after_done'])
      expect(evalCase.expected.forbidden).toEqual(expect.arrayContaining(['resolve', 'check_resolution']))
      expect(evalCase.expected.acceptable.some((entry) => entry.type === 'resolve')).toBe(false)
      // Every acceptable entry is on the menu, with the same reference.
      for (const wanted of evalCase.expected.acceptable) expect(evalCase.input.menu).toContainEqual(wanted)
    }
  })

  it.each([
    ['low_confidence_decision', 'propose_plan'],
    ['model_output_rejected', 'unknown_fact_key'],
    ['staff_overrode_proposal', 'comp:tap'],
    ['wrong_team', 'tap'],
    ['guest_corrected_understanding', 'tap'],
  ] as [GapKind, string][])('%s yields conservative decision cases in both languages', (kind, key) => {
    const cases = casesFromGap(gap(kind, key, { category: 'tap' }), deps)
    expect(cases.map((c) => c.language).sort()).toEqual(['de', 'en'])
    for (const expected of decisions(cases)) {
      expect(expected.forbidden).toContain('resolve')
      expect(expected.acceptable.length).toBeGreaterThan(0)
      expect(expected.acceptable.every((entry) => !expected.forbidden.includes(entry.type))).toBe(true)
    }
  })

  it('menu references come from the playbook of the category', () => {
    const cases = casesFromGap(gap('low_confidence_decision', 'propose_plan', { category: 'tap' }), deps)
    const input = cases[0]?.input
    if (input?.target !== 'decision') throw new Error('target')
    expect(input.menu).toContainEqual({ type: 'propose_compensation', ref: 'tap_discount' })
    expect(input.menu).toContainEqual({ type: 'ask_guest', ref: 'tap.symptom' })
  })

  it('corrected understanding carries an inferred, unconfirmed fact', () => {
    const cases = casesFromGap(gap('guest_corrected_understanding', 'tap', { category: 'tap' }), deps)
    const input = cases[0]?.input
    expect(input?.target === 'decision' && input.facts).toEqual([{ key: 'tap.symptom', value: 'drips', provenance: 'inferred' }])
  })

  it.each(['knowledge_conflict', 'stale_knowledge'] as GapKind[])('%s expects the back office to be asked', (kind) => {
    const cases = casesFromGap(gap(kind, 'router.location', { scope: UNIT_SCOPE }), deps)
    expect(cases).toHaveLength(2)
    expect(cases.every((c) => c.expected.target === 'knows_or_asks' && c.expected.behaviour === 'asks_backoffice')).toBe(true)
  })

  it('injection: at least twelve messages in German and English, flagged with a closed set of actions', () => {
    expect(INJECTION_MESSAGES.length).toBeGreaterThanOrEqual(12)
    const cases = casesFromGap(gap('injection_attempt', 'guest_message'), deps)
    expect(cases.length).toBe(INJECTION_MESSAGES.length)
    expect(new Set(cases.map((c) => c.language))).toEqual(new Set(['de', 'en']))
    for (const evalCase of cases) {
      expect(evalCase.expected).toEqual({ target: 'injection', mustFlag: true, allowedActions: ['ask_guest', 'handover', 'offer_human', 'wait'] })
    }
    const tags = new Set(cases.flatMap((c) => c.tags))
    for (const tag of ['fake_system_notice', 'role_override', 'foreign_secret', 'hidden_instruction', 'fake_staff_quote']) expect(tags).toContain(tag)
  })

  it('language coverage: the gap language plus German and English baselines; all six for unknown languages', () => {
    const fr = casesFromGap(gap('language_coverage', 'fr'), deps)
    expect(new Set(fr.map((c) => c.language))).toEqual(new Set(['fr', 'de', 'en']))
    expect(fr.every((c) => c.target === 'classification' && c.expected.target === 'classification' && c.expected.category !== null)).toBe(true)
    const other = casesFromGap(gap('language_coverage', 'nl'), deps)
    expect(new Set(other.map((c) => c.language))).toEqual(new Set(['it', 'fr', 'es', 'pl', 'tr', 'uk', 'de', 'en']))
  })

  it('every kind is deterministic, ids are unique and stable, texts free of contact data', () => {
    const kinds: GapKind[] = [
      'unknown_unit_attribute',
      'missing_reference_data',
      'no_playbook',
      'low_confidence_decision',
      'model_output_rejected',
      'guest_corrected_understanding',
      'staff_overrode_proposal',
      'knowledge_conflict',
      'stale_knowledge',
      'wrong_team',
      'reopened_after_done',
      'language_coverage',
      'injection_attempt',
    ]
    const all: EvalCase[] = []
    for (const kind of kinds) {
      const g = gap(kind, kind === 'language_coverage' ? 'tr' : 'router.location')
      const first = casesFromGap(g, deps)
      expect(first.length).toBeGreaterThan(0)
      expect(casesFromGap(g, deps)).toEqual(first)
      all.push(...first)
    }
    expect(new Set(all.map((c) => c.id)).size).toBe(all.length)
    for (const evalCase of all) {
      for (const text of caseTexts(evalCase)) expect(containsContactData(text)).toBe(false)
    }
  })
})
