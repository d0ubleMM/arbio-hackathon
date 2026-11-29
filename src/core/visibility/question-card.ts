import type { QuestionState } from '@core/contracts'

/**
 * How a back-office question is laid out on its card, whoever asked it (the reconciler, the decision module, a
 * hand-over): one question per card, and an answer to tap on every exception.
 *
 * - A text that asks several things in one sentence ("Wer übernimmt den Fall, was können wir dem Gast jetzt
 *   bestätigen und wann erhält er das nächste Update?") is split: the card asks the first, the others follow as
 *   context lines, because the person who takes the first one answers the rest in the case.
 * - An exception question that came without options and without a proposal gets fixed options, so that the
 *   card can be answered by a tap. Questions that bring their own options or proposal keep exactly those.
 *
 * Written in the language of the questions, German (the reconciler's BACK_OFFICE_LANGUAGE), with du.
 */

/** Words that open a question clause, in German and English. */
const OPENER = '(?:wer|wen|wem|was|wann|wie|wo|wohin|warum|weshalb|welche[rsnm]?|soll(?:en|te|ten)?|who|whom|what|when|how|where|why|which|should)'
/** The last question of a list: "... und wann ...", "... and when ...". */
const LAST_JOIN = new RegExp(`\\s*,?\\s+(?:und|and|sowie)\\s+(?=${OPENER}\\b)`, 'iu')
/** An earlier question of a list: "..., was ...". */
const COMMA_JOIN = new RegExp(`\\s*,\\s+(?=${OPENER}\\b)`, 'iu')
const STARTS_WITH_OPENER = new RegExp(`^${OPENER}\\b`, 'iu')

function capitalized(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`
}

/**
 * The questions a text asks, in order. One entry for a text that asks one thing. Only a list of questions is
 * split: its last part is joined with "und"/"and" and every part opens like a question; a relative clause
 * ("..., wie er angeboten hat?") is left alone. What stands before the first question ("Fall in Loft 31: ",
 * an earlier sentence) stays with the first part.
 */
export function questionParts(text: string): string[] {
  const trimmed = text.trim()
  if (!trimmed.endsWith('?')) return [trimmed]
  const body = trimmed.slice(0, -1)
  // The sentence that asks: after the last full stop, and after a label that ends with a colon.
  const sentenceStart = Math.max(body.lastIndexOf('. '), body.lastIndexOf('! '), body.lastIndexOf('? ')) + 1
  const lead = body.slice(0, sentenceStart)
  const sentence = body.slice(sentenceStart)
  const colon = sentence.lastIndexOf(': ')
  const label = colon < 0 ? '' : sentence.slice(0, colon + 2)
  const asked = colon < 0 ? sentence : sentence.slice(colon + 2)
  const padding = asked.length - asked.trimStart().length
  const prefix = `${lead}${label}${asked.slice(0, padding)}`
  const questions = asked.trimStart()
  const joined = questions.split(LAST_JOIN)
  if (joined.length < 2) return [trimmed]
  const parts = joined.flatMap((part) => part.split(COMMA_JOIN)).map((part) => part.trim())
  if (parts.some((part) => part === '' || !STARTS_WITH_OPENER.test(part))) return [trimmed]
  return parts.map((part, index) => (index === 0 ? `${prefix}${part}?` : `${capitalized(part)}?`))
}

/** The line a follow-up question gets in the card's context. */
export function followUpLine(question: string): string {
  return `Danach klären: ${question}`
}

const TAKE_OVER = 'Ich übernehme das'
const TAKE_CASE = 'Ich übernehme den Fall'
const REACHED = 'Erreicht'
const NOT_REACHED = 'Niemand erreicht'

/** A request to phone someone: "Bitte ruf ... an", "anrufen", "Rückruf", "call". The fee for a call-out is no call. */
const ASKS_FOR_CALL = /\bruf(?:e|en|t|st)?\b[^.!?]*\ban\b|\banruf\w*|\banzurufen\b|\br(?:ü|ue)ckruf\w*|\bzur(?:ü|ue)ckrufen\b|\bcall(?:s|ed|ing)?\b(?![- ]?outs?\b)|\bphone\b(?!\s+numbers?\b)/iu
const ASKS_WHO_TAKES_CASE = /\bwer (?:übernimmt|kümmert sich|kann)\b[^?]*\bfall\b|\bwho\b[^?]*\b(?:take|takes|own|owns)\b[^?]*\bcase\b/iu

/**
 * Fixed tap options for an exception question that has neither options nor a proposal; undefined for every
 * other question. Never for approvals: there the options decide about money or a firm, and only the module that
 * asked may name them.
 */
export function defaultOptions(question: Pick<QuestionState, 'kind' | 'options' | 'proposal'>, firstQuestion: string): string[] | undefined {
  if (question.kind !== 'exception' || question.proposal !== undefined || (question.options !== undefined && question.options.length > 0)) return undefined
  if (ASKS_WHO_TAKES_CASE.test(firstQuestion)) return [TAKE_CASE]
  if (ASKS_FOR_CALL.test(firstQuestion)) return [REACHED, NOT_REACHED]
  return [TAKE_OVER]
}
