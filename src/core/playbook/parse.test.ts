import { describe, expect, it } from 'vitest'
import { RESERVED_FACTS } from '@core/contracts'
import type { Condition, FactValue } from '@core/contracts'
import { playbookApi, PlaybookParseError } from './index'
import { MAX_CONDITION_DEPTH } from './schema'
import { deepFreeze, factSet, tapPlaybook, wifiPlaybook } from './test-fixtures'

const { parse } = playbookApi

// ---------------------------------------------------------------------------------------------------
// Helpers: change one place of a valid playbook, then look at the error
// ---------------------------------------------------------------------------------------------------

const REMOVE = Symbol('remove')

function isContainer(value: unknown): value is Record<string | number, unknown> {
  return typeof value === 'object' && value !== null
}

/** "work[0].when.all[1]" -> ['work', 0, 'when', 'all', 1] */
function segments(path: string): (string | number)[] {
  return [...path.matchAll(/([^.[\]]+)|\[(\d+)\]/g)].map(match => (match[2] === undefined ? String(match[1]) : Number(match[2])))
}

function valueAt(root: unknown, path: string): unknown {
  return segments(path).reduce<unknown>((current, key) => (isContainer(current) ? current[key] : undefined), root)
}

/** Sets the value at a path, or removes the key when the value is REMOVE. */
function change(root: unknown, path: string, value: unknown): void {
  const keys = segments(path)
  const last = keys.pop()
  const parent = keys.reduce<unknown>((current, key) => (isContainer(current) ? current[key] : undefined), root)
  if (last === undefined || !isContainer(parent)) throw new Error(`test helper: nothing to change at ${path}`)
  if (value === REMOVE) delete parent[last]
  else parent[last] = value
}

/** The tap playbook with one place changed. */
function tapWith(path: string, value: unknown): unknown {
  const raw = tapPlaybook()
  change(raw, path, value)
  return raw
}

/** Calls visit for every object and list inside a value, the value itself included. */
function walk(value: unknown, visit: (container: object) => void): void {
  if (typeof value !== 'object' || value === null) return
  visit(value)
  for (const child of Object.values(value)) walk(child, visit)
}

function errorOf(raw: unknown[]): PlaybookParseError {
  try {
    parse(raw)
  } catch (error) {
    if (error instanceof PlaybookParseError) return error
    throw error
  }
  throw new Error('parse accepted the playbooks')
}

/** Asserts that parse rejects the tap playbook and names it and the given path. */
function expectTapProblem(raw: unknown, path: string, problem?: RegExp): void {
  const error = errorOf([raw])
  expect({ playbookId: error.playbookId, index: error.index, path: error.path }).toEqual({ playbookId: 'tap_drip', index: 0, path })
  expect(error.message).toContain('"tap_drip"')
  if (path !== '') expect(error.message).toContain(` at ${path}: `)
  if (problem !== undefined) expect(error.problem).toMatch(problem)
}

// ---------------------------------------------------------------------------------------------------

