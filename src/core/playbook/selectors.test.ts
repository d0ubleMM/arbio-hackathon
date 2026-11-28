import { describe, expect, it } from 'vitest'
import { RESERVED_FACTS } from '@core/contracts'
import type { IsoTime, Playbook, PlaybookSet, SelfHelpAttemptState } from '@core/contracts'
import { playbookApi } from './index'
import { applicableCompensation, applicableSystemActions } from './selectors'
import { deepFreeze, fact, factSet, tapPlaybook, wifiPlaybook } from './test-fixtures'

const tap = deepFreeze(tapPlaybook())
const wifi = deepFreeze(wifiPlaybook())

function attempt(stepId: string, number: number, worked?: boolean | null): SelfHelpAttemptState {
  const base: SelfHelpAttemptState = { stepId, attempt: number, at: '2026-11-28T12:05:00.000Z' as IsoTime, via: 'chat' }
  return worked === undefined ? base : { ...base, worked }
}

const keys = (specs: { key: string }[]) => specs.map(spec => spec.key)
const ids = (rules: { id: string }[]) => rules.map(rule => rule.id)

describe('missingFacts', () => {
  it('lists the guest and media facts a stage requires, in playbook order', () => {
    expect(keys(playbookApi.missingFacts(tap, {}, 'self_help'))).toEqual(['tap.location'])
    expect(keys(playbookApi.missingFacts(tap, {}, 'plan'))).toEqual(['tap.location', 'tap.drips_after_closing', 'tap.visible_damage'])
  })

  it('never asks for facts that are looked up or reported by a contractor', () => {
    const asked = keys(playbookApi.missingFacts(tap, {}, 'plan'))
    expect(asked).not.toContain('tap.model')
    expect(asked).not.toContain('stay.nights_left')
    expect(asked).not.toContain('tap.part_needed')
  })

  it('leaves out facts no stage requires', () => {
    expect(keys(playbookApi.missingFacts(tap, {}, 'plan'))).not.toContain('tap.drops_per_minute')
    expect(keys(playbookApi.missingFacts(tap, {}, 'self_help'))).not.toContain('tap.drops_per_minute')
  })

  it('leaves out what is already known, whoever said it', () => {
    const facts = { ...factSet({ 'tap.location': 'kitchen' }, 'inferred'), ...factSet({ 'tap.visible_damage': false }, 'system') }
    expect(keys(playbookApi.missingFacts(tap, facts, 'plan'))).toEqual(['tap.drips_after_closing'])
    expect(playbookApi.missingFacts(tap, facts, 'self_help')).toEqual([])
  })

  it('keeps asking while the value is null or blank', () => {
    const facts = { ...factSet({ 'tap.location': null }), ...factSet({ 'tap.drips_after_closing': ' ' }, 'guest_confirmed') }
    expect(keys(playbookApi.missingFacts(tap, facts, 'plan'))).toEqual(['tap.location', 'tap.drips_after_closing', 'tap.visible_damage'])
  })

  it('returns the specs of the playbook themselves', () => {
    expect(playbookApi.missingFacts(tap, {}, 'self_help')[0]).toBe(tap.facts[0])
  })

  it('returns nothing for a playbook without facts', () => {
    expect(playbookApi.missingFacts(wifi, {}, 'plan')).toEqual([])
  })
})

