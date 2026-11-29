import { describe, expect, it, vi } from 'vitest'
import { asId } from '@core/contracts'
import type { CaseId, PerceptionModel, QuestionAsked, QuestionId, RedactedText } from '@core/contracts'
import { createEngineIoWith } from './index'
import { createHarness, Log, opened, S01 } from './test-support'

const CASE = asId<CaseId>('case_staff')
const QUESTION = asId<QuestionId>('question_1')

function setup(question: Partial<QuestionAsked> = {}) {
  const harness = createHarness()
  const log = new Log(harness)
  log.add(opened(CASE, S01.reservationId, S01.unitId, S01.buildingId))
  log.add({
    type: 'question.asked',
    questionId: QUESTION,
    caseIds: [CASE],
    kind: 'knowledge',
    subject: { kind: 'unit_attribute', attributeKey: 'water.main_valve_location', unitId: S01.unitId },
    team: 'guest_comms',
    urgency: 'now',
    text: 'Where is the main water valve in Loft 31?',
    why: 'The guest has water on the floor.',
    bundleKey: 'knowledge|water.main_valve_location',
    knowledgeKey: 'water.main_valve_location',
    scopeHint: { level: 'unit', unitId: S01.unitId, buildingId: S01.buildingId },
    ...question,
  })
  const seen: { question?: RedactedText; answer?: RedactedText } = {}
  const base = harness.deps.models.perception
  const perception: PerceptionModel = {
    ...base,
    ref: base.ref,
    restateStaffAnswer: async input => {
      seen.question = input.question
      seen.answer = input.answer
      return base.restateStaffAnswer(input)
    },
  }
  harness.deps.models.perception = perception
  return { harness, log, seen, io: createEngineIoWith(harness.deps, { mediaTools: harness.tools }) }
}

describe('interpretStaffAnswer', () => {
  it('restates a typed answer from redacted text and keeps what the staff member said', async () => {
    const { log, seen, io } = setup()
    const text = 'Under the kitchen sink, behind the bin. Anna Zielińska can be called on +480009877347.'
    const draft = await io.interpretStaffAnswer({ questionId: QUESTION, text }, log.world)
    expect(draft.answerText).toBe(text)
    expect(draft.understoodAs.length).toBeGreaterThan(0)
    expect(draft.suggestedStore.as).toBe('fact')
    expect(seen.answer).not.toContain('Zielińska')
    expect(seen.answer).not.toContain('9877347')
  })

  it('restores a uniquely selected redacted option without guessing between duplicate aliases', async () => {
    const selected = 'Ask Anna Zielińska'
    for (const alternatives of [['Ask the team'], ['Ask Anna']]) {
      const { harness, log, io } = setup({ options: [selected, ...alternatives] })
      const perception = harness.deps.models.perception
      harness.deps.models.perception = {
        ...perception,
        ref: perception.ref,
        restateStaffAnswer: async (input) => {
          expect(input.options?.[0]).toBe('Ask [GUEST_NAME]')
          return { answerText: '', understoodAs: 'Follow up', value: input.options?.[0],
            suggestedStore: { as: 'none', scopeLevel: 'case' } }
        },
      }
      const draft = await io.interpretStaffAnswer({ questionId: QUESTION, text: 'Choose the first option.' }, log.world)
      expect(draft.value).toBe(alternatives[0] === 'Ask Anna' ? undefined : selected)
    }
  })

  it('transcribes a spoken answer', async () => {
    const { log, io } = setup()
    const wav = new Uint8Array([...new TextEncoder().encode('RIFF'), 0, 0, 0, 0, ...new TextEncoder().encode('WAVE'), ...new Array(40).fill(0)])
    const draft = await io.interpretStaffAnswer({ questionId: QUESTION, audio: { bytes: wav, mime: 'audio/wav' } }, log.world)
    expect(draft.answerText.length).toBeGreaterThan(0)
  })

  it('fails closed when the local transcriber is unavailable', async () => {
    const { harness, log, io } = setup()
    const remote = vi.fn(async () => { throw Error('Unexpected remote voice input') })
    harness.deps.models = { ...harness.deps.models, localSpeechToText: undefined,
      speechToText: { ...harness.deps.models.speechToText, transcribe: remote } }
    const wav = new Uint8Array([...new TextEncoder().encode('RIFF'), 0, 0, 0, 0, ...new TextEncoder().encode('WAVE'), ...new Array(40).fill(0)])
    const draft = await io.interpretStaffAnswer({ questionId: QUESTION, audio: { bytes: wav, mime: 'audio/wav' } }, log.world)
    expect(draft.answerText).toBe('')
    expect(remote).not.toHaveBeenCalled()
  })

  it('keeps money only on approval questions and falls back when the model fails', async () => {
    const { harness, log, io } = setup()
    harness.deps.models.perception = {
      ...harness.deps.models.perception,
      ref: harness.deps.models.perception.ref,
      restateStaffAnswer: async () => ({ answerText: 'x', understoodAs: 'Approve 900 EUR', decision: 'approve', amount: { amountMinor: 90000, currency: 'EUR' }, suggestedStore: { as: 'precedent', scopeLevel: 'global' } }),
    }
    const draft = await io.interpretStaffAnswer({ questionId: QUESTION, text: 'Ja, passt.' }, log.world)
    expect(draft.decision).toBeUndefined()
    expect(draft.amount).toBeUndefined()
    expect(draft.answerText).toBe('Ja, passt.')
    harness.deps.models.perception = { ...harness.deps.models.perception, restateStaffAnswer: async () => Promise.reject(new Error('down')) }
    expect(await io.interpretStaffAnswer({ questionId: QUESTION, text: 'Unter der Spüle.' }, log.world)).toEqual({
      answerText: 'Unter der Spüle.',
      understoodAs: 'Unter der Spüle.',
      suggestedStore: { as: 'fact', scopeLevel: 'unit' },
    })
  })

  it('returns an empty draft for an unknown question', async () => {
    const { log, io } = setup()
    expect(await io.interpretStaffAnswer({ questionId: asId('nope'), text: 'yes' }, log.world)).toEqual({ answerText: 'yes', understoodAs: 'yes', suggestedStore: { as: 'none', scopeLevel: 'case' } })
  })
})