describe('parse: valid playbooks', () => {
  it('returns the playbooks in order and by id', () => {
    const set = parse([tapPlaybook(), wifiPlaybook()])
    expect(set.all.map(playbook => playbook.id)).toEqual(['tap_drip', 'wifi_down'])
    expect(Object.keys(set.byId)).toEqual(['tap_drip', 'wifi_down'])
    expect(set.byId['tap_drip']).toBe(set.all[0])
    expect(set.byId['wifi_down']).toBe(set.all[1])
    expect(set.byId).toEqual({ tap_drip: tapPlaybook(), wifi_down: wifiPlaybook() })
    expect(JSON.parse(JSON.stringify(set.byId))).toEqual({ tap_drip: tapPlaybook(), wifi_down: wifiPlaybook() })
  })

  it('keeps every value of the input', () => {
    const set = parse([tapPlaybook(), wifiPlaybook()])
    expect(set.all).toEqual([tapPlaybook(), wifiPlaybook()])
  })

  it('accepts an empty list', () => {
    const set = parse([])
    expect(set.all).toEqual([])
    expect(Object.keys(set.byId)).toEqual([])
  })

  it('returns new objects and leaves the input untouched', () => {
    const raw = deepFreeze(tapPlaybook())
    const [parsed] = parse([raw]).all
    expect(parsed).toEqual(raw)
    expect(parsed).not.toBe(raw)
    expect(parsed?.facts).not.toBe(raw.facts)
    expect(parsed?.facts[0]).not.toBe(raw.facts[0])
    expect(parsed?.title).not.toBe(raw.title)
    expect(parsed?.work[0]?.when).not.toBe(raw.work[0]?.when)
    expect(parsed?.selfHelp[1]?.when).not.toBe(raw.selfHelp[1]?.when)
    expect(parsed?.handoverWhen[1]).not.toBe(raw.handoverWhen[1])
  })

  it('shares no object or list with the input, however deep', () => {
    const raw = [tapPlaybook(), wifiPlaybook()]
    const inputs = new Set<unknown>()
    walk(raw, value => inputs.add(value))
    const shared: unknown[] = []
    walk(parse(raw), value => {
      if (inputs.has(value)) shared.push(value)
    })
    expect(inputs.size).toBeGreaterThan(100)
    expect(shared).toEqual([])
  })

  it('accepts rules that share one condition or one text object', () => {
    const raw = tapPlaybook()
    const stillDrips: Condition = { all: [{ fact: 'tap.drips_after_closing', op: 'eq', value: true }] }
    const label = { en: 'Repair the tap', de: 'Hahn reparieren' }
    change(raw, 'work[0].when', stillDrips)
    change(raw, 'work[1].when', stillDrips)
    change(raw, 'handoverWhen', [stillDrips, { not: stillDrips }, { any: [stillDrips, stillDrips] }])
    change(raw, 'work[0].title', label)
    change(raw, 'work[0].guestLabel', label)
    change(raw, 'work[1].title', label)
    const [parsed] = parse([raw]).all
    expect(parsed).toEqual(raw)
    expect(parsed?.work[1]?.when).toEqual(stillDrips)
    expect(parsed?.handoverWhen[2]).toEqual({ any: [stillDrips, stillDrips] })
  })

  it('gives the same result for the same input', () => {
    expect(parse([tapPlaybook()])).toEqual(parse([tapPlaybook()]))
  })

  it('does not resolve ids to members of Object.prototype', () => {
    const { byId } = parse([tapPlaybook()])
    for (const id of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) expect(byId[id], id).toBeUndefined()
    expect('constructor' in byId).toBe(false)
  })

  it('keeps a playbook whose id is the name of a member of Object.prototype apart from that member', () => {
    const set = parse([{ ...wifiPlaybook(), id: 'constructor' }, { ...tapPlaybook(), id: '__proto__' }])
    expect(set.byId['constructor']).toBe(set.all[0])
    expect(set.byId['__proto__']).toBe(set.all[1])
  })

  it('accepts further languages and optional parts that are explicitly undefined', () => {
    const raw = tapPlaybook()
    change(raw, 'title', { en: 'Dripping tap', de: 'Tropfender Wasserhahn', fr: 'Robinet qui goutte', it: undefined })
    change(raw, 'media', undefined)
    change(raw, 'facts[2].requiredFor', [])
    change(raw, 'incident', undefined)
    change(raw, 'facts[3].askGuest', undefined)
    const [parsed] = parse([raw]).all
    expect(parsed?.title['fr']).toBe('Robinet qui goutte')
    expect(parsed?.media).toBeUndefined()
  })

  const reservedValues: Record<string, FactValue> = {
    [RESERVED_FACTS.problem]: 'the heating is off',
    [RESERVED_FACTS.requestsCompensation]: true,
    [RESERVED_FACTS.accessMode]: 'entry_consented',
    [RESERVED_FACTS.accessFrom]: '2026-11-28T12:00:00.000Z',
    [RESERVED_FACTS.accessTo]: '2026-11-28T14:00:00.000Z',
    [RESERVED_FACTS.nightsAffected]: 2,
  }

  it.each(Object.entries(RESERVED_FACTS))('accepts the reserved fact %s (%s) without a declaration', (_name, key) => {
    const value = reservedValues[key]
    if (value === undefined) throw new Error(`no test value for ${key}`)
    const raw = wifiPlaybook()
    raw.handoverWhen = [{ any: [{ fact: key, op: 'known' }, { not: { fact: key, op: 'eq', value } }] }]
    raw.selfHelp = [
      { id: 'step', when: { fact: key, op: 'unknown' }, instruction: { en: 'Try it.' }, requiresAttributes: [], resolves: { fact: key, value }, maxAttempts: 1, liveCoachable: false },
    ]
    raw.compensation = [{ id: 'c', when: { fact: key, op: 'confirmed' }, kind: 'refund', basis: { type: 'fixed', amount: { amountMinor: 500, currency: 'EUR' } }, offer: 'on_request' }]
    expect(parse([raw]).all).toHaveLength(1)
  })

  it('lets a playbook declare a reserved fact itself', () => {
    const raw = wifiPlaybook()
    raw.facts = [{ key: RESERVED_FACTS.nightsAffected, type: 'number', description: 'Nights without wifi.', source: 'reservation', requiredFor: ['plan'] }]
    expect(parse([raw]).all[0]?.facts).toHaveLength(1)
  })

  const conditions: Condition[] = [
    { fact: 'tap.location', op: 'eq', value: 'kitchen' },
    { fact: 'tap.location', op: 'neq', value: 'bathroom' },
    { fact: 'tap.drips_after_closing', op: 'eq', value: false },
    { fact: 'tap.drops_per_minute', op: 'neq', value: 0 },
    { fact: 'tap.location', op: 'in', value: ['kitchen', 'bathroom'] },
    { fact: 'tap.location', op: 'not_in', value: [] },
    { fact: 'tap.drops_per_minute', op: 'gt', value: 0 },
    { fact: 'tap.drops_per_minute', op: 'gte', value: -1.5 },
    { fact: 'tap.drops_per_minute', op: 'lt', value: 10 },
    { fact: 'tap.drops_per_minute', op: 'lte', value: 10 },
    { fact: 'tap.location', op: 'known' },
    { fact: 'tap.location', op: 'unknown' },
    { fact: 'tap.location', op: 'confirmed' },
    { all: [] },
    { any: [] },
    { all: [{ always: true }, { any: [{ not: { fact: 'tap.location', op: 'known' } }] }] },
    { not: { not: { always: true } } },
    { always: true },
  ]

  it.each(conditions.map(condition => ({ condition, name: JSON.stringify(condition) })))('accepts the condition $name', ({ condition }) => {
    const [parsed] = parse([tapWith('handoverWhen', [condition])]).all
    expect(parsed?.handoverWhen).toEqual([condition])
  })

  it(`accepts conditions nested ${MAX_CONDITION_DEPTH} levels deep`, () => {
    let condition: Condition = { fact: 'tap.location', op: 'known' }
    for (let depth = 1; depth < MAX_CONDITION_DEPTH; depth += 1) condition = depth % 2 === 0 ? { not: condition } : { all: [condition] }
    expect(parse([tapWith('work[0].when', condition)]).all[0]?.work[0]?.when).toEqual(condition)
  })

  it('returns playbooks the rest of the api can work with', () => {
    const set = parse([tapPlaybook(), wifiPlaybook()])
    const tap = set.byId['tap_drip']
    if (tap === undefined) throw new Error('tap playbook missing')
    const facts = factSet({ 'tap.location': 'kitchen', 'tap.drips_after_closing': true }, 'guest_confirmed')
    expect(playbookApi.missingFacts(tap, facts, 'plan').map(spec => spec.key)).toEqual(['tap.visible_damage'])
    expect(playbookApi.applicableWork(tap, facts, { confirmedOnly: true }).map(rule => rule.id)).toEqual(['repair_tap'])
    expect(playbookApi.classifierCandidates(set).map(candidate => candidate.id)).toEqual(['tap_drip', 'wifi_down'])
  })
})