describe('applicableSelfHelp', () => {
  const located = factSet({ 'tap.location': 'kitchen' })
  const stillDrips = factSet({ 'tap.location': 'kitchen', 'tap.drips_after_closing': true })

  it('offers the steps whose condition holds, in playbook order', () => {
    expect(playbookApi.applicableSelfHelp(tap, {}, [])).toEqual([])
    expect(ids(playbookApi.applicableSelfHelp(tap, located, []))).toEqual(['close_fully'])
    expect(ids(playbookApi.applicableSelfHelp(tap, stillDrips, []))).toEqual(['close_fully', 'close_valve'])
  })

  it('acts on inferred facts: coaching does not wait for a confirmation', () => {
    expect(ids(playbookApi.applicableSelfHelp(tap, factSet({ 'tap.location': 'kitchen' }, 'inferred'), []))).toEqual(['close_fully'])
  })

  it('drops a step once it has worked', () => {
    const attempts = [attempt('close_fully', 1, true)]
    expect(ids(playbookApi.applicableSelfHelp(tap, stillDrips, attempts))).toEqual(['close_valve'])
  })

  it('keeps a step that failed or whose result is open while attempts are left', () => {
    for (const worked of [false, null, undefined]) {
      expect(ids(playbookApi.applicableSelfHelp(tap, located, [attempt('close_fully', 1, worked)])), String(worked)).toEqual(['close_fully'])
    }
  })

  it('drops a step when its attempts are used up, whatever the results were', () => {
    for (const worked of [false, null, undefined]) {
      const attempts = [attempt('close_fully', 1, false), attempt('close_fully', 2, worked)]
      expect(playbookApi.applicableSelfHelp(tap, located, attempts), String(worked)).toEqual([])
    }
    expect(ids(playbookApi.applicableSelfHelp(tap, stillDrips, [attempt('close_valve', 1, false)]))).toEqual(['close_fully'])
  })

  it('counts attempts when the state keeps only the latest entry with its running number', () => {
    expect(playbookApi.applicableSelfHelp(tap, located, [attempt('close_fully', 2, false)])).toEqual([])
    expect(ids(playbookApi.applicableSelfHelp(tap, located, [attempt('close_fully', 1, false)]))).toEqual(['close_fully'])
  })

  it('does not count the attempts of other steps', () => {
    const attempts = [attempt('close_valve', 1, false), attempt('close_valve', 2, false), attempt('other', 3, true)]
    expect(ids(playbookApi.applicableSelfHelp(tap, located, attempts))).toEqual(['close_fully'])
  })

  it('drops a step whose fact already has the solved value', () => {
    const solved = factSet({ 'tap.location': 'kitchen', 'tap.drips_after_closing': false })
    expect(playbookApi.applicableSelfHelp(tap, solved, [])).toEqual([])
  })

  it('keeps a step whose fact has another value or none', () => {
    expect(ids(playbookApi.applicableSelfHelp(tap, stillDrips, []))).toContain('close_fully')
    expect(ids(playbookApi.applicableSelfHelp(tap, { ...located, ...factSet({ 'tap.drips_after_closing': null }) }, []))).toEqual(['close_fully'])
  })

  it('never offers a step with maxAttempts 0', () => {
    const disabled: Playbook = { ...tap, selfHelp: tap.selfHelp.map(step => ({ ...step, maxAttempts: 0 })) }
    expect(playbookApi.applicableSelfHelp(disabled, stillDrips, [])).toEqual([])
  })

  it('offers a step without a resolves fact until it worked or ran out', () => {
    expect(ids(playbookApi.applicableSelfHelp(tap, stillDrips, []))).toContain('close_valve')
    expect(ids(playbookApi.applicableSelfHelp(tap, stillDrips, [attempt('close_valve', 1, true)]))).toEqual(['close_fully'])
    expect(ids(playbookApi.applicableSelfHelp(tap, stillDrips, [attempt('close_valve', 1, false)]))).toEqual(['close_fully'])
  })

  it('drops a step whose condition stops holding', () => {
    const damaged = { ...stillDrips, ...factSet({ 'tap.visible_damage': true }) }
    expect(ids(playbookApi.applicableSelfHelp(tap, damaged, []))).toEqual(['close_fully'])
  })

  it('returns the steps of the playbook themselves and leaves the attempts untouched', () => {
    const attempts = deepFreeze([attempt('close_fully', 1, false)])
    expect(playbookApi.applicableSelfHelp(tap, deepFreeze(located), attempts)[0]).toBe(tap.selfHelp[0])
  })
})

