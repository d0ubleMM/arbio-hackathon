import { describe, expect, it } from 'vitest'
import { asId, RESERVED_FACTS } from '@core/contracts'
import type { CaseId, EffectId, PlanId, PlanProposed } from '@core/contracts'
import { confirmedEntry, parseWindow } from './plan'
import { Harness, S01, fact, messagesOf, ofType, openCase } from './test-support'

const ANNA = asId<CaseId>('case_s01')
const PLAN = asId<PlanId>('plan_s01')
const WINDOW = '2026-11-28T13:00:00.000Z/2026-11-28T17:00:00.000Z'

const proposal: PlanProposed = {
  type: 'plan.proposed',
  caseId: ANNA,
  planId: PLAN,
  version: 1,
  understanding: ['No heating, the boiler shows F.28 again after one reset.'],
  steps: [{ id: 'step_1', label: 'We send a heating technician as a priority', kind: 'dispatch', workRuleId: 'repair_boiler_urgent' }],
  asks: [
    {
      id: 'ask_entry',
      kind: 'entry_consent',
      question: 'May the technician enter while you are out?',
      options: [
        { id: 'entry_allowed', label: 'Yes' },
        { id: 'guest_present', label: 'Only when I am at home' },
      ],
    },
    { id: 'ask_window', kind: 'presence_window', question: 'When can the technician come?' },
  ],
  basedOnFacts: ['heating.status', 'heating.error_code', 'heating.scope', 'household.small_child', 'heating.room_temperature_c'],
  findingMediaIds: [],
}

/** S01: Loft 31, the plan card for the boiler repair is on the table. */
function s01WithPlan(): Harness {
  return new Harness().given(
    ...openCase({ caseId: ANNA, ...S01, language: 'en', playbookId: 'heating' }, [
      fact('heating.status', 'all_cold'),
      fact('heating.scope', 'unit', 'system'),
      fact('heating.error_code', 'F.28'),
      fact('household.small_child', true),
      fact('heating.restored', false),
    ]),
    proposal,
  )
}

function passEntryCode(h: Harness): Harness {
  return h.given(
    { type: 'verification.requested', caseId: ANNA, purpose: 'entry_consent', channel: 'sms', effectId: asId<EffectId>('effect_given') },
    { type: 'verification.completed', caseId: ANNA, purpose: 'entry_consent', ok: true, attempts: 1 },
  )
}