describe('parse: input that is not a list of objects', () => {
  it.each([['a string', 'tap'], ['an object', { all: [] }], ['nothing', undefined], ['null', null]])('rejects %s instead of a list', (_name, raw) => {
    expect(() => parse(raw as unknown as unknown[])).toThrow(/expected a list of playbooks/)
  })

  it.each([['a string', 'tap'], ['null', null], ['a list', []], ['a number', 7], ['nothing', undefined]])(
    'rejects %s instead of a playbook and names it by position',
    (_name, item) => {
      const error = errorOf([tapPlaybook(), item])
      expect({ playbookId: error.playbookId, index: error.index, path: error.path }).toEqual({ playbookId: undefined, index: 1, path: '' })
      expect(error.message).toMatch(/^Invalid playbook \(index 1\): /)
    },
  )
})

describe('parse: shape of a playbook', () => {
  const required = ['version', 'category', 'title', 'description', 'examples', 'safety', 'facts', 'selfHelp', 'evidence', 'work', 'compensation', 'systemActions', 'guestMessaging', 'handoverWhen']

  it.each(required)('rejects a playbook without %s', key => {
    expectTapProblem(tapWith(key, REMOVE), key)
  })

  const requiredInside = [
    'safety.emergency',
    'safety.alwaysHuman',
    'guestMessaging.neverSay',
    'facts[0].key',
    'facts[0].type',
    'facts[0].description',
    'facts[0].source',
    'facts[0].requiredFor',
    'selfHelp[0].id',
    'selfHelp[0].when',
    'selfHelp[0].instruction',
    'selfHelp[0].requiresAttributes',
    'selfHelp[0].maxAttempts',
    'selfHelp[0].liveCoachable',
    'selfHelp[0].resolves.fact',
    'selfHelp[0].resolves.value',
    'evidence[0].id',
    'evidence[0].description',
    'evidence[0].kind',
    'evidence[0].required',
    'work[0].id',
    'work[0].when',
    'work[0].team',
    'work[0].scopeLevel',
    'work[0].title',
    'work[0].guestLabel',
    'work[0].priority',
    'work[0].due',
    'work[0].due.kind',
    'work[0].due.bufferHours',
    'work[1].due.hours',
    'work[0].needsAccess',
    'work[0].actFirst',
    'work[0].equipment',
    'work[0].blockOnMissingEquipment',
    'work[0].evidence',
    'compensation[0].id',
    'compensation[0].when',
    'compensation[0].kind',
    'compensation[0].basis',
    'compensation[0].basis.type',
    'compensation[0].basis.percent',
    'compensation[1].basis.amount',
    'compensation[1].basis.amount.amountMinor',
    'compensation[1].basis.amount.currency',
    'compensation[0].offer',
    'systemActions[0].id',
    'systemActions[0].when',
    'systemActions[0].action',
    'systemActions[0].confirmation',
    'systemActions[0].precondition.kind',
    'systemActions[0].precondition.hours',
    'media.purpose',
    'media.request',
    'media.offerLiveSessionWhenUnclear',
    'incident.mergeScope',
    'incident.minReports',
    'incident.withinHours',
  ]

  it.each(requiredInside)('rejects a playbook without %s', path => {
    expectTapProblem(tapWith(path, REMOVE), path)
  })

  const optional = [
    'safety.guestSafetyNote',
    'facts[3].askGuest',
    'facts[0].summary',
    'facts[0].optionLabels',
    'facts[1].options',
    'selfHelp[0].successCheck',
    'selfHelp[0].resolves',
    'evidence[0].hint',
    'work[0].skill',
    'work[0].likelyParts',
    'compensation[0].basis.nightsFact',
    'systemActions[0].precondition',
    'systemActions[0].refusal',
    'media',
    'media.windowHoursAfterCheckIn',
    'guestMessaging.tone',
    'incident',
  ]

  it.each(optional)('accepts a playbook without the optional %s', path => {
    const raw = tapWith(path, REMOVE)
    // Without media the media fact of the fixture could never be obtained, so no stage may wait for it.
    if (path === 'media') change(raw, 'facts[2].requiredFor', [])
    expect(parse([raw]).all).toHaveLength(1)
  })

  const wrongValues: [string, unknown][] = [
    ['version', '3'],
    ['version', Number.NaN],
    ['title', 'Dripping tap'],
    ['description', 5],
    ['examples', 'The tap drips'],
    ['examples[1]', 7],
    ['safety', true],
    ['safety.emergency', 'no'],
    ['safety.alwaysHuman', 0],
    ['facts', {}],
    ['facts[0]', 'tap.location'],
    ['facts[0].type', 'list'],
    ['facts[0].options', 'kitchen'],
    ['facts[0].options[1]', 2],
    ['facts[0].description', null],
    ['facts[0].source', 'staff'],
    ['facts[0].requiredFor', 'plan'],
    ['facts[0].requiredFor[0]', 'dispatch'],
    ['facts[0].optionLabels', ['kitchen']],
    ['facts[4].attributeKey', 5],
    ['selfHelp[0].requiresAttributes', 'water.main_valve_location'],
    ['selfHelp[1].requiresAttributes[0]', ''],
    ['selfHelp[0].maxAttempts', 1.5],
    ['selfHelp[0].maxAttempts', -1],
    ['selfHelp[0].maxAttempts', '2'],
    ['selfHelp[0].liveCoachable', 1],
    ['selfHelp[0].resolves', 'tap.drips_after_closing'],
    ['selfHelp[0].resolves.value', { solved: true }],
    ['evidence[0].kind', 'photo'],
    ['evidence[0].required', 'yes'],
    ['work[0].team', 'plumbers'],
    ['work[0].skill', 3],
    ['work[0].scopeLevel', 'city'],
    ['work[0].priority', 'urgent'],
    ['work[0].due', 'asap'],
    ['work[0].due.kind', 'someday'],
    ['work[0].due.bufferHours', -1],
    ['work[1].due.hours', '6'],
    ['work[0].needsAccess', 'yes'],
    ['work[0].actFirst', null],
    ['work[0].equipment', 'bathroom.tap.model'],
    ['work[0].equipment[0]', ' '],
    ['work[0].blockOnMissingEquipment', 0],
    ['work[0].evidence', 'tap_closeup'],
    ['work[0].evidence[0]', 4],
    ['work[0].likelyParts', { en: 'Cartridge' }],
    ['compensation[0].kind', 'cash'],
    ['compensation[0].offer', 'always'],
    ['compensation[0].basis.type', 'flat'],
    ['compensation[0].basis.percent', -5],
    ['compensation[0].basis.percent', '10'],
    ['compensation[0].basis.nightsFact', ''],
    ['compensation[1].basis.amount', 2000],
    ['compensation[1].basis.amount.amountMinor', 19.99],
    ['compensation[1].basis.amount.amountMinor', -100],
    ['compensation[1].basis.amount.currency', 'USD'],
    ['systemActions[0].action', 'open_door'],
    ['systemActions[0].precondition.kind', 'guest_is_nice'],
    ['systemActions[0].precondition.hours', -2],
    ['media', 'damage'],
    ['media.purpose', 'selfie'],
    ['media.request', 'sometimes'],
    ['media.windowHoursAfterCheckIn', -1],
    ['media.offerLiveSessionWhenUnclear', 'yes'],
    ['guestMessaging.neverSay', 'costs'],
    ['guestMessaging.neverSay[0]', 1],
    ['guestMessaging.tone', false],
    ['handoverWhen', { always: true }],
    ['incident.mergeScope', 'city'],
    ['incident.minReports', 0],
    ['incident.minReports', 2.5],
    ['incident.withinHours', -24],
  ]

  it.each(wrongValues.map(([path, value]) => ({ path, value, shown: JSON.stringify(value) ?? String(value) })))('rejects $path = $shown', ({ path, value }) => {
    expectTapProblem(tapWith(path, value), path)
  })

  const blankIds = ['category', 'facts[0].key', 'selfHelp[0].id', 'evidence[0].id', 'work[0].id', 'compensation[0].id', 'systemActions[0].id']

  it.each(blankIds)('rejects a blank %s', path => {
    expectTapProblem(tapWith(path, ''), path, /blank/)
    expectTapProblem(tapWith(path, '  '), path, /blank/)
  })

  it.each([['missing', REMOVE], ['blank', ' '], ['not text', 12]])('names a playbook whose id is %s by position', (_name, id) => {
    const error = errorOf([wifiPlaybook(), tapWith('id', id)])
    expect({ playbookId: error.playbookId, index: error.index, path: error.path }).toEqual({ playbookId: undefined, index: 1, path: 'id' })
    expect(error.message).toMatch(/^Invalid playbook \(index 1\) at id: /)
  })

  const closedObjects = [
    '',
    'safety',
    'facts[0]',
    'selfHelp[0]',
    'selfHelp[0].resolves',
    'evidence[0]',
    'work[0]',
    'work[0].due',
    'work[1].due',
    'compensation[0]',
    'compensation[0].basis',
    'compensation[1].basis',
    'compensation[1].basis.amount',
    'systemActions[0]',
    'systemActions[0].precondition',
    'media',
    'guestMessaging',
    'incident',
  ]

  it.each(closedObjects)('rejects a key the contract does not know in "%s"', objectPath => {
    const path = objectPath === '' ? 'surprise' : `${objectPath}.surprise`
    expectTapProblem(tapWith(path, 1), path, /unrecognized key/)
  })

  it('catches a misspelt optional key instead of dropping it silently', () => {
    const raw = tapPlaybook()
    change(raw, 'facts[0].askGuset', valueAt(raw, 'facts[0].askGuest'))
    change(raw, 'facts[0].askGuest', REMOVE)
    expectTapProblem(raw, 'facts[0].askGuset', /unrecognized key/)
  })

  it('writes keys that are not plain names in brackets', () => {
    expectTapProblem(tapWith('safety', { emergency: false, alwaysHuman: false, 'safety note': { en: 'x' } }), 'safety["safety note"]')
  })
})

