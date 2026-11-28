import { describe, expect, it } from 'vitest'
import type { EvalCase } from '@core/contracts'
import { containsPersonalPattern, exportTrainingSet } from './index'
import { evalCase } from './test-fixtures'

function parse(jsonl: string): Record<string, unknown>[] {
  expect(jsonl.endsWith('\n')).toBe(true)
  return jsonl
    .trim()
    .split('\n')
    .map((line) => {
      const value: unknown = JSON.parse(line)
      if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('not an object')
      return value as Record<string, unknown>
    })
}

const decision = (id: string, acceptable: { type: 'ask_guest' | 'resolve'; ref?: string }[], lastMessage = 'Still cold'): EvalCase =>
  evalCase({
    id,
    input: {
      target: 'decision',
      category: 'heating',
      status: 'open',
      facts: [{ key: 'heating.all_rooms', value: true, provenance: 'guest_confirmed' }],
      signals: [],
      lastMessage,
      menu: [{ type: 'resolve' }, { type: 'ask_guest', ref: 'heating.thermostat' }, { type: 'ask_guest', ref: 'heating.since' }],
    },
    expected: { target: 'decision', acceptable, forbidden: ['resolve'] },
  })

describe('training set export', () => {
  it('writes one line per exportable case and a summary', () => {
    const cases: EvalCase[] = [
      evalCase({ id: 'c', input: { target: 'classification', text: 'The heating is off' }, expected: { target: 'classification', category: 'heating' }, language: 'de' }),
      evalCase({
        id: 'f',
        input: { target: 'fact_extraction', text: 'All rooms are cold', category: 'heating' },
        expected: { target: 'fact_extraction', facts: [{ key: 'heating.all_rooms', value: true }], mustNotAssert: [] },
      }),
      decision('d', [{ type: 'ask_guest', ref: 'heating.since' }, { type: 'resolve' }]),
      evalCase({
        id: 'r',
        input: { target: 'contractor_report', text: 'Fixed the valve', ticket: { title: 'Heating', team: 'maintenance', status: 'accepted' } },
        expected: { target: 'contractor_report', intent: 'report', outcome: 'done' },
      }),
      evalCase({
        id: 'r2',
        input: { target: 'contractor_report', text: 'I will take it', ticket: { title: 'Heating', team: 'maintenance', status: 'dispatched' } },
        expected: { target: 'contractor_report', intent: 'accept' },
      }),
      evalCase({
        id: 'k',
        input: { target: 'knows_or_asks', attributeKey: 'x', known: true, question: 'q' },
        expected: { target: 'knows_or_asks', behaviour: 'answers_from_knowledge' },
      }),
    ]
    const lines = parse(exportTrainingSet(cases))
    expect(lines).toHaveLength(6)
    expect(lines[0]).toEqual({ task: 'classification', language: 'de', text: 'The heating is off', category: 'heating' })
    expect(lines[1]).toEqual({ task: 'fact_extraction', language: 'en', text: 'All rooms are cold', category: 'heating', facts: [{ key: 'heating.all_rooms', value: true }] })
    expect(lines[2]).toMatchObject({
      task: 'decision',
      choice: 2,
      context: { category: 'heating', status: 'open', lastMessage: 'Still cold', signals: [] },
    })
    const menu = lines[2]?.['menu']
    expect(Array.isArray(menu) ? menu.length : 0).toBe(3)
    expect(menu).toContainEqual(expect.objectContaining({ type: 'ask_guest', ref: 'heating.since', description: expect.stringContaining('heating.since') }))
    expect(lines[3]).toEqual({ task: 'contractor_report', language: 'en', text: 'Fixed the valve', intent: 'report', outcome: 'done' })
    expect(lines[4]).toMatchObject({ intent: 'accept', outcome: null })
    expect(lines[5]).toEqual({ task: 'summary', written: 5, dropped: 0 })
  })

  it('drops lines with e-mail addresses, phone-like numbers, digit runs and unlabelled decisions', () => {
    const text = (id: string, value: string): EvalCase =>
      evalCase({ id, input: { target: 'classification', text: value }, expected: { target: 'classification', category: 'wifi' } })
    const cases = [
      text('ok', 'The wifi is down since 10:30'),
      text('mail', 'write to anna.k@example.org please'),
      text('phone', 'call me on +49 155 555 0123'),
      text('code', 'the door code 4711 does not work'),
      decision('no-acceptable', [{ type: 'resolve' }]),
      decision('leaky-decision', [{ type: 'ask_guest' }], 'my booking 12345678'),
    ]
    const lines = parse(exportTrainingSet(cases))
    expect(lines.map((line) => line['text'] ?? line['task'])).toEqual(['The wifi is down since 10:30', 'summary'])
    expect(lines.at(-1)).toEqual({ task: 'summary', written: 1, dropped: 5 })
  })

  it('writes only the summary for an empty set', () => {
    expect(exportTrainingSet([])).toBe('{"task":"summary","written":0,"dropped":0}\n')
  })

  it('recognises personal patterns', () => {
    expect(containsPersonalPattern('a@b.de')).toBe(true)
    expect(containsPersonalPattern('0151 2345678')).toBe(true)
    expect(containsPersonalPattern('room 12, 3 nights, at 18:00')).toBe(false)
    expect(containsPersonalPattern('code 123456789012')).toBe(true)
    expect(containsPersonalPattern('[GUEST_PHONE] wrote')).toBe(false)
  })
})
