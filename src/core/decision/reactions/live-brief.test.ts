import { describe, expect, it } from 'vitest'
import { asId, isoTime } from '@core/contracts'
import type { CaseId, EvidenceSpec, EventPayload, FactSpec, LiveSessionBrief, MediaId, Playbook, PlaybookSet, ReferenceSnapshot, SelfHelpStep } from '@core/contracts'
import { seedReference } from '@data/seed'
import { createDirectory } from '@server/directory'
import { liveBrief } from './index'
import { Harness, S01, SNAPSHOT, fact, openCase, testDeps, type TestDeps } from './test-support'

/**
 * The live package rejects a brief outside its schema (briefSchema in live/src/validate.ts) and then no session
 * starts. Its limits, copied here on purpose so that this test does not depend on the live package.
 */
const SCHEMA = {
  caseRef: 100,
  language: /^[a-z]{2}(-[A-Za-z]{2,4})?$/,
  id: /^[a-z0-9_.-]{1,64}$/i,
  category: 64,
  openPoints: { count: 10, length: 300 },
  wantedFacts: { count: 30, description: 300, options: 30, option: 64 },
  knownFacts: { count: 50, key: 64, text: 200, list: 10, listItem: 80 },
  selfHelp: { count: 10, instruction: 400, successCheck: 300 },
  wantedEvidence: { count: 12, description: 300, hint: 300 },
  reference: { count: 12, mediaRef: 200, room: 60, label: 120 },
  maxSeconds: [30, 3600],
  maxStills: [0, 30],
  maxClipSeconds: [1, 60],
} as const

const ANNA = asId<CaseId>('case_s01')
const LONG_CASE = asId<CaseId>('case_long')

function onlyKeys(value: object, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key))
}

function within(value: number, [min, max]: readonly [number, number]): boolean {
  return Number.isInteger(value) && value >= min && value <= max
}

/** Every way the brief breaks the live package's schema, as readable paths. Empty when it fits. */
function violations(brief: LiveSessionBrief): string[] {
  const found: string[] = []
  const check = (ok: boolean, path: string): void => {
    if (!ok) found.push(path)
  }
  check(onlyKeys(brief, ['caseRef', 'language', 'category', 'trigger', 'openPoints', 'wantedFacts', 'knownFacts', 'selfHelp', 'wantedEvidence', 'reference', 'limits']), 'brief keys')
  check(brief.caseRef.length >= 1 && brief.caseRef.length <= SCHEMA.caseRef, 'caseRef')
  check(SCHEMA.language.test(brief.language), 'language')
  check(brief.category === null || brief.category.length <= SCHEMA.category, 'category')
  check(brief.openPoints.length <= SCHEMA.openPoints.count, 'openPoints')
  brief.openPoints.forEach((point, i) => check(point.length <= SCHEMA.openPoints.length, `openPoints.${i}`))
  check(brief.wantedFacts.length <= SCHEMA.wantedFacts.count, 'wantedFacts')
  brief.wantedFacts.forEach((spec, i) => {
    check(onlyKeys(spec, ['key', 'type', 'options', 'description']) && SCHEMA.id.test(spec.key), `wantedFacts.${i}.key`)
    check(spec.description.length <= SCHEMA.wantedFacts.description, `wantedFacts.${i}.description`)
    check((spec.options ?? []).length <= SCHEMA.wantedFacts.options, `wantedFacts.${i}.options`)
    ;(spec.options ?? []).forEach((option, j) => check(option.length <= SCHEMA.wantedFacts.option, `wantedFacts.${i}.options.${j}`))
  })
  check(brief.knownFacts.length <= SCHEMA.knownFacts.count, 'knownFacts')
  brief.knownFacts.forEach(({ key, value }, i) => {
    check(key.length <= SCHEMA.knownFacts.key, `knownFacts.${i}.key`)
    const fits =
      value === null ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value)) ||
      (typeof value === 'string' && value.length <= SCHEMA.knownFacts.text) ||
      (Array.isArray(value) && value.length <= SCHEMA.knownFacts.list && value.every((item) => item.length <= SCHEMA.knownFacts.listItem))
    check(fits, `knownFacts.${i}.value`)
  })
  check(brief.selfHelp.length <= SCHEMA.selfHelp.count, 'selfHelp')
  brief.selfHelp.forEach((step, i) => {
    check(onlyKeys(step, ['id', 'instruction', 'successCheck']) && SCHEMA.id.test(step.id), `selfHelp.${i}.id`)
    check(step.instruction.length >= 1 && step.instruction.length <= SCHEMA.selfHelp.instruction, `selfHelp.${i}.instruction`)
    check((step.successCheck ?? '').length <= SCHEMA.selfHelp.successCheck, `selfHelp.${i}.successCheck`)
  })
  check(brief.wantedEvidence.length <= SCHEMA.wantedEvidence.count, 'wantedEvidence')
  brief.wantedEvidence.forEach((e, i) => {
    check(onlyKeys(e, ['id', 'description', 'kind', 'required', 'hint']) && SCHEMA.id.test(e.id), `wantedEvidence.${i}.id`)
    check(e.description.length <= SCHEMA.wantedEvidence.description, `wantedEvidence.${i}.description`)
    check((e.hint ?? '').length <= SCHEMA.wantedEvidence.hint, `wantedEvidence.${i}.hint`)
  })
  check(brief.reference.length <= SCHEMA.reference.count, 'reference')
  brief.reference.forEach((r, i) => {
    check(onlyKeys(r, ['mediaRef', 'room', 'label']) && r.mediaRef.length <= SCHEMA.reference.mediaRef, `reference.${i}.mediaRef`)
    check((r.room ?? '').length <= SCHEMA.reference.room && (r.label ?? '').length <= SCHEMA.reference.label, `reference.${i}.text`)
  })
  check(within(brief.limits.maxSeconds, SCHEMA.maxSeconds), 'limits.maxSeconds')
  check(within(brief.limits.maxStills, SCHEMA.maxStills), 'limits.maxStills')
  check(within(brief.limits.maxClipSeconds, SCHEMA.maxClipSeconds), 'limits.maxClipSeconds')
  return found
}

