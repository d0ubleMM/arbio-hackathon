import type { FactValue, LanguageTag, QuestionId, QuestionState, StaffAnswerDraft, WorldState } from '@core/contracts'
import { attempt, type IoContext } from './context'
import { operatingLanguageOf } from './lookup'
import { redactOutside, replacePeople, staysOfCases } from './redact'
import { checkMoney, cleanText, oneOf } from './validate'

/**
 * Turns a short spoken or typed back-office answer into a draft the staff member confirms ("Understood: ...").
 * Nothing is stored here: the confirmed draft becomes question.answered through the HTTP layer.
 */

const STORE_AS = ['fact', 'precedent', 'none'] as const
const SCOPE_LEVELS = ['case', 'unit', 'building', 'global'] as const
const MAX_ANSWER = 2_000

function defaultStore(question: QuestionState | undefined): StaffAnswerDraft['suggestedStore'] {
  if (question?.kind !== 'knowledge') return { as: 'none', scopeLevel: 'case' }
  return { as: 'fact', scopeLevel: question.scopeHint.level }
}

function fallbackDraft(answerText: string, question: QuestionState | undefined): StaffAnswerDraft {
  return { answerText, understoodAs: cleanText(answerText, 300) ?? '', suggestedStore: defaultStore(question) }
}

function checkValue(value: unknown, options: string[] | undefined): FactValue | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') {
    const text = cleanText(value, 300)
    if (text === undefined) return undefined
    return options === undefined || options.length === 0 || options.includes(text) ? text : undefined
  }
  if (Array.isArray(value) && value.every((item): item is string => typeof item === 'string')) return value.map(item => item.trim()).filter(item => item.length > 0).slice(0, 20)
  return undefined
}

function checkDraft(raw: StaffAnswerDraft, answerText: string, question: QuestionState, redactedOptions?: string[]): StaffAnswerDraft {
  const understoodAs = cleanText(raw.understoodAs, 300) ?? cleanText(answerText, 300) ?? ''
  const redactedMatches = typeof raw.value === 'string' ? redactedOptions?.flatMap((label, index) =>
    label === raw.value ? [index] : []) : undefined
  const selectedValue = redactedMatches?.length === 1 ? question.options?.[redactedMatches[0]] :
    redactedMatches?.length ? undefined : raw.value
  const value = checkValue(selectedValue, question.options)
  const approval = question.kind === 'approval'
  const decision = approval ? oneOf(raw.decision, ['approve', 'reject'] as const) : undefined
  const amount = approval ? checkMoney(raw.amount) : undefined
  const storedRaw: unknown = raw.suggestedStore
  const as = typeof storedRaw === 'object' && storedRaw !== null ? oneOf(Reflect.get(storedRaw, 'as'), STORE_AS) : undefined
  const scopeLevel = typeof storedRaw === 'object' && storedRaw !== null ? oneOf(Reflect.get(storedRaw, 'scopeLevel'), SCOPE_LEVELS) : undefined
  return {
    // What the staff member really said, not the redacted copy the model saw.
    answerText,
    understoodAs,
    ...(value === undefined ? {} : { value }),
    ...(decision === undefined ? {} : { decision }),
    ...(amount === undefined ? {} : { amount }),
    suggestedStore: as === undefined || scopeLevel === undefined ? defaultStore(question) : { as, scopeLevel },
  }
}

function languageOf(ctx: IoContext, question: QuestionState, world: WorldState): LanguageTag {
  const caseState = question.caseIds.map(id => world.cases[id]).find(state => state !== undefined)
  return operatingLanguageOf(ctx.deps.directory, caseState?.buildingId)
}

async function spokenText(ctx: IoContext, questionId: QuestionId, audio: { bytes: Uint8Array; mime: string }, language: LanguageTag): Promise<string | undefined> {
  const local = ctx.deps.models.localSpeechToText
  if (!local) return undefined
  const checked = ctx.deps.security.uploadValidator.validate({ bytes: audio.bytes, declaredMime: audio.mime, kind: 'audio' })
  if (!checked.ok) return undefined
  const transcript = await attempt(ctx, 'staff transcription', { questionId }, () => local.transcribe({ audio: audio.bytes, mime: checked.mime, languageHint: language }), undefined)
  return cleanText(transcript?.text, MAX_ANSWER)
}

export async function interpretStaffAnswer(
  ctx: IoContext,
  input: { questionId: QuestionId; text?: string; audio?: { bytes: Uint8Array; mime: string } },
  world: WorldState,
): Promise<StaffAnswerDraft> {
  const { deps } = ctx
  const question = world.questions[input.questionId]
  const typed = cleanText(input.text, MAX_ANSWER)
  if (question === undefined) return fallbackDraft(typed ?? '', undefined)
  const language = languageOf(ctx, question, world)
  const answerText = typed ?? (input.audio === undefined ? undefined : await spokenText(ctx, input.questionId, input.audio, language))
  if (answerText === undefined) return fallbackDraft('', question)
  // A question can bundle cases of several stays: the answer may name any of their guests.
  const stays = [...new Set([...staysOfCases(world, question.caseIds), ...deps.directory.listReservations().map(({ id }) => id)])]
  const combined = deps.security.redactor.forReservations?.(stays)
  const redact = (text: string) => combined
    ? combined(replacePeople(text, deps.directory))
    : redactOutside(text, { directory: deps.directory, redactor: deps.security.redactor }, stays)
  const redactedOptions = question.options?.map(redact)
  const draft = await attempt(
    ctx,
    'staff answer restatement',
    { questionId: input.questionId },
    () =>
      deps.models.perception.restateStaffAnswer({
        question: redact(question.text),
        answer: redact(answerText),
        kind: question.kind,
        ...(redactedOptions === undefined ? {} : { options: redactedOptions }),
        language,
      }),
    undefined,
  )
  return draft === undefined ? fallbackDraft(answerText, question) : checkDraft(draft, answerText, question, redactedOptions)
}
