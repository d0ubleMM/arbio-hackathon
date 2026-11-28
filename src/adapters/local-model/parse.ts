import { z } from 'zod'
import type { DecisionContext, ModelDecision } from '@core/contracts'
import { LocalModelError } from './errors'

/**
 * Model output is untrusted input. It becomes a decision only if it is exactly one JSON object with the
 * agreed fields, an integer that is on the menu and a confidence between 0 and 1. Nothing is repaired or
 * guessed: an answer that fails is an error, and the decision module then falls back to its safe default.
 */

const MAX_CONTENT_CHARS = 20_000
const LIMITS = { rationale: 300, freeText: 200 }

const DecisionShape = z.strictObject({
  choice: z.number(),
  confidence: z.number(),
  rationale: z.string(),
  freeText: z.string().nullish(),
})

function invalid(detail: string): LocalModelError {
  return new LocalModelError('invalid_decision', detail)
}

/**
 * Three wrappers are tolerated around the object because servers without constrained output produce them:
 * surrounding whitespace, a leading reasoning block and one code fence. Prose around the object is not.
 */
function jsonTextOf(content: string): string {
  const withoutReasoning = content.trim().replace(/^<think>[\s\S]*?<\/think>\s*/i, '')
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(withoutReasoning)
  return (fenced?.[1] ?? withoutReasoning).trim()
}

function parseObject(content: string): unknown {
  if (content.length > MAX_CONTENT_CHARS) throw invalid('the answer is too long')
  const text = jsonTextOf(content)
  if (!text.startsWith('{') || !text.endsWith('}')) throw invalid('the answer is not a single JSON object')
  try {
    return JSON.parse(text)
  } catch {
    throw invalid('the answer is not valid JSON')
  }
}

function clip(text: string, maxLength: number): string {
  const flat = text.replace(/\p{C}/gu, ' ').replace(/\s+/g, ' ').trim()
  if (flat.length <= maxLength) return flat
  const cut = flat.slice(0, maxLength)
  const last = cut.charCodeAt(cut.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
}

export function parseDecision(content: string, context: DecisionContext): ModelDecision {
  const parsed = DecisionShape.safeParse(parseObject(content))
  if (!parsed.success) throw invalid('the answer does not have exactly the expected fields')
  const { choice, confidence, rationale, freeText } = parsed.data
  if (!Number.isInteger(choice) || choice < 0 || choice >= context.allowed.length) throw invalid('the choice is not a number on the menu')
  if (!(confidence >= 0 && confidence <= 1)) throw invalid('the confidence is not between 0 and 1')

  // "-0" is valid JSON and a valid index; it is stored as 0.
  const decision: ModelDecision = { choice: choice === 0 ? 0 : choice, confidence, rationale: clip(rationale, LIMITS.rationale) }
  const topic = typeof freeText === 'string' ? clip(freeText, LIMITS.freeText) : ''
  if (topic !== '' && context.allowed[decision.choice]?.acceptsFreeText === true) decision.freeText = topic
  return decision
}