describe('applicableWork', () => {
  it('returns the rules whose condition holds, in playbook order', () => {
    const facts = factSet({ 'tap.drips_after_closing': true, 'tap.visible_damage': true }, 'guest_confirmed')
    expect(playbookApi.applicableWork(tap, {}, { confirmedOnly: false })).toEqual([])
    expect(ids(playbookApi.applicableWork(tap, facts, { confirmedOnly: false }))).toEqual(['repair_tap', 'dry_floor'])
    expect(ids(playbookApi.applicableWork(tap, facts, { confirmedOnly: true }))).toEqual(['repair_tap', 'dry_floor'])
    expect(playbookApi.applicableWork(tap, facts, { confirmedOnly: true })[0]).toBe(tap.work[0])
  })

  it('ignores inferred facts with confirmedOnly, so that no ticket rests on a guess', () => {
    const facts = {
      'tap.drips_after_closing': fact('tap.drips_after_closing', true, 'inferred'),
      'tap.visible_damage': fact('tap.visible_damage', true, 'guest_confirmed'),
    }
    expect(ids(playbookApi.applicableWork(tap, facts, { confirmedOnly: false }))).toEqual(['repair_tap', 'dry_floor'])
    expect(ids(playbookApi.applicableWork(tap, facts, { confirmedOnly: true }))).toEqual(['dry_floor'])
  })

  it('does not apply a rule whose fact has another value', () => {
    const facts = factSet({ 'tap.drips_after_closing': false, 'tap.visible_damage': false }, 'guest_confirmed')
    expect(playbookApi.applicableWork(tap, facts, { confirmedOnly: true })).toEqual([])
  })
})

describe('applicableCompensation', () => {
  it('returns the rules whose condition holds', () => {
    expect(playbookApi.applicableCompensation(tap, {})).toEqual([])
    const asked = factSet({ [RESERVED_FACTS.requestsCompensation]: true, [RESERVED_FACTS.nightsAffected]: 2 })
    expect(ids(playbookApi.applicableCompensation(tap, asked))).toEqual(['drip_discount'])
    expect(playbookApi.applicableCompensation(tap, asked)[0]).toBe(tap.compensation[0])
  })

  it('needs every part of a combined condition', () => {
    expect(playbookApi.applicableCompensation(tap, factSet({ [RESERVED_FACTS.requestsCompensation]: true, [RESERVED_FACTS.nightsAffected]: 1 }))).toEqual([])
    expect(playbookApi.applicableCompensation(tap, factSet({ [RESERVED_FACTS.requestsCompensation]: true }))).toEqual([])
    expect(playbookApi.applicableCompensation(tap, factSet({ [RESERVED_FACTS.nightsAffected]: 5 }))).toEqual([])
  })

  it('returns several rules in playbook order', () => {
    const facts = factSet({ [RESERVED_FACTS.requestsCompensation]: true, [RESERVED_FACTS.nightsAffected]: 3, 'tap.visible_damage': true })
    expect(ids(playbookApi.applicableCompensation(tap, facts))).toEqual(['drip_discount', 'damage_voucher'])
  })

  it('counts inferred facts, so that a compensation can be shown with the plan before it is confirmed', () => {
    const inferred = factSet({ 'tap.visible_damage': true }, 'inferred')
    expect(ids(playbookApi.applicableCompensation(tap, inferred))).toEqual(['damage_voucher'])
  })

  it('can be limited to confirmed facts (parameter beyond the contract)', () => {
    const facts = {
      ...factSet({ [RESERVED_FACTS.requestsCompensation]: true, [RESERVED_FACTS.nightsAffected]: 3 }, 'guest_confirmed'),
      ...factSet({ 'tap.visible_damage': true }, 'inferred'),
    }
    expect(ids(applicableCompensation(tap, facts))).toEqual(['drip_discount', 'damage_voucher'])
    expect(ids(applicableCompensation(tap, facts, { confirmedOnly: false }))).toEqual(['drip_discount', 'damage_voucher'])
    expect(ids(applicableCompensation(tap, facts, { confirmedOnly: true }))).toEqual(['drip_discount'])
    const viaEvaluate = tap.compensation.filter(rule => playbookApi.evaluate(rule.when, facts, { confirmedOnly: true }))
    expect(applicableCompensation(tap, facts, { confirmedOnly: true })).toEqual(viaEvaluate)
  })
})