// ---------------------------------------------------------------------------------------------------
// A playbook, a flat and a recording far beyond every limit
// ---------------------------------------------------------------------------------------------------

const SENTENCE = 'Open the cupboard below the window, look at the small display of the boiler and read out every sign on it slowly. '
const LONG = SENTENCE.repeat(8)
const both = (text: string): { en: string; de: string } => ({ en: text, de: text })

function longPlaybook(base: Playbook): Playbook {
  const facts: FactSpec[] = Array.from({ length: 60 }, (_, i) => ({
    key: `long.fact_${i}`,
    type: 'enum',
    options: [...Array.from({ length: 40 }, (_, j) => `option_${j}`), 'x'.repeat(80)],
    description: LONG,
    source: 'guest',
    requiredFor: i % 2 === 1 ? ['plan'] : [],
  }))
  const steps: SelfHelpStep[] = Array.from({ length: 15 }, (_, i) => ({
    id: i === 0 ? 'not an id!' : `step_${i}`,
    when: { always: true },
    instruction: both(LONG),
    requiresAttributes: [],
    successCheck: both(LONG),
    maxAttempts: 1,
    liveCoachable: true,
  }))
  const evidence: EvidenceSpec[] = Array.from({ length: 20 }, (_, i) => ({ id: `evidence_${i}`, description: both(LONG), kind: 'still', required: i % 3 === 0, hint: both(LONG) }))
  return {
    ...base,
    id: 'long_test',
    facts: [...facts, { key: 'not a key', type: 'text', description: 'x', source: 'guest', requiredFor: ['plan'] }],
    selfHelp: steps,
    evidence,
  }
}

function longDeps(): TestDeps {
  const deps = testDeps()
  const base = deps.playbooks.byId['heating']
  if (base === undefined) throw new Error('the seed has no heating playbook')
  const long = longPlaybook(base)
  const playbooks: PlaybookSet = { all: [...deps.playbooks.all, long], byId: { ...deps.playbooks.byId, [long.id]: long } }
  const reference: ReferenceSnapshot = {
    ...seedReference,
    units: seedReference.units.map((unit) =>
      unit.id !== S01.unitId
        ? unit
        : {
            ...unit,
            referenceMedia: Array.from({ length: 20 }, (_, i) => ({
              mediaId: asId<MediaId>(`media_reference_${i}`),
              room: `Living room with the gallery under the roof, seen from the door, number ${i}`,
              takenAt: isoTime(new Date(SNAPSHOT)),
              source: 'cleaning' as const,
            })),
          },
    ),
  }
  return {
    ...deps,
    directory: createDirectory(reference),
    playbooks,
    policyRules: { ...deps.policyRules, media: { ...deps.policyRules.media, maxVideoSeconds: 120 } },
  }
}