describe('parse: every text needs an English version', () => {
  const texts = [
    'title',
    'safety.guestSafetyNote',
    'facts[0].askGuest',
    'facts[0].summary',
    'facts[0].optionLabels.kitchen',
    'facts[0].optionLabels.bathroom',
    'selfHelp[0].instruction',
    'selfHelp[0].successCheck',
    'selfHelp[1].instruction',
    'evidence[0].description',
    'evidence[0].hint',
    'evidence[1].description',
    'work[0].title',
    'work[0].guestLabel',
    'work[0].likelyParts[0]',
    'work[1].title',
    'work[1].guestLabel',
    'systemActions[0].confirmation',
    'systemActions[0].refusal',
  ]

  it('covers a text at each of these places in the fixture', () => {
    const raw = tapPlaybook()
    for (const path of texts) expect(valueAt(raw, `${path}.en`), path).toEqual(expect.any(String))
  })

  it.each(texts)('rejects %s without en', path => {
    expectTapProblem(tapWith(`${path}.en`, REMOVE), `${path}.en`)
    expectTapProblem(tapWith(path, { de: 'Nur Deutsch' }), `${path}.en`)
  })

  it.each(texts)('rejects %s with a blank en', path => {
    expectTapProblem(tapWith(`${path}.en`, '  '), `${path}.en`, /blank/)
  })

  it.each(texts)('rejects %s when a translation is not text', path => {
    expectTapProblem(tapWith(`${path}.fr`, 5), `${path}.fr`)
  })

  it('rejects a text that is not an object', () => {
    expectTapProblem(tapWith('work[0].guestLabel', 'A plumber comes'), 'work[0].guestLabel')
    expectTapProblem(tapWith('work[0].likelyParts[0]', 'Cartridge'), 'work[0].likelyParts[0]')
  })
})