describe('applicableSystemActions', () => {
  it('returns the rules whose condition holds', () => {
    expect(playbookApi.applicableSystemActions(tap, {})).toEqual([])
    expect(playbookApi.applicableSystemActions(tap, factSet({ 'tap.location': 'balcony' }))).toEqual([])
    const actions = playbookApi.applicableSystemActions(tap, factSet({ 'tap.location': 'bathroom' }))
    expect(ids(actions)).toEqual(['send_valve_info'])
    expect(actions[0]).toBe(tap.systemActions[0])
  })

  it('counts inferred facts unless limited to confirmed ones (parameter beyond the contract)', () => {
    const inferred = factSet({ 'tap.location': 'kitchen' }, 'inferred')
    expect(ids(playbookApi.applicableSystemActions(tap, inferred))).toEqual(['send_valve_info'])
    expect(applicableSystemActions(tap, inferred, { confirmedOnly: true })).toEqual([])
    expect(ids(applicableSystemActions(tap, factSet({ 'tap.location': 'kitchen' }, 'staff_stated'), { confirmedOnly: true }))).toEqual(['send_valve_info'])
  })
})

describe('shouldHandOver', () => {
  it('is true as soon as one handover condition holds', () => {
    expect(playbookApi.shouldHandOver(tap, {})).toBe(false)
    expect(playbookApi.shouldHandOver(tap, factSet({ 'tap.drops_per_minute': 120 }))).toBe(false)
    expect(playbookApi.shouldHandOver(tap, factSet({ 'tap.drops_per_minute': 121 }))).toBe(true)
    expect(playbookApi.shouldHandOver(tap, factSet({ [RESERVED_FACTS.nightsAffected]: 4 }))).toBe(true)
    expect(playbookApi.shouldHandOver(tap, factSet({ [RESERVED_FACTS.nightsAffected]: 3 }))).toBe(false)
  })

  it('reacts to inferred facts: a person is not kept waiting for a confirmation', () => {
    expect(playbookApi.shouldHandOver(tap, factSet({ 'tap.drops_per_minute': 500 }, 'inferred'))).toBe(true)
  })

  it('is false without handover conditions, also for a playbook that is always handled by a person', () => {
    expect(playbookApi.shouldHandOver(wifi, factSet({ anything: true }))).toBe(false)
    const alwaysHuman: Playbook = { ...wifi, safety: { emergency: true, alwaysHuman: true } }
    expect(playbookApi.shouldHandOver(alwaysHuman, {})).toBe(false)
  })
})

describe('classifierCandidates', () => {
  const set: PlaybookSet = { all: [tap, wifi], byId: { [tap.id]: tap, [wifi.id]: wifi } }

  it('describes every playbook by id, English title, description and examples', () => {
    expect(playbookApi.classifierCandidates(set)).toEqual([
      {
        id: 'tap_drip',
        title: 'Dripping tap',
        description: 'A tap drips or does not close fully.',
        examples: ['The tap in the bathroom keeps dripping', 'Der Wasserhahn tropft die ganze Nacht'],
      },
      { id: 'wifi_down', title: 'Wifi does not work', description: 'The guest cannot connect to the wifi.', examples: [] },
    ])
  })

  it('hands out copies of the examples, not the lists of the playbook', () => {
    const [first] = playbookApi.classifierCandidates(set)
    expect(first?.examples).not.toBe(tap.examples)
  })

  it('returns nothing for an empty set', () => {
    expect(playbookApi.classifierCandidates({ all: [], byId: {} })).toEqual([])
  })
})
