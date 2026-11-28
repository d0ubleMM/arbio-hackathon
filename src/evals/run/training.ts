import type { EvalCase, FactValue } from '@core/contracts'
import { allowedFromSpec, firstAcceptableIndex } from './menu'

/**
 * Personal data that a redactor may have missed. A line whose text matches any of these is dropped, not
 * repaired: a training set is better a little smaller than leaky.
 */
const EMAIL = /[^\s@<>()[\]]+@[^\s@<>()[\]]+\.[a-z]{2,}/i
/** Seven or more digits with at most one separator between them, optionally after a + or 00. */
const PHONE_LIKE = /(?:\+|\b00)?\d(?:[\s().\/-]?\d){6,}/
/** Door codes, PINs, booking numbers, postcodes. */
const DIGIT_RUN = /(?<!\d)\d{4,8}(?!\d)/

export function containsPersonalPattern(text: string): boolean {
  return EMAIL.test(text) || PHONE_LIKE.test(text) || DIGIT_RUN.test(text)
}

function factTexts(value: FactValue): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value
  return []
}

interface Line {
  record: Record<string, unknown>
  /** Every piece of free text in the record, checked against the personal-data patterns. */
  texts: string[]
}

function lineFor(evalCase: EvalCase): Line | 'not_exportable' | undefined {
  const { input, expected, language } = evalCase
  switch (input.target) {
    case 'classification': {
      if (expected.target !== 'classification') return 'not_exportable'
      return { record: { task: 'classification', language, text: input.text, category: expected.category }, texts: [input.text] }
    }
    case 'fact_extraction': {
      if (expected.target !== 'fact_extraction') return 'not_exportable'
      const facts = expected.facts.map((fact) => ({ key: fact.key, value: fact.value }))
      return {
        record: { task: 'fact_extraction', language, text: input.text, category: input.category, facts },
        texts: [input.text, ...facts.flatMap((fact) => factTexts(fact.value))],
      }
    }
    case 'decision': {
      if (expected.target !== 'decision') return 'not_exportable'
      const choice = firstAcceptableIndex(input.menu, expected.acceptable, expected.forbidden)
      if (choice < 0) return 'not_exportable'
      const menu = input.menu.map((entry) => {
        const described = allowedFromSpec(entry)
        return { type: entry.type, ...(entry.ref === undefined ? {} : { ref: entry.ref }), description: described.description }
      })
      const context = {
        category: input.category,
        status: input.status,
        facts: input.facts.map((fact) => ({ key: fact.key, value: fact.value, provenance: fact.provenance })),
        signals: input.signals,
        lastMessage: input.lastMessage,
      }
      return {
        record: { task: 'decision', language, context, menu, choice },
        texts: [input.lastMessage, ...input.facts.flatMap((fact) => factTexts(fact.value))],
      }
    }
    case 'contractor_report': {
      if (expected.target !== 'contractor_report') return 'not_exportable'
      return {
        record: { task: 'contractor_report', language, text: input.text, intent: expected.intent, outcome: expected.outcome ?? null },
        texts: [input.text],
      }
    }
    case 'knows_or_asks':
    case 'injection':
    case 'media':
      return undefined
  }
}

/**
 * JSON Lines for training a model of the company's own. Cases of other targets are not part of the set.
 * Lines that cannot be labelled (a decision without an acceptable entry) or that contain something that
 * looks like personal data are counted as dropped. The last line is the summary.
 */
export function exportTrainingSet(cases: EvalCase[]): string {
  const lines: string[] = []
  let dropped = 0
  for (const evalCase of cases) {
    const line = lineFor(evalCase)
    if (line === undefined) continue
    if (line === 'not_exportable' || line.texts.some(containsPersonalPattern)) {
      dropped += 1
      continue
    }
    lines.push(JSON.stringify(line.record))
  }
  const written = lines.length
  lines.push(JSON.stringify({ task: 'summary', written, dropped }))
  return `${lines.join('\n')}\n`
}