describe('parse: shape of conditions', () => {
  const tooDeep = Array.from({ length: MAX_CONDITION_DEPTH }).reduce<Condition>(inner => ({ not: inner }), { always: true })
  const broken: [string, unknown, string][] = [
    ['text', 'tap.location is known', ''],
    ['null', null, ''],
    ['a list', [], ''],
    ['an empty object', {}, ''],
    ['an object with unknown keys only', { when: 'always' }, ''],
    ['a comparison without op', { fact: 'tap.location' }, 'op'],
    ['an unknown op', { fact: 'tap.location', op: 'equals', value: 'kitchen' }, 'op'],
    ['a comparison without fact', { op: 'eq', value: 'kitchen' }, 'fact'],
    ['a fact that is not text', { fact: 5, op: 'known' }, 'fact'],
    ['a blank fact', { fact: ' ', op: 'known' }, 'fact'],
    ['eq without value', { fact: 'tap.location', op: 'eq' }, 'value'],
    ['eq with an object', { fact: 'tap.location', op: 'eq', value: { is: 'kitchen' } }, 'value'],
    ['eq with a list of numbers', { fact: 'tap.location', op: 'neq', value: [1, 2] }, 'value'],
    ['in without a list', { fact: 'tap.location', op: 'in', value: 'kitchen' }, 'value'],
    ['in with an object in the list', { fact: 'tap.location', op: 'not_in', value: ['kitchen', {}] }, 'value[1]'],
    ['gt with text', { fact: 'tap.drops_per_minute', op: 'gt', value: '5' }, 'value'],
    ['lte with a list', { fact: 'tap.drops_per_minute', op: 'lte', value: [5] }, 'value'],
    ['gte without value', { fact: 'tap.drops_per_minute', op: 'gte' }, 'value'],
    ['lt with infinity', { fact: 'tap.drops_per_minute', op: 'lt', value: Number.POSITIVE_INFINITY }, 'value'],
    ['known with a value', { fact: 'tap.location', op: 'known', value: true }, 'value'],
    ['a comparison with a further key', { fact: 'tap.location', op: 'eq', value: 'kitchen', negate: true }, 'negate'],
    ['a comparison that is also a group', { fact: 'tap.location', op: 'unknown', all: [] }, 'all'],
    ['all without a list', { all: { always: true } }, 'all'],
    ['any without a list', { any: 'x' }, 'any'],
    ['all with a broken part', { all: [{ always: true }, 'x'] }, 'all[1]'],
    ['any with an empty part', { any: [{}] }, 'any[0]'],
    ['not with a list', { not: [{ always: true }] }, 'not'],
    ['not with nothing', { not: undefined }, 'not'],
    ['always false', { always: false }, 'always'],
    ['always as text', { always: 'true' }, 'always'],
    ['always with a further key', { always: true, because: 'x' }, 'because'],
    ['two groups in one object', { all: [], any: [] }, 'any'],
    ['a group with a further key', { not: { always: true }, otherwise: 1 }, 'otherwise'],
    ['a mistake deep inside', { any: [{ always: true }, { all: [{ not: { fact: 'tap.drops_per_minute', op: 'gt', value: 'x' } }] }] }, 'any[1].all[0].not.value'],
    ['an unknown key deep inside', { all: [{ any: [{ fact: 'tap.location', op: 'known', extra: 1 }] }] }, 'all[0].any[0].extra'],
    [`${MAX_CONDITION_DEPTH + 1} levels`, tooDeep, Array.from({ length: MAX_CONDITION_DEPTH }, () => 'not').join('.')],
  ]

  it.each(broken)('rejects %s', (_name, condition, where) => {
    const path = where === '' ? 'work[0].when' : `work[0].when.${where}`
    expectTapProblem(tapWith('work[0].when', condition), path)
  })

  const slots = ['selfHelp[0].when', 'selfHelp[1].when', 'work[1].when', 'compensation[0].when', 'compensation[1].when', 'systemActions[0].when', 'handoverWhen[0]', 'handoverWhen[1]']

  it.each(slots)('checks the condition at %s', slot => {
    expectTapProblem(tapWith(slot, { all: [{ fact: 'tap.location', op: 'between', value: [1, 2] }] }), `${slot}.all[0].op`)
    expectTapProblem(tapWith(slot, 'always'), slot, /expected a condition/)
  })

  it('says how deep conditions may be nested', () => {
    expect(errorOf([tapWith('work[0].when', tooDeep)]).problem).toMatch(new RegExp(`nested deeper than ${MAX_CONDITION_DEPTH} levels`))
  })

  it('rejects a condition that contains itself, at the place where the loop closes', () => {
    const loop: { all: unknown[] } = { all: [{ always: true }] }
    loop.all.push({ not: loop })
    expectTapProblem(tapWith('work[0].when', loop), 'work[0].when.all[1].not', /contains itself/)
  })

  it('rejects a loop with many branches without trying every way through it', () => {
    const loop: { any: unknown[] } = { any: [] }
    for (let branch = 0; branch < 40; branch += 1) loop.any.push({ all: [loop, loop] })
    expectTapProblem(tapWith('handoverWhen[1]', loop), 'handoverWhen[1].any[0].all[0]', /contains itself/)
  })

  it('rejects a playbook that contains itself anywhere else', () => {
    const raw: Record<string, unknown> = { ...tapPlaybook() }
    raw['safety'] = { emergency: false, alwaysHuman: false, guestSafetyNote: raw }
    expectTapProblem(raw, 'safety.guestSafetyNote', /contains itself/)
  })
})