function unclearVideo(caseId: CaseId, openPoints: string[]): EventPayload[] {
  const mediaId = asId<MediaId>('media_video')
  return [
    { type: 'guest.media_received', caseId, mediaId, kind: 'video', origin: 'guest', mime: 'video/mp4', bytes: 2_000_000, sha256: 'b'.repeat(64), capturedLive: true },
    {
      type: 'media.analyzed',
      caseId,
      mediaId,
      purpose: 'device_error',
      verdict: 'unclear',
      sameRoom: null,
      findings: [],
      comparedWith: [],
      openPoints,
      model: { provider: 'mock', model: 'rules' },
    },
  ]
}

describe('liveBrief fits the live package’s brief schema', () => {
  it('offers an approved cleaning surface even when older general photos fill the brief', () => {
    const deps = longDeps()
    const unit = deps.directory.getUnit(S01.unitId)!
    const referenceMedia = [...unit.referenceMedia, { mediaId: asId<MediaId>('counter-clean'), room: 'kitchen', subject: 'worktop',
      takenAt: isoTime(new Date(SNAPSHOT)), source: 'cleaning' as const, cleaningComparisonApproved: true as const }]
    const h = new Harness({ ...deps, directory: { ...deps.directory, getUnit: id => id === unit.id ? { ...unit, referenceMedia } : deps.directory.getUnit(id) } })
    h.given(...openCase({ caseId: ANNA, ...S01, language: 'de', playbookId: 'cleanliness' }))
    expect(liveBrief(h.world, ANNA, h.deps).reference[0]).toEqual({ mediaRef: 'counter-clean', room: 'kitchen', label: 'worktop', cleaningComparisonApproved: true })
  })

  it('S01: the brief for Anna’s unclear boiler video fits', () => {
    const h = new Harness().given(
      ...openCase({ caseId: ANNA, ...S01, language: 'en', playbookId: 'heating' }, [
        fact('heating.status', 'all_cold'),
        fact('heating.error_code', 'F.28'),
        fact('household.small_child', true),
      ]),
      ...unclearVideo(ANNA, ['The pressure gauge is not visible.', 'The type plate is cut off.']),
    )
    const brief = liveBrief(h.world, ANNA, h.deps)
    expect(violations(brief)).toEqual([])
    expect(brief.wantedFacts.length).toBeGreaterThan(0)
    expect(brief.openPoints).toEqual(['The pressure gauge is not visible.', 'The type plate is cut off.'])
  })

  it('a playbook, a flat and a recording far beyond every limit still give a brief that fits, cut at word boundaries', () => {
    const h = new Harness(longDeps())
    h.given(
      ...openCase({ caseId: LONG_CASE, ...S01, language: 'de-AT', playbookId: 'long_test' }),
      { type: 'case.classified', caseId: LONG_CASE, playbookId: 'long_test', category: 'c'.repeat(80), confidence: 0.9, model: { provider: 'mock', model: 'rules' } },
      {
        type: 'facts.asserted',
        caseId: LONG_CASE,
        source: 'perception',
        assertions: [
          ...Array.from({ length: 59 }, (_, i) => fact(`long.fact_${i + 1}`, LONG)),
          fact('long.fact_0', Array.from({ length: 15 }, () => SENTENCE)),
          fact('case.problem', LONG),
        ],
      },
      ...unclearVideo(LONG_CASE, Array.from({ length: 15 }, () => LONG)),
    )
    const brief = liveBrief(h.world, LONG_CASE, h.deps)
    expect(violations(brief)).toEqual([])
    expect(brief).toMatchObject({ language: 'de', category: null, limits: { maxClipSeconds: 60 } })
    expect([brief.openPoints.length, brief.wantedFacts.length, brief.knownFacts.length, brief.selfHelp.length, brief.wantedEvidence.length, brief.reference.length]).toEqual([
      10, 30, 50, 10, 12, 12,
    ])
    // Required facts first; keys and ids the live package would reject are left out, not sent.
    expect(brief.wantedFacts.slice(0, 30).every((spec) => Number(spec.key.split('_').at(-1)) % 2 === 1)).toBe(true)
    expect(brief.wantedFacts.map((spec) => spec.key)).not.toContain('not a key')
    expect(brief.selfHelp.map((step) => step.id)).not.toContain('not an id!')
    expect(brief.wantedFacts[0]?.options).toHaveLength(30)
    // Cut at a word boundary with an ellipsis.
    const description = brief.wantedFacts[0]?.description ?? ''
    expect(description.endsWith('…')).toBe(true)
    expect(LONG.startsWith(description.slice(0, -1))).toBe(true)
    expect(LONG.charAt(description.length - 1)).toMatch(/[\s.]/)
  })
})
