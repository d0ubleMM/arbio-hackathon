import { describe, expect, it } from 'vitest'
import { CASE_CATEGORIES, RESERVED_FACTS } from '@core/contracts'
import type { Condition, FactSpec, Playbook, Team } from '@core/contracts'
import { playbookApi, PlaybookParseError } from './index'
import { factSet, tapPlaybook, wifiPlaybook } from './test-fixtures'

/**
 * What parse rejects beyond the shape: values that can never match their fact, texts that would reach a
 * reader unfilled, and rules that contradict how Arbio works.
 */

const { parse } = playbookApi

function errorOf(raw: unknown[]): PlaybookParseError {
  try {
    parse(raw)
  } catch (error) {
    if (error instanceof PlaybookParseError) return error
    throw error
  }
  throw new Error('parse accepted the playbooks')
}

function tap(edit: (playbook: Playbook) => void): Playbook {
  const playbook = tapPlaybook()
  edit(playbook)
  return playbook
}

function expectProblem(raw: Playbook, path: string, problem?: RegExp): void {
  const error = errorOf([raw])
  expect({ playbookId: error.playbookId, path: error.path }).toEqual({ playbookId: raw.id, path })
  if (problem !== undefined) expect(error.problem).toMatch(problem)
}

function withHandover(condition: Condition): Playbook {
  return tap(playbook => {
    playbook.handoverWhen = [condition]
  })
}

describe('parse: category and team come from the contract vocabulary', () => {
  it.each(CASE_CATEGORIES.map(category => [category]))('accepts the category %s', category => {
    expect(parse([{ ...wifiPlaybook(), category }]).all[0]?.category).toBe(category)
  })

  it.each([['leak'], ['Tap'], ['hot water'], ['tap ']])('rejects the category %j', category => {
    const raw: unknown = { ...wifiPlaybook(), category }
    const error = errorOf([raw])
    expect({ playbookId: error.playbookId, path: error.path }).toEqual({ playbookId: 'wifi_down', path: 'category' })
    expect(error.problem).toMatch(/unknown category .*CASE_CATEGORIES/)
  })

  const teams: Team[] = ['maintenance', 'cleaning', 'local_ops', 'guest_comms', 'guest_experience', 'central_ops', 'finance']

  it.each(teams.map(team => [team]))('accepts work for the team %s', team => {
    const raw = tap(playbook => {
      const rule = playbook.work[0]
      if (rule !== undefined) rule.team = team
    })
    expect(parse([raw]).all[0]?.work[0]?.team).toBe(team)
  })

  it.each([[0], [1.5], [-1]])('rejects version %s', version => {
    expectProblem({ ...tapPlaybook(), version }, 'version')
  })

  it('rejects a percentage above the whole nightly rate', () => {
    const raw: unknown = JSON.parse(JSON.stringify(tapPlaybook()).replace('"percent":10', '"percent":150'))
    const error = errorOf([raw])
    expect(error.path).toBe('compensation[0].basis.percent')
    expect(parse([JSON.parse(JSON.stringify(tapPlaybook()).replace('"percent":10', '"percent":100'))]).all).toHaveLength(1)
  })
})

