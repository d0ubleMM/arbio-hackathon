import type { QuestionAnswered, QuestionState } from './contracts'

/** The decline labels offered by the approval questions in the staff inbox. */
export function declinesApproval(option: string): boolean {
  return ['reject','decline','ablehnen'].includes(option.trim().toLowerCase())
}

/** What a staff member answered: the fields of question.answered that say which option was meant. */
export type AnswerWords = Pick<QuestionAnswered, 'value' | 'understoodAs' | 'answerText' | 'decision'>

const NEXT_SLOT_WORDS = ['next working slot', 'normal rate', 'regular rate', 'next slot', 'monday', 'montag', 'regulär', 'normalen tarif', 'nächsten werktag', 'nächster regulärer termin']
const NOW_WORDS = /\b(now|right away|immediately|today|tonight|surcharge|call-out fee)\b|sofort|jetzt|heute|zuschlag|anfahrtspauschale/

/**
 * Which option of the after-hours question an answer picked: 'now' (the call-out with its fee) or 'next' (the
 * next working slot at the normal rate). The option the staff member tapped (value) or restated word for word
 * counts first. Free words count only for an approval: they pick the next slot only when they name it without
 * also naming "now" ("now, do not wait until Monday" is the surcharge). A plain approval ("ja") accepts the
 * question's own proposal. Otherwise a rejection picks nothing. Read from the stored answer as well, so that a rebuilt
 * world authorizes exactly what the answer authorized.
 */
export function chosenOption(question: Pick<QuestionState, 'options' | 'proposal'>, answer: AnswerWords): 'now' | 'next' | undefined {
  const [nowLabel, nextLabel] = (question.options ?? []).map((o) => o.trim().toLowerCase())
  const said = [answer.value, answer.understoodAs, answer.answerText].filter((s): s is string => typeof s === 'string').map((s) => s.trim().toLowerCase())
  const hasNext = question.options !== undefined && question.options.length === 2 && nextLabel !== undefined && !nextLabel.startsWith('reject') && nextLabel !== 'ablehnen'
  // Naming the next slot word for word picks it, also as "no" to the fee ("reject the fee, Monday is fine").
  if (hasNext && said.includes(nextLabel)) return 'next'
  if (answer.decision === 'reject' || said.some(declinesApproval)) return undefined
  if (nowLabel !== undefined && said.includes(nowLabel)) return 'now'
  if (answer.decision !== 'approve') return undefined
  if (!hasNext) return 'now'
  const text = said.join(' ')
  if (NOW_WORDS.test(text)) return 'now'
  if (NEXT_SLOT_WORDS.some((word) => text.includes(word))) return 'next'
  return question.proposal?.answer.trim().toLowerCase() === nextLabel ? 'next' : 'now'
}