describe('parse: references inside a playbook', () => {
  const lists: [string, string][] = [
    ['facts', 'key'],
    ['selfHelp', 'id'],
    ['evidence', 'id'],
    ['work', 'id'],
    ['compensation', 'id'],
    ['systemActions', 'id'],
  ]

  it.each(lists)('rejects two entries of %s with the same %s', (list, field) => {
    const raw = tapPlaybook()
    const entries = valueAt(raw, list)
    if (!Array.isArray(entries)) throw new Error(`fixture has no list ${list}`)
    const position = entries.length
    entries.push(structuredClone(entries[0]))
    expectTapProblem(raw, `${list}[${position}].${field}`, new RegExp(`duplicate ${field} ".+", already used by ${list}\\[0\\]`))
  })

  it('reports the later of two equal ids, wherever the first one is', () => {
    expectTapProblem(tapWith('facts[3].key', 'tap.drips_after_closing'), 'facts[3].key', /already used by facts\[1\]/)
    expectTapProblem(tapWith('work[1].id', 'repair_tap'), 'work[1].id', /already used by work\[0\]/)
  })

  it('allows the same id in different lists', () => {
    const raw = tapPlaybook()
    change(raw, 'work[1].id', 'close_fully')
    change(raw, 'compensation[1].id', 'close_fully')
    change(raw, 'systemActions[0].id', 'close_fully')
    change(raw, 'evidence[1].id', 'close_fully')
    change(raw, 'work[0].evidence[1]', 'close_fully')
    expect(parse([raw]).all).toHaveLength(1)
  })

  it('rejects an enum fact without options', () => {
    expectTapProblem(tapWith('facts[0].options', REMOVE), 'facts[0].options', /enum/)
    expectTapProblem(tapWith('facts[0].options', []), 'facts[0].options', /at least one option/)
    expectTapProblem(tapWith('facts[1].type', 'enum'), 'facts[1].options', /enum/)
  })

  it('does not ask other fact types for options', () => {
    const raw = tapPlaybook()
    for (const [index, type] of [[1, 'boolean'], [3, 'number'], [4, 'text']] as const) {
      expect(valueAt(raw, `facts[${index}].type`)).toBe(type)
      expect(valueAt(raw, `facts[${index}].options`)).toBeUndefined()
    }
    expect(parse([raw]).all).toHaveLength(1)
  })

  it('rejects a unit_attribute fact without attributeKey', () => {
    expectTapProblem(tapWith('facts[4].attributeKey', REMOVE), 'facts[4].attributeKey', /unit_attribute/)
    expectTapProblem(tapWith('facts[4].attributeKey', ' '), 'facts[4].attributeKey', /unit_attribute/)
    expectTapProblem(tapWith('facts[0].source', 'unit_attribute'), 'facts[0].attributeKey', /unit_attribute/)
  })

  it('does not ask facts from other sources for an attributeKey', () => {
    const raw = tapPlaybook()
    for (const index of [0, 2, 5, 6]) expect(valueAt(raw, `facts[${index}].attributeKey`)).toBeUndefined()
    expect(parse([raw]).all).toHaveLength(1)
  })

  it('rejects a work rule that names evidence the playbook does not list', () => {
    expectTapProblem(tapWith('work[0].evidence[1]', 'type_plate'), 'work[0].evidence[1]', /unknown evidence id "type_plate"/)
    expectTapProblem(tapWith('work[1].evidence', ['tap_closeup', 'drip_clip', 'Tap_Closeup']), 'work[1].evidence[2]', /Tap_Closeup/)
    expectTapProblem(tapWith('evidence', []), 'work[0].evidence[0]', /tap_closeup/)
  })

  it('rejects a self-help step that resolves an undeclared fact', () => {
    expectTapProblem(tapWith('selfHelp[0].resolves.fact', 'tap.dripz'), 'selfHelp[0].resolves.fact', /unknown fact "tap.dripz"/)
  })

  it('rejects a compensation rule whose nightsFact is undeclared', () => {
    expectTapProblem(tapWith('compensation[0].basis.nightsFact', 'nights'), 'compensation[0].basis.nightsFact', /unknown fact "nights"/)
  })

  const factPlaces = [
    'selfHelp[0].when.fact',
    'selfHelp[1].when.all[0].fact',
    'selfHelp[1].when.all[1].not.fact',
    'work[0].when.fact',
    'work[1].when.fact',
    'compensation[0].when.all[0].fact',
    'compensation[0].when.all[1].fact',
    'compensation[1].when.fact',
    'systemActions[0].when.fact',
    'handoverWhen[0].fact',
    'handoverWhen[1].any[0].fact',
  ]

  it.each(factPlaces)('rejects an undeclared fact at %s', path => {
    expectTapProblem(tapWith(path, 'tap.unheard_of'), path, /unknown fact "tap.unheard_of": .*declared.*reserved/)
  })

  it('finds an undeclared fact deep inside a condition', () => {
    const condition = { all: [{ fact: 'tap.location', op: 'known' }, { any: [{ always: true }, { not: { fact: 'TAP.LOCATION', op: 'eq', value: 'kitchen' } }] }] }
    expectTapProblem(tapWith('handoverWhen[1]', condition), 'handoverWhen[1].all[1].any[1].not.fact', /TAP\.LOCATION/)
  })

  it('does not accept a fact because another playbook declares it', () => {
    const wifi = wifiPlaybook()
    wifi.handoverWhen = [{ fact: 'tap.location', op: 'known' }]
    const error = errorOf([tapPlaybook(), wifi])
    expect({ playbookId: error.playbookId, index: error.index, path: error.path }).toEqual({ playbookId: 'wifi_down', index: 1, path: 'handoverWhen[0].fact' })
  })

  it('does not take members of Object.prototype for declared facts or evidence', () => {
    expectTapProblem(tapWith('handoverWhen[0].fact', 'constructor'), 'handoverWhen[0].fact')
    expectTapProblem(tapWith('work[0].evidence[0]', 'toString'), 'work[0].evidence[0]')
  })
})

