import { describe, expect, it } from 'vitest'
import type { CaseId, QuestionAsked, QuestionCard, QuestionKind } from '@core/contracts'
import { visibilityApi } from './index'
import { defaultOptions, questionParts } from './question-card'
import { AGENT, S01, Story, viewDeps } from './test-support'

/**
 * Audit item G for the cards of the back office: one question per card, and every exception question can be
 * answered by a tap, whoever asked it.
 */

const THREE_IN_ONE = 'Fall in Lindenhof Loft 31: Wer übernimmt den Fall, was können wir dem Gast jetzt bestätigen und wann erhält er das nächste Update?'
const TWO_IN_ONE = 'Welche Überbrückung genehmigt die diensthabende Leitung für heute Abend und soll sie die Heizungsfirma aus der Ansage hinzuziehen?'

function cardFor(input: { text: string; kind: QuestionKind; subject?: QuestionAsked['subject']; options?: string[]; proposal?: QuestionAsked['proposal'] }): QuestionCard {
  const story = new Story()
  const caseId: CaseId = story.openCase(S01, '2026-11-28T09:00:00.000Z')
  const questionId = story.ids.next('question')
  story.add(
    '2026-11-28T09:10:00.000Z',
    {
      type: 'question.asked',
      questionId,
      caseIds: [caseId],
      kind: input.kind,
      subject: input.subject ?? { kind: 'free' },
      team: 'local_ops',
      urgency: 'now',
      text: input.text,
      why: 'Das Playbook deckt diese Lage nicht ab; ich frage nach, statt zu raten.',
      ...(input.options === undefined ? {} : { options: input.options }),
      ...(input.proposal === undefined ? {} : { proposal: input.proposal }),
      bundleKey: `${questionId}`,
      scopeHint: { level: 'global' },
    },
    AGENT,
  )
  const card = visibilityApi.staffInbox(story.world(), viewDeps()).questions.find((q) => q.questionId === questionId)
  if (card === undefined) throw new Error('no card')
  return card
}

it('shows earlier generated parking and laundry questions in office language and preserves a specific request', () => {
  const unit = viewDeps().directory.getUnit(S01.unitId)!.label
  const card = (attributeKey: string, text: string) => cardFor({
    kind: 'knowledge', subject: { kind: 'unit_attribute', unitId: S01.unitId, attributeKey }, text,
  }).text
  expect(card('parking.nearby', unit + ': Was ist für „parking.nearby“ hinterlegt?')).toContain('Wo können Gäste in der Nähe parken?')
  expect(card('laundry.nearby_laundromat', 'Für ' + unit + ' fehlt eine Angabe, die der Handwerker braucht: Wäsche nächster Waschsalon (laundry.nearby_laundromat). Was sollen wir eintragen?')).toContain('Welcher Waschsalon ist in der Nähe?')
  const specific = 'Ist der Parkplatz am Sonntag ab 18 Uhr für 20 Euro verfügbar?'
  expect(card('parking.nearby', specific)).toBe(specific)
})

describe('question cards: one question per card', () => {
  it('splits a text that asks three things: the card asks the first, the others follow as context', () => {
    expect(questionParts(THREE_IN_ONE)).toEqual([
      'Fall in Lindenhof Loft 31: Wer übernimmt den Fall?',
      'Was können wir dem Gast jetzt bestätigen?',
      'Wann erhält er das nächste Update?',
    ])
    const card = cardFor({ text: THREE_IN_ONE, kind: 'exception' })
    expect(card.text).toBe('Fall in Lindenhof Loft 31: Wer übernimmt den Fall?')
    expect(card.context.slice(0, 2)).toEqual(['Danach klären: Was können wir dem Gast jetzt bestätigen?', 'Danach klären: Wann erhält er das nächste Update?'])
  })

  it('splits two questions joined by "und", in German and English', () => {
    expect(questionParts(TWO_IN_ONE)).toEqual(['Welche Überbrückung genehmigt die diensthabende Leitung für heute Abend?', 'Soll sie die Heizungsfirma aus der Ansage hinzuziehen?'])
    expect(questionParts('Who can take responsibility for this case, what can we confirm to the guest now, and when is the next update due?')).toEqual([
      'Who can take responsibility for this case?',
      'What can we confirm to the guest now?',
      'When is the next update due?',
    ])
  })

  it('leaves a single question as it is, also with a relative clause, a list of things or a sentence before it', () => {
    for (const text of [
      'Dürfen wir Haustechnik Kowalczyk (externe Firma) nach Lindenhof Loft 31 schicken für: DRINGEND: keine Heizung mit kleinem Kind?',
      'CleanCrew Berlin hat den Auftrag in Kanalblick Loft nicht angenommen. Wer soll ihn übernehmen?',
      'Dürfen wir den Betrieb schicken, wie er es angeboten hat?',
      'Bitte sag uns, wann und wie der Gast hineinkommt?',
      'Für Loft 31 fehlt eine Angabe, die der Handwerker braucht: Therme und Baujahr (boiler_model). Was sollen wir eintragen?',
      'Bitte ruf den Notdienst der Hausverwaltung an und notiere die Antwort hier.',
    ]) {
      expect(questionParts(text)).toEqual([text])
    }
  })
})

describe('question cards: every exception question can be answered by a tap', () => {
  it('an exception without options or a proposal gets a fixed option that fits what is asked', () => {
    expect(cardFor({ text: THREE_IN_ONE, kind: 'exception' }).options).toEqual(['Ich übernehme den Fall'])
    expect(cardFor({ text: TWO_IN_ONE, kind: 'exception' }).options).toEqual(['Ich übernehme das'])
    expect(cardFor({ text: 'Bitte ruf die Schlüsselbox-Hotline an und notiere die Antwort hier.', kind: 'exception' }).options).toEqual(['Erreicht', 'Niemand erreicht'])
    // The fee for a call-out is not a request to phone someone.
    expect(defaultOptions({ kind: 'exception' }, 'Welche call-out fee gilt am Wochenende?')).toEqual(['Ich übernehme das'])
  })

  it('a question that brings its own options or proposal keeps exactly those, and approvals and knowledge questions get none', () => {
    expect(cardFor({ text: 'Wer soll ihn übernehmen?', kind: 'exception', options: ['An Ana Popescu geben'] }).options).toEqual(['An Ana Popescu geben'])
    const proposed = cardFor({ text: 'Wer soll es machen?', kind: 'exception', proposal: { answer: 'ElektroBlitz für Mo., 08:00 buchen.', basis: 'Früheste Arbeitszeit.' } })
    expect(proposed.options).toBeUndefined()
    expect(proposed.proposal?.answer).toBe('ElektroBlitz für Mo., 08:00 buchen.')
    expect(cardFor({ text: 'Darf ich dem Gast 40,00 EUR anbieten?', kind: 'approval' }).options).toBeUndefined()
    expect(cardFor({ text: 'Wo ist der Sicherungskasten?', kind: 'knowledge' }).options).toBeUndefined()
  })
})