describe('parse: compared values must fit the fact', () => {
  const wrong: [string, Condition, string, RegExp][] = [
    ['an enum typo', { fact: 'tap.location', op: 'eq', value: 'kichen' }, 'handoverWhen[0].value', /"kichen" is not an option of fact "tap.location" \(kitchen, bathroom\)/],
    ['an enum typo in a list', { fact: 'tap.location', op: 'in', value: ['kitchen', 'Bathroom'] }, 'handoverWhen[0].value[1]', /"Bathroom"/],
    ['an enum compared with a number', { fact: 'tap.location', op: 'neq', value: 1 }, 'handoverWhen[0].value', /not an option/],
    ['a boolean written as text', { fact: 'tap.drips_after_closing', op: 'eq', value: 'true' }, 'handoverWhen[0].value', /is a boolean/],
    ['a number written as text', { fact: 'tap.drops_per_minute', op: 'not_in', value: [1, '2'] }, 'handoverWhen[0].value[1]', /is a number/],
    ['text compared with a number', { fact: 'tap.model', op: 'eq', value: 5 }, 'handoverWhen[0].value', /is text/],
    ['blank text', { fact: 'tap.model', op: 'eq', value: ' ' }, 'handoverWhen[0].value', /blank/],
    ['null', { fact: 'tap.location', op: 'eq', value: null }, 'handoverWhen[0].value', /use op "unknown"/],
    ['null in a list', { fact: 'tap.drips_after_closing', op: 'in', value: [true, null] }, 'handoverWhen[0].value[1]', /null never matches/],
    ['a list', { fact: 'tap.model', op: 'eq', value: ['a'] }, 'handoverWhen[0].value', /never holds a list/],
    ['an ordering on an enum', { fact: 'tap.location', op: 'gt', value: 1 }, 'handoverWhen[0].op', /only holds for numbers/],
    ['an ordering on a boolean', { not: { fact: 'tap.drips_after_closing', op: 'lte', value: 0 } }, 'handoverWhen[0].not.op', /only holds for numbers/],
    ['a typo deep inside', { any: [{ always: true }, { all: [{ fact: 'tap.location', op: 'eq', value: 'bath' }] }] }, 'handoverWhen[0].any[1].all[0].value', /"bath"/],
    ['a reserved enum typo', { fact: RESERVED_FACTS.accessMode, op: 'eq', value: 'guest_home' }, 'handoverWhen[0].value', /guest_present, entry_consented/],
    ['a reserved boolean as text', { fact: RESERVED_FACTS.requestsCompensation, op: 'eq', value: 'yes' }, 'handoverWhen[0].value', /is a boolean/],
    ['an ordering on reserved text', { fact: RESERVED_FACTS.problem, op: 'gte', value: 1 }, 'handoverWhen[0].op', /only holds for numbers/],
  ]

  it.each(wrong)('rejects %s', (_name, condition, path, problem) => {
    expectProblem(withHandover(condition), path, problem)
  })

  it('checks every place a condition can stand', () => {
    const typo: Condition = { fact: 'tap.location', op: 'eq', value: 'kichen' }
    expectProblem(tap(p => { if (p.selfHelp[0]) p.selfHelp[0].when = typo }), 'selfHelp[0].when.value')
    expectProblem(tap(p => { if (p.work[1]) p.work[1].when = typo }), 'work[1].when.value')
    expectProblem(tap(p => { if (p.compensation[1]) p.compensation[1].when = typo }), 'compensation[1].when.value')
    expectProblem(tap(p => { if (p.systemActions[0]) p.systemActions[0].when = typo }), 'systemActions[0].when.value')
  })

  it('accepts values that fit, and the reserved facts with their own types', () => {
    const fits: Condition[] = [
      { fact: 'tap.location', op: 'in', value: ['kitchen', 'bathroom'] },
      { fact: 'tap.drips_after_closing', op: 'neq', value: false },
      { fact: 'tap.drops_per_minute', op: 'eq', value: 0 },
      { fact: 'tap.model', op: 'eq', value: 'Grohe Eurosmart' },
      { fact: RESERVED_FACTS.accessMode, op: 'eq', value: 'guest_present' },
      { fact: RESERVED_FACTS.nightsAffected, op: 'lt', value: 3 },
      { fact: 'tap.location', op: 'known' },
      { fact: 'tap.drips_after_closing', op: 'confirmed' },
    ]
    expect(parse([withHandover({ all: fits })]).all).toHaveLength(1)
  })

  it('uses the declaration of a playbook that declares a reserved fact itself', () => {
    const raw = tap(playbook => {
      playbook.facts.push({
        key: RESERVED_FACTS.accessMode,
        type: 'enum',
        options: ['guest_present', 'entry_consented', 'key_safe'],
        description: 'How the craftsman gets in.',
        source: 'reservation',
        requiredFor: [],
      })
      playbook.handoverWhen = [{ fact: RESERVED_FACTS.accessMode, op: 'eq', value: 'key_safe' }]
    })
    expect(parse([raw]).all).toHaveLength(1)
  })

  it('rejects a self-help step that can never count as solved', () => {
    expectProblem(tap(p => { if (p.selfHelp[0]) p.selfHelp[0].resolves = { fact: 'tap.drips_after_closing', value: 'no' } }), 'selfHelp[0].resolves.value', /is a boolean/)
    expectProblem(tap(p => { if (p.selfHelp[0]) p.selfHelp[0].resolves = { fact: 'tap.location', value: null } }), 'selfHelp[0].resolves.value', /null/)
  })

  it('rejects a nightsFact that is not a number', () => {
    const raw = tap(playbook => {
      const rule = playbook.compensation[0]
      if (rule?.basis.type === 'percent_of_nightly_rate') rule.basis.nightsFact = 'tap.location'
    })
    expectProblem(raw, 'compensation[0].basis.nightsFact', /must be a number/)
  })
})

