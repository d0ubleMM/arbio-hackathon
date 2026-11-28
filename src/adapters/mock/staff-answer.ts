import type { FactValue, LanguageTag, Money, QuestionKind, StaffAnswerDraft } from '@core/contracts'
import { analyze, evidenceOf } from './analysis'
import { findMoney, formatMoney, numberMentions } from './numbers'
import { condense, fold, languageOf, type TextLanguage } from './text'

/**
 * Turns a short back-office answer ("ja, bis 50 Euro", "nein", "in allen Wohnungen hinter der Spüle") into
 * a draft the staff member confirms with one click.
 */

type StoreScope = StaffAnswerDraft['suggestedStore']['scopeLevel']

const SCOPE_WORDS: [StoreScope, RegExp][] = [
  ['case', /\b(nur (dieses|diesmal|heute|ausnahmsweise)|ausnahmsweise|einmalig|nur fuer (diesen|diese) (gast|fall|buchung)|this time only|just this once|only this (time|case|guest)|one[- ]off|exception)\b/],
  ['global', /\b(immer|grundsaetzlich|generell|in allen wohnungen|alle wohnungen|ueberall|bei allen|always|in all (apartments|flats|units)|all apartments|everywhere|as a rule|in general)\b/],
  ['building', /\b(im ganzen haus|ganze[ns]? (haus|gebaeude)|in (diesem|dem) (haus|gebaeude)|alle wohnungen (im|in diesem) haus|in the (whole )?building|whole building|entire building|building[- ]wide)\b/],
  ['unit', /\b(nur hier|nur in dieser wohnung|in dieser wohnung|diese wohnung|only here|this (apartment|flat|unit)|in this (apartment|flat|unit))\b/],
]

const DEFAULT_STORE: Record<QuestionKind, StaffAnswerDraft['suggestedStore']> = {
  knowledge: { as: 'fact', scopeLevel: 'unit' },
  approval: { as: 'precedent', scopeLevel: 'case' },
  exception: { as: 'precedent', scopeLevel: 'case' },
  ownership: { as: 'fact', scopeLevel: 'building' },
  other: { as: 'none', scopeLevel: 'case' },
}

export interface StaffAnswerInput {
  question: string
  answer: string
  kind: QuestionKind
  options?: string[]
  language: LanguageTag
}

/** "global" is checked before "unit" because "in allen Wohnungen" also contains "Wohnungen". */
function scopeOf(folded: string): StoreScope | undefined {
  return SCOPE_WORDS.find(([, pattern]) => pattern.test(folded))?.[0]
}

function yesNoOf(answer: string, language: string): boolean | undefined {
  const analysis = analyze(answer, language)
  const yes = evidenceOf(analysis, 'c:yes')
  const no = evidenceOf(analysis, 'c:no')
  if (yes.present && (!no.present || yes.at < no.at)) return yes.affirmed
  if (no.present) return false
  const folded = fold(answer)
  if (/^\s*(genehmigt|freigegeben|approved?|einverstanden|passt|ok(ay)?|go ahead|mach(t)? (das|es)|darf er|darf sie|erlaubt)\b/.test(folded)) return true
  if (/^\s*(abgelehnt|nicht genehmigt|rejected?|declined?|auf keinen fall|no way|nicht erlaubt)\b/.test(folded)) return false
  return undefined
}

function optionOf(answer: string, options: string[]): string | undefined {
  const folded = fold(answer)
  const hits = options.filter(option => {
    const words = fold(option).replace(/[_-]+/g, ' ').trim()
    return words.length > 0 && new RegExp(`\\b${words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(folded)
  })
  return hits.length === 1 ? hits[0] : undefined
}

function amountOf(answer: string, folded: string): Money | undefined {
  const money = findMoney(folded)
  if (money !== undefined) return money
  // "bis 50" after a money question: a bare number with an upper-bound cue counts as euros.
  const numbers = numberMentions(analyze(answer).tokens, answer.normalize('NFC')).filter(entry => !entry.clock && !entry.fromWord)
  if (numbers.length === 1 && /\b(bis|maximal|max|hoechstens|up to|at most)\b/.test(folded)) {
    return { amountMinor: Math.round(numbers[0].value * 100), currency: 'EUR' }
  }
  return undefined
}

function restatement(language: TextLanguage, parts: { yesNo?: boolean; amount?: Money; option?: string; answer: string }): string {
  const pieces: string[] = []
  if (parts.yesNo !== undefined) pieces.push(language === 'de' ? (parts.yesNo ? 'Ja' : 'Nein') : parts.yesNo ? 'Yes' : 'No')
  if (parts.amount !== undefined) pieces.push(language === 'de' ? `Betrag ${formatMoney(parts.amount, 'de')}` : `amount ${formatMoney(parts.amount, 'en')}`)
  if (parts.option !== undefined) pieces.push(parts.option)
  const gist = pieces.length > 0 ? pieces.join(', ') : `"${condense(parts.answer, 120)}"`
  return language === 'de' ? `Verstanden: ${gist}.` : `Understood: ${gist}.`
}

export function restateAnswer(input: StaffAnswerInput): StaffAnswerDraft {
  const language = languageOf(input.language)
  const folded = fold(input.answer)
  const yesNo = yesNoOf(input.answer, input.language)
  const amount = amountOf(input.answer, folded)
  const option = input.options === undefined ? undefined : optionOf(input.answer, input.options)
  let value: FactValue | undefined
  if (option !== undefined) value = option
  else if (yesNo !== undefined) value = yesNo
  else if (amount !== undefined) value = amount.amountMinor
  const store = DEFAULT_STORE[input.kind]
  const scope = scopeOf(folded)
  const decision = input.kind === 'approval' || input.kind === 'exception' ? (yesNo === undefined ? undefined : yesNo ? 'approve' : 'reject') : undefined
  return {
    answerText: condense(input.answer, 500),
    understoodAs: restatement(language, { yesNo, amount, option, answer: input.answer }),
    ...(value === undefined ? {} : { value }),
    ...(decision === undefined ? {} : { decision }),
    ...(amount === undefined ? {} : { amount }),
    suggestedStore: {
      as: store.as === 'none' && scope !== undefined && scope !== 'case' ? 'fact' : store.as,
      scopeLevel: scope ?? store.scopeLevel,
    },
  }
}