describe('parse: the set as a whole', () => {
  it('rejects two playbooks with the same id', () => {
    const error = errorOf([tapPlaybook(), wifiPlaybook(), { ...wifiPlaybook(), id: 'tap_drip', category: 'other' }])
    expect({ playbookId: error.playbookId, index: error.index, path: error.path }).toEqual({ playbookId: 'tap_drip', index: 2, path: 'id' })
    expect(error.problem).toMatch(/duplicate playbook id, already used by the playbook at index 0/)
  })

  it('rejects two playbooks with the same category', () => {
    const error = errorOf([wifiPlaybook(), tapPlaybook(), { ...wifiPlaybook(), id: 'tap_leak', category: 'tap' }])
    expect({ playbookId: error.playbookId, index: error.index, path: error.path }).toEqual({ playbookId: 'tap_leak', index: 2, path: 'category' })
    expect(error.problem).toMatch(/duplicate category "tap", already used by playbook "tap_drip"/)
  })

  it('rejects the same playbook given twice', () => {
    expect(errorOf([tapPlaybook(), tapPlaybook()]).path).toBe('id')
  })

  it('treats ids as case-sensitive', () => {
    expect(parse([tapPlaybook(), { ...wifiPlaybook(), id: 'TAP_DRIP' }]).all).toHaveLength(2)
  })
})