describe('parse: placeholders in self-help texts', () => {
  function step(edit: (step: Playbook['selfHelp'][number]) => void): Playbook {
    return tap(playbook => {
      const second = playbook.selfHelp[1]
      if (second !== undefined) edit(second)
    })
  }

  it('accepts the fixture, whose placeholder is listed under requiresAttributes', () => {
    expect(parse([tapPlaybook()]).all[0]?.selfHelp[1]?.requiresAttributes).toEqual(['water.main_valve_location'])
  })

  it('rejects a placeholder whose attribute is not listed, in any language', () => {
    expectProblem(step(s => { s.requiresAttributes = [] }), 'selfHelp[1].instruction.en', /\{\{unit\.water\.main_valve_location\}\} needs "water\.main_valve_location" under requiresAttributes/)
    expectProblem(step(s => { s.instruction = { en: 'Close the valve.', de: 'Ventil: {{ unit.water.valve }}.' } }), 'selfHelp[1].instruction.de', /"water\.valve"/)
    expectProblem(step(s => { s.successCheck = { en: 'The {{unit.tap.model}} is dry.' } }), 'selfHelp[1].successCheck.en', /"tap\.model"/)
  })

  it.each([['{{Unit.x}}'], ['{{unit. }}'], ['{{unit.}}'], ['{{unit.router location}}'], ['{{value}}'], ['{{ code }}']])(
    'rejects %s, which renderInstruction cannot fill',
    placeholder => {
      expectProblem(step(s => { s.instruction = { en: `Look at ${placeholder}.` } }), 'selfHelp[1].instruction.en', /cannot be filled here/)
    },
  )

  it.each([['access.door_code'], ['wifi_password'], ['lockbox_code'], ['building.Building_Code'], ['router.password'], ['safe.secret']])(
    'rejects a step that needs the secret-looking attribute %s',
    key => {
      expectProblem(step(s => { s.requiresAttributes = [key] }), 'selfHelp[1].requiresAttributes[0]', /looks like a secret/)
    },
  )

  it.each([
    ['work[0].guestLabel.de', (p: Playbook) => { if (p.work[0]) p.work[0].guestLabel = { en: 'A plumber comes', de: 'Installateur für {{unit.tap.model}}' } }],
    ['safety.guestSafetyNote.en', (p: Playbook) => { p.safety.guestSafetyNote = { en: 'The valve is {{unit.water.main_valve_location}}' } }],
    ['systemActions[0].confirmation.en', (p: Playbook) => { if (p.systemActions[0]) p.systemActions[0].confirmation = { en: 'Valve: {{ unit.x }}' } }],
    ['facts[0].askGuest.en', (p: Playbook) => { if (p.facts[0]) p.facts[0].askGuest = { en: 'Is it the {{unit.tap.model}}?' } }],
  ] as const)('rejects a unit placeholder at %s, where nothing fills it', (path, edit) => {
    expectProblem(tap(edit), path, /only filled in selfHelp instruction and successCheck/)
  })

  it('leaves {{value}} in fact summaries alone', () => {
    expect(parse([tapPlaybook()]).all[0]?.facts[0]?.summary?.en).toContain('{{value}}')
  })
})

