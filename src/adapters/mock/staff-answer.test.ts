import { describe, expect, it } from 'vitest'
import type { QuestionKind, RedactedText } from '@core/contracts'
import { createMockPerception } from './index'

const perception = createMockPerception()

async function restate(answer: string, kind: QuestionKind, language = 'de', options?: string[]) {
  return perception.restateStaffAnswer({
    question: 'Darf der Techniker heute mit Wochenendzuschlag kommen?' as RedactedText,
    answer: answer as RedactedText,
    kind,
    language,
    ...(options === undefined ? {} : { options }),
  })
}

describe('restateStaffAnswer', () => {
  it('reads yes and no as approve and reject', async () => {
    const yes = await restate('Ja, passt.', 'approval')
    expect(yes.decision).toBe('approve')
    expect(yes.value).toBe(true)
    expect(yes.understoodAs.startsWith('Verstanden:')).toBe(true)
    const no = await restate('Nein, Montag reicht.', 'approval')
    expect(no.decision).toBe('reject')
    expect(no.value).toBe(false)
    const english = await restate('Approved.', 'exception', 'en')
    expect(english.decision).toBe('approve')
    expect(english.understoodAs.startsWith('Understood:')).toBe(true)
  })

  it('reads amounts', async () => {
    const result = await restate('Ja, bis 180 Euro.', 'approval')
    expect(result.amount).toEqual({ amountMinor: 18_000, currency: 'EUR' })
    expect(result.understoodAs).toContain('180,00 €')
    expect((await restate('maximal 50', 'approval')).amount).toEqual({ amountMinor: 5_000, currency: 'EUR' })
  })

  it('suggests the scope from the words of the answer', async () => {
    expect((await restate('Der Schlüssel liegt immer im Fahrradkeller.', 'knowledge')).suggestedStore).toEqual({ as: 'fact', scopeLevel: 'global' })
    expect((await restate('In allen Wohnungen hinter der Spüle.', 'knowledge')).suggestedStore.scopeLevel).toBe('global')
    expect((await restate('Nur hier: der Haupthahn ist im Bad hinter der Klappe.', 'knowledge')).suggestedStore.scopeLevel).toBe('unit')
    expect((await restate('Im ganzen Haus gibt es keinen Aufzug.', 'knowledge')).suggestedStore.scopeLevel).toBe('building')
    expect((await restate('Ja, ausnahmsweise.', 'exception')).suggestedStore).toEqual({ as: 'precedent', scopeLevel: 'case' })
    expect((await restate('In the bike room.', 'knowledge', 'en')).suggestedStore).toEqual({ as: 'fact', scopeLevel: 'unit' })
  })

  it('picks one of the given options and never another', async () => {
    const options = ['guest_experience', 'local_ops']
    expect((await restate('Das macht local ops.', 'ownership', 'de', options)).value).toBe('local_ops')
    const none = await restate('Weiß ich nicht.', 'ownership', 'de', options)
    expect(none.value === undefined || typeof none.value === 'boolean').toBe(true)
  })
})
