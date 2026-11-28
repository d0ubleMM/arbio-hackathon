import { describe, expect, it } from 'vitest'
import { pick } from '@shared/i18n'
import type { Playbook } from '@core/contracts'
import { playbookApi, PlaybookParseError } from './index'
import { tapPlaybook } from './test-fixtures'

/**
 * Defects found in the second review of this module. Each test failed before its fix.
 */

const { parse, renderInstruction } = playbookApi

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

describe('review: a blank translation would replace the English text', () => {
  it('is what a guest would see: pick prefers the blank German text', () => {
    expect(pick({ en: 'A plumber repairs the tap', de: ' ' }, 'de')).toBe(' ')
  })

  it.each([
    ['title.de', (p: Playbook) => { p.title = { en: 'Dripping tap', de: '' } }],
    ['work[0].guestLabel.de', (p: Playbook) => { if (p.work[0]) p.work[0].guestLabel = { en: 'A plumber comes', de: '  ' } }],
    ['facts[0].optionLabels.kitchen.fr', (p: Playbook) => { if (p.facts[0]) p.facts[0].optionLabels = { kitchen: { en: 'kitchen', fr: '' } } }],
  ] as const)('rejects a blank translation at %s', (path, edit) => {
    expectProblem(tap(edit), path, /blank/)
  })
})

describe('review: placeholders nothing fills', () => {
  it('rejects a unit placeholder in another spelling outside self-help texts', () => {
    expectProblem(
      tap(p => { if (p.work[0]) p.work[0].guestLabel = { en: 'A plumber for the {{ Unit.tap.model }}' } }),
      'work[0].guestLabel.en',
      /only filled in selfHelp instruction and successCheck/,
    )
  })

  it('rejects a summary placeholder other than {{value}}', () => {
    expectProblem(
      tap(p => { if (p.facts[0]) p.facts[0].summary = { en: 'The tap in the {{value}} drips {{count}} times.' } }),
      'facts[0].summary.en',
      /\{\{count\}\} is not filled in a summary: only \{\{value\}\} is/,
    )
  })

  it('still accepts {{value}} with spaces in a summary', () => {
    const raw = tap(p => { if (p.facts[0]) p.facts[0].summary = { en: 'The tap in the {{ value }} drips.' } })
    expect(parse([raw]).all).toHaveLength(1)
  })
})

describe('review: secrets are never looked up as unit attributes', () => {
  it('rejects equipment that looks like a secret: it would be printed on the ticket', () => {
    expectProblem(
      tap(p => { if (p.work[0]) p.work[0].equipment = ['bathroom.tap.model', 'access.door_code'] }),
      'work[0].equipment[1]',
      /looks like a secret/,
    )
  })

  it('rejects a unit_attribute fact whose attribute looks like a secret: facts reach models', () => {
    expectProblem(
      tap(p => { if (p.facts[4]) p.facts[4].attributeKey = 'router.wifi_password' }),
      'facts[4].attributeKey',
      /looks like a secret/,
    )
  })

  it('renderInstruction does not fill a secret-looking attribute, whatever template it is given', () => {
    expect(renderInstruction('Code: {{unit.access.door_code}}, wifi: {{unit.wifi_password}}', {
      'access.door_code': '4711',
      wifi_password: 'hunter2',
    })).toEqual({ text: 'Code: {{unit.access.door_code}}, wifi: {{unit.wifi_password}}', missing: ['access.door_code', 'wifi_password'] })
  })
})

describe('review: a media fact needs a way to get media', () => {
  it('rejects a media fact required for a stage when the playbook never asks for media', () => {
    expectProblem(tap(p => { delete p.media }), 'facts[2].requiredFor', /no media is ever requested/)
    expectProblem(
      tap(p => { p.media = { purpose: 'damage', request: 'never', offerLiveSessionWhenUnclear: false } }),
      'facts[2].requiredFor',
      /no media is ever requested/,
    )
  })

  it('accepts a media fact that no stage requires when the playbook has no media', () => {
    const raw = tap(p => {
      delete p.media
      if (p.facts[2]) p.facts[2].requiredFor = []
    })
    expect(parse([raw]).all).toHaveLength(1)
  })
})
