import { describe, expect, it } from 'vitest'
import { RESERVED_FACTS } from '@core/contracts'
import type { FactSet, IsoTime, PlaybookApi, SelfHelpAttemptState } from '@core/contracts'
import { playbookApi, PlaybookParseError } from './index'
import { fact, tapPlaybook, wifiPlaybook } from './test-fixtures'

describe('playbookApi', () => {
  it('offers every function of the contract and nothing that needs "this"', () => {
    const names: (keyof PlaybookApi)[] = [
      'parse',
      'evaluate',
      'missingFacts',
      'applicableSelfHelp',
      'applicableWork',
      'applicableCompensation',
      'applicableSystemActions',
      'shouldHandOver',
      'classifierCandidates',
      'renderInstruction',
    ]
    expect(Object.keys(playbookApi).sort()).toEqual([...names].sort())
    for (const name of names) expect(typeof playbookApi[name], name).toBe('function')
    const { parse, classifierCandidates } = playbookApi
    expect(classifierCandidates(parse([wifiPlaybook()]))).toHaveLength(1)
  })

  it('exports the error that parse throws', () => {
    expect(() => playbookApi.parse([{}])).toThrow(PlaybookParseError)
    expect(new PlaybookParseError({ playbookId: 'x', index: 0, path: '', problem: 'broken' })).toBeInstanceOf(Error)
  })
})

/**
 * The example of the project brief, played through the engine's eyes: a tap drips, the guest closes it
 * fully, it still drips, a plumber is needed.
 */
describe('a dripping tap from report to ticket', () => {
  const set = playbookApi.parse([tapPlaybook(), wifiPlaybook()])
  const tap = set.all[0]
  if (tap === undefined) throw new Error('tap playbook missing')
  const at = '2026-11-28T12:10:00.000Z' as IsoTime
  const ids = (rules: { id: string }[]) => rules.map(rule => rule.id)

  it('is one of the candidates the classifier chooses from', () => {
    expect(playbookApi.classifierCandidates(set).map(candidate => candidate.id)).toContain('tap_drip')
  })

  it('first asks where the tap is', () => {
    expect(playbookApi.missingFacts(tap, {}, 'self_help').map(spec => spec.askGuest?.de)).toEqual(['Welcher Wasserhahn tropft?'])
    expect(playbookApi.applicableSelfHelp(tap, {}, [])).toEqual([])
  })

  const located: FactSet = { 'tap.location': fact('tap.location', 'bathroom', 'guest_confirmed') }

  it('then coaches the guest to close it fully', () => {
    expect(playbookApi.missingFacts(tap, located, 'self_help')).toEqual([])
    const [step] = playbookApi.applicableSelfHelp(tap, located, [])
    expect(step?.id).toBe('close_fully')
    expect(playbookApi.renderInstruction(step?.instruction.en ?? '', {})).toEqual({ text: 'Please turn the tap fully to the right.', missing: [] })
    expect(playbookApi.applicableWork(tap, located, { confirmedOnly: false })).toEqual([])
  })

  // The live session watched: it still drips. Nobody has confirmed that yet.
  const stillDrips: FactSet = { ...located, 'tap.drips_after_closing': fact('tap.drips_after_closing', true, 'inferred') }
  const attempts: SelfHelpAttemptState[] = [
    { stepId: 'close_fully', attempt: 1, at, via: 'live_session', worked: false, observation: 'still dripping' },
    { stepId: 'close_fully', attempt: 2, at, via: 'live_session', worked: false, observation: 'still dripping' },
  ]

  it('moves on when closing did not help and needs the valve location for the next step', () => {
    const steps = playbookApi.applicableSelfHelp(tap, stillDrips, attempts)
    expect(ids(steps)).toEqual(['close_valve'])
    const template = steps[0]?.instruction.de ?? ''
    expect(playbookApi.renderInstruction(template, {})).toEqual({ text: template, missing: ['water.main_valve_location'] })
    expect(playbookApi.renderInstruction(template, { 'water.main_valve_location': 'unter der Spüle' }).text).toBe('Schließen Sie das Ventil: unter der Spüle.')
  })

  it('can put the repair on the plan but derives no ticket from an unconfirmed observation', () => {
    expect(ids(playbookApi.applicableWork(tap, stillDrips, { confirmedOnly: false }))).toEqual(['repair_tap'])
    expect(playbookApi.applicableWork(tap, stillDrips, { confirmedOnly: true })).toEqual([])
    expect(playbookApi.missingFacts(tap, stillDrips, 'plan').map(spec => spec.key)).toEqual(['tap.visible_damage'])
  })

  const confirmed: FactSet = {
    ...located,
    'tap.drips_after_closing': fact('tap.drips_after_closing', true, 'guest_confirmed'),
    'tap.visible_damage': fact('tap.visible_damage', false, 'inferred'),
  }

  it('derives the plumber ticket once the guest has confirmed the plan', () => {
    const work = playbookApi.applicableWork(tap, confirmed, { confirmedOnly: true })
    expect(ids(work)).toEqual(['repair_tap'])
    expect(work[0]).toMatchObject({ team: 'maintenance', scopeLevel: 'unit', equipment: ['bathroom.tap.model'], evidence: ['tap_closeup', 'drip_clip'] })
    expect(playbookApi.missingFacts(tap, confirmed, 'plan')).toEqual([])
    expect(playbookApi.shouldHandOver(tap, confirmed)).toBe(false)
  })

  it('offers money only when the guest asks and enough nights are affected', () => {
    expect(playbookApi.applicableCompensation(tap, confirmed)).toEqual([])
    const asked: FactSet = {
      ...confirmed,
      [RESERVED_FACTS.requestsCompensation]: fact(RESERVED_FACTS.requestsCompensation, true, 'inferred'),
      [RESERVED_FACTS.nightsAffected]: fact(RESERVED_FACTS.nightsAffected, 2, 'system'),
    }
    expect(ids(playbookApi.applicableCompensation(tap, asked))).toEqual(['drip_discount'])
  })

  it('hands over when the playbook says so', () => {
    const flooding: FactSet = { ...confirmed, 'tap.drops_per_minute': fact('tap.drops_per_minute', 300, 'inferred') }
    expect(playbookApi.shouldHandOver(tap, flooding)).toBe(true)
  })
})