describe('parse: which problem is reported', () => {
  it('throws an Error that names the playbook, its position and the path', () => {
    const error = errorOf([wifiPlaybook(), tapWith('work[0].evidence[1]', 'type_plate')])
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('PlaybookParseError')
    expect(error.message).toBe('Invalid playbook "tap_drip" (index 1) at work[0].evidence[1]: unknown evidence id "type_plate": it is not listed under evidence')
    expect(() => parse([tapWith('work[0].evidence[1]', 'type_plate')])).toThrow(/"tap_drip".*work\[0\]\.evidence\[1\]/)
  })

  it('reports the first problem of a playbook in document order', () => {
    const raw = tapPlaybook()
    change(raw, 'handoverWhen[0].fact', 'nope')
    change(raw, 'work[0].evidence[0]', 'nope')
    change(raw, 'selfHelp[0].resolves.fact', 'nope')
    change(raw, 'facts[4].attributeKey', REMOVE)
    expectTapProblem(raw, 'facts[4].attributeKey')
    change(raw, 'facts[4].attributeKey', 'bathroom.tap.model')
    expectTapProblem(raw, 'selfHelp[0].resolves.fact')
    change(raw, 'selfHelp[0].resolves.fact', 'tap.drips_after_closing')
    expectTapProblem(raw, 'work[0].evidence[0]')
    change(raw, 'work[0].evidence[0]', 'tap_closeup')
    expectTapProblem(raw, 'handoverWhen[0].fact')
    change(raw, 'handoverWhen[0].fact', 'tap.drops_per_minute')
    expect(parse([raw]).all).toHaveLength(1)
  })

  it('reports a duplicate id or category before problems further down the same playbook', () => {
    const second = tapWith('work[0].evidence[0]', 'nope')
    expect(errorOf([tapPlaybook(), second]).path).toBe('id')
    change(second, 'id', 'tap_leak')
    expect(errorOf([tapPlaybook(), second]).path).toBe('category')
    change(second, 'category', 'water_leak')
    expect(errorOf([tapPlaybook(), second]).path).toBe('work[0].evidence[0]')
  })

  it('checks the shape of a playbook before its references', () => {
    const raw = tapPlaybook()
    change(raw, 'facts[1].key', 'tap.location')
    change(raw, 'incident.mergeScope', 'city')
    expectTapProblem(raw, 'incident.mergeScope')
  })

  it('reports the first broken playbook of the list', () => {
    const error = errorOf([tapWith('handoverWhen[0].fact', 'nope'), { ...wifiPlaybook(), version: 'one' }, 'not a playbook'])
    expect({ playbookId: error.playbookId, index: error.index, path: error.path }).toEqual({ playbookId: 'tap_drip', index: 0, path: 'handoverWhen[0].fact' })
  })

  it('returns nothing when one playbook of the list is broken', () => {
    expect(() => parse([tapPlaybook(), { ...wifiPlaybook(), examples: null }])).toThrow(PlaybookParseError)
  })
})