describe('plan.confirmed', () => {
  it('S01: re-asserts what the plan rests on as guest_confirmed and records that the guest is at home in the window', () => {
    const h = s01WithPlan()
    const produced = h.submit({ type: 'plan.confirmed', caseId: ANNA, planId: PLAN, version: 1, answers: { ask_entry: 'guest_present', ask_window: WINDOW } })

    const [asserted] = ofType(produced, 'facts.asserted')
    expect(asserted?.source).toBe('plan_confirmation')
    const byKey = new Map(asserted?.assertions.map((a) => [a.key, a]))
    expect(byKey.get('heating.status')?.provenance).toBe('guest_confirmed')
    expect(byKey.get('heating.error_code')?.value).toBe('F.28')
    expect(byKey.get('household.small_child')?.provenance).toBe('guest_confirmed')
    // Unit data stays system; an unknown fact is not invented.
    expect(byKey.has('heating.scope')).toBe(false)
    expect(byKey.has('heating.room_temperature_c')).toBe(false)
    expect(byKey.get(RESERVED_FACTS.accessMode)?.value).toBe('guest_present')
    expect(byKey.get(RESERVED_FACTS.accessFrom)?.value).toBe('2026-11-28T13:00:00.000Z')
    expect(byKey.get(RESERVED_FACTS.accessTo)?.value).toBe('2026-11-28T17:00:00.000Z')
    expect(ofType(produced, 'verification.requested')).toEqual([])
    expect(h.world.cases[ANNA]?.facts['heating.status']?.provenance).toBe('guest_confirmed')
  })

  it('S01: entry while the guest is away waits for the one-time code, then counts once', () => {
    const h = s01WithPlan()
    const produced = h.submit({ type: 'plan.confirmed', caseId: ANNA, planId: PLAN, version: 1, answers: { ask_entry: 'entry_allowed', ask_window: WINDOW } })

    const assertedKeys = ofType(produced, 'facts.asserted').flatMap((p) => p.assertions.map((a) => a.key))
    expect(assertedKeys).not.toContain(RESERVED_FACTS.accessMode)
    expect(assertedKeys).not.toContain(RESERVED_FACTS.accessFrom)
    expect(ofType(produced, 'verification.requested')).toMatchObject([{ purpose: 'entry_consent', channel: 'sms' }])
    expect(messagesOf(produced)[0]?.text).toMatch(/code I have just sent/)

    // Only the verifier may issue the scoped facts, in the same write as the pass.
    expect(h.submit({ type: 'verification.completed', caseId: ANNA, purpose: 'entry_consent', ok: true, attempts: 1 })).toEqual([])
    expect(h.world.cases[ANNA]?.facts[RESERVED_FACTS.accessMode]).toBeUndefined()
    const entry = confirmedEntry(h.world.cases[ANNA]!, h.world.cases[ANNA]!.plan!.confirmedAt!)
    expect(entry?.facts.assertions.map(a => a.key)).toEqual([RESERVED_FACTS.accessMode, RESERVED_FACTS.accessFrom, RESERVED_FACTS.accessTo])
  })

  it('S01: a pass from another visit cannot authorize a new confirmation', () => {
    const h = passEntryCode(s01WithPlan())
    const produced = h.submit({ type: 'plan.confirmed', caseId: ANNA, planId: PLAN, version: 1, answers: { ask_entry: 'entry_allowed', ask_window: WINDOW } })
    expect(ofType(produced, 'verification.requested')).toHaveLength(1)
    const keys = ofType(produced, 'facts.asserted').flatMap((p) => p.assertions)
    expect(keys.find((a) => a.key === RESERVED_FACTS.accessMode)).toBeUndefined()
  })

  it('S01: a failed code keeps everybody out and offers a person', () => {
    const h = s01WithPlan()
    h.submit({ type: 'plan.confirmed', caseId: ANNA, planId: PLAN, version: 1, answers: { ask_entry: 'entry_allowed' } })
    const produced = h.submit({ type: 'verification.completed', caseId: ANNA, purpose: 'entry_consent', ok: false, attempts: 3 })
    expect(ofType(produced, 'facts.asserted')).toEqual([])
    expect(messagesOf(produced)[0]?.text).toMatch(/nobody will enter the apartment while you are away/)
    expect(ofType(produced, 'human.offered')).toHaveLength(1)
  })

  it('keeps an independent staff appointment when a guest changes a visit plan and withdraws the old entry grant', () => {
    const h = s01WithPlan()
    h.submit({ type: 'plan.confirmed', caseId: ANNA, planId: PLAN, version: 1, answers: { ask_window: WINDOW } })
    expect(h.world.cases[ANNA]?.facts[RESERVED_FACTS.accessTo]?.value).toBe('2026-11-28T17:00:00.000Z')
    h.given({
      type: 'facts.asserted', caseId: ANNA, source: 'staff_answer', assertions: [
        fact(RESERVED_FACTS.accessFrom, '2026-11-28T15:00:00.000Z', 'staff_stated'),
        fact(RESERVED_FACTS.accessMode, 'entry_consented', 'staff_stated'),
      ],
    })
    h.submit({ type: 'plan.correction_requested', caseId: ANNA, planId: PLAN, version: 1, text: 'New appointment' })
    const facts = h.world.cases[ANNA]!.facts
    expect(facts[RESERVED_FACTS.accessFrom]?.value).toBe('2026-11-28T15:00:00.000Z')
    expect(facts[RESERVED_FACTS.accessTo]).toBeUndefined()
    expect(facts[RESERVED_FACTS.accessMode]).toBeUndefined()
  })

  it('S01: a stale card (wrong version) changes nothing', () => {
    const h = s01WithPlan()
    expect(h.submit({ type: 'plan.confirmed', caseId: ANNA, planId: PLAN, version: 2, answers: { ask_entry: 'guest_present' } })).toEqual([])
  })

  it('S01: a second tap on the same card is silent', () => {
    const h = s01WithPlan()
    h.submit({ type: 'plan.confirmed', caseId: ANNA, planId: PLAN, version: 1, answers: { ask_entry: 'guest_present' } })
    h.at('2026-11-28T09:01:00.000Z')
    expect(h.submit({ type: 'plan.confirmed', caseId: ANNA, planId: PLAN, version: 1, answers: { ask_entry: 'entry_allowed' } })).toEqual([])
  })

  it('S01: a correction request gets a short acknowledgement and leaves the turn to the agent', () => {
    const h = s01WithPlan()
    const produced = h.submit({ type: 'plan.correction_requested', caseId: ANNA, planId: PLAN, version: 1, text: 'We are at home only after 15:00.' })
    expect(messagesOf(produced)).toMatchObject([{ kind: 'status', text: expect.stringMatching(/^Thank you for the correction/) }])
    expect(h.world.cases[ANNA]?.status).toBe('open')
  })
})

describe('parseWindow', () => {
  it('reads an ISO interval and JSON, and ignores anything else', () => {
    expect(parseWindow(WINDOW)).toEqual({ from: '2026-11-28T13:00:00.000Z', to: '2026-11-28T17:00:00.000Z' })
    expect(parseWindow('{"from":"2026-11-28T13:00:00Z","to":"2026-11-28T14:00:00Z"}')).toEqual({
      from: '2026-11-28T13:00:00.000Z',
      to: '2026-11-28T14:00:00.000Z',
    })
    expect(parseWindow('2026-11-28T17:00:00.000Z/2026-11-28T13:00:00.000Z')).toBeUndefined()
    expect(parseWindow('this afternoon')).toBeUndefined()
    expect(parseWindow('{"from": 1}')).toBeUndefined()
    expect(parseWindow('{not json')).toBeUndefined()
  })
})