describe('parse: options, labels and questions of facts', () => {
  function fact(index: number, edit: (spec: FactSpec) => void): Playbook {
    return tap(playbook => {
      const spec = playbook.facts[index]
      if (spec !== undefined) edit(spec)
    })
  }

  it('rejects an option label for something that is not an option', () => {
    expectProblem(fact(0, s => { s.optionLabels = { kitchen: { en: 'kitchen' }, bathrom: { en: 'bathroom' } } }), 'facts[0].optionLabels.bathrom', /not one of the options \(kitchen, bathroom\)/)
  })

  it('rejects options and option labels on a fact that is not an enum', () => {
    expectProblem(fact(1, s => { s.options = ['yes', 'no'] }), 'facts[1].options', /only a fact of type "enum"/)
    expectProblem(fact(1, s => { s.optionLabels = { true: { en: 'yes' } } }), 'facts[1].optionLabels', /only a fact of type "enum"/)
  })

  it('rejects a blank or repeated option', () => {
    expectProblem(fact(0, s => { s.options = ['kitchen', ' '] }), 'facts[0].options[1]', /blank/)
    expectProblem(fact(0, s => { s.options = ['kitchen', 'bathroom', 'kitchen']; s.optionLabels = undefined }), 'facts[0].options[2]', /duplicate entry "kitchen", already used by facts\[0\]\.options\[0\]/)
  })

  it('rejects a guest fact required for a stage without a question for the guest', () => {
    expectProblem(fact(0, s => { s.askGuest = undefined }), 'facts[0].askGuest', /needs askGuest/)
    expectProblem(fact(1, s => { delete s.askGuest }), 'facts[1].askGuest', /needs askGuest/)
  })

  it('does not ask for a question where none is put to the guest', () => {
    const raw = tap(playbook => {
      for (const spec of playbook.facts) if (spec.source !== 'guest' || spec.requiredFor.length === 0) delete spec.askGuest
    })
    expect(parse([raw]).all).toHaveLength(1)
  })
})

describe('parse: no compensation depends on a review threat', () => {
  const threat: FactSpec = {
    key: 'guest.threatens_bad_review',
    type: 'boolean',
    description: 'The guest threatens to write a bad review.',
    source: 'guest',
    requiredFor: [],
  }

  function withThreatFact(edit: (playbook: Playbook) => void): Playbook {
    return tap(playbook => {
      playbook.facts.push(threat, { ...threat, key: 'guest.mentions_Review', type: 'number' })
      edit(playbook)
    })
  }

  const threatening: [string, Condition, string][] = [
    ['guest.threatens_bad_review', { fact: 'guest.threatens_bad_review', op: 'eq', value: true }, 'compensation[0].when.fact'],
    ['guest.mentions_Review', { any: [{ always: true }, { not: { fact: 'guest.mentions_Review', op: 'known' } }] }, 'compensation[0].when.any[1].not.fact'],
  ]

  it.each(threatening)('rejects a compensation rule whose condition names %s', (_key, when, path) => {
    expectProblem(withThreatFact(p => { if (p.compensation[0]) p.compensation[0].when = when }), path, /a threat of a bad review does not change the amount/)
  })

  it('rejects such a fact as the nights of a percentage', () => {
    const raw = withThreatFact(playbook => {
      const rule = playbook.compensation[0]
      if (rule?.basis.type === 'percent_of_nightly_rate') rule.basis.nightsFact = 'guest.mentions_Review'
    })
    expectProblem(raw, 'compensation[0].basis.nightsFact', /bad review/)
  })

  it('lets the same fact hand the case to a person', () => {
    const raw = withThreatFact(playbook => {
      playbook.handoverWhen = [{ fact: 'guest.threatens_bad_review', op: 'eq', value: true }]
    })
    expect(parse([raw]).all[0]?.handoverWhen).toHaveLength(1)
  })
})

describe('playbookApi: confirmedOnly reaches money and system actions through the contract', () => {
  it('holds back compensation and system actions on facts nobody has confirmed', () => {
    const [playbook] = parse([tapPlaybook()]).all
    if (playbook === undefined) throw new Error('tap playbook missing')
    const inferred = factSet({ 'tap.visible_damage': true }, 'inferred')
    const confirmed = factSet({ 'tap.visible_damage': true }, 'guest_confirmed')
    expect(playbookApi.applicableCompensation(playbook, inferred).map(rule => rule.id)).toEqual(['damage_voucher'])
    expect(playbookApi.applicableCompensation(playbook, inferred, { confirmedOnly: true })).toEqual([])
    expect(playbookApi.applicableCompensation(playbook, confirmed, { confirmedOnly: true }).map(rule => rule.id)).toEqual(['damage_voucher'])
    const located = factSet({ 'tap.location': 'kitchen' }, 'inferred')
    expect(playbookApi.applicableSystemActions(playbook, located).map(rule => rule.id)).toEqual(['send_valve_info'])
    expect(playbookApi.applicableSystemActions(playbook, located, { confirmedOnly: true })).toEqual([])
  })
})
