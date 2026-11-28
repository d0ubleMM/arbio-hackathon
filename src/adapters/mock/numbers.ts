import type { Money } from '@core/contracts'
import type { Token } from './text'

/** Number words up to twelve, folded. Article forms ("ein", "a") only count next to a unit. */
export const NUMBER_WORDS = new Map<string, number>([
  ['ein', 1], ['eine', 1], ['einer', 1], ['einem', 1], ['einen', 1], ['eins', 1], ['zwei', 2], ['drei', 3], ['vier', 4],
  ['fuenf', 5], ['sechs', 6], ['sieben', 7], ['acht', 8], ['neun', 9], ['zehn', 10], ['elf', 11], ['zwoelf', 12],
  ['a', 1], ['an', 1], ['one', 1], ['two', 2], ['three', 3], ['four', 4], ['five', 5], ['six', 6], ['seven', 7],
  ['eight', 8], ['nine', 9], ['ten', 10], ['eleven', 11], ['twelve', 12],
])

export interface NumberMention {
  value: number
  /** Token index. */
  index: number
  clause: number
  /** Written as a word ("zwei", "two"). */
  fromWord: boolean
  /** Part of a clock time ("14 Uhr", "at 2 pm", "14:30"). */
  clock: boolean
}

const DIGITS = /^\d+$/
const CLOCK_AFTER = new Set(['uhr', 'h', 'am', 'pm', 'oclock'])
const CLOCK_BEFORE = new Set(['um', 'at', 'gegen', 'ab'])

function gapBetween(original: string, left: Token, right: Token): string {
  return original.slice(left.end, right.start)
}

function isClock(tokens: Token[], original: string, index: number): boolean {
  const token = tokens[index]
  const next = index + 1 < tokens.length ? tokens[index + 1] : undefined
  const previous = index > 0 ? tokens[index - 1] : undefined
  if (next !== undefined && CLOCK_AFTER.has(next.norm)) return true
  if (next !== undefined && DIGITS.test(next.norm) && gapBetween(original, token, next) === ':') return true
  if (previous !== undefined && DIGITS.test(previous.norm) && gapBetween(original, previous, token) === ':') return true
  return previous !== undefined && CLOCK_BEFORE.has(previous.norm)
}

/** Numbers in a text, written in digits or as a word. "2,5" is read as one decimal number. */
export function numberMentions(tokens: Token[], original: string): NumberMention[] {
  const mentions: NumberMention[] = []
  let skip = -1
  for (const token of tokens) {
    if (token.index === skip) continue
    const word = NUMBER_WORDS.get(token.norm)
    if (word !== undefined) {
      mentions.push({ value: word, index: token.index, clause: token.clause, fromWord: true, clock: false })
      continue
    }
    if (!DIGITS.test(token.norm)) continue
    let value = Number.parseInt(token.norm, 10)
    const next = token.index + 1 < tokens.length ? tokens[token.index + 1] : undefined
    if (next !== undefined && DIGITS.test(next.norm) && next.norm.length <= 2 && /^[.,]$/.test(gapBetween(original, token, next))) {
      value += Number.parseInt(next.norm, 10) / 10 ** next.norm.length
      skip = next.index
    }
    mentions.push({ value, index: token.index, clause: token.clause, fromWord: false, clock: isClock(tokens, original, token.index) })
  }
  return mentions
}

/** "1.200,50", "1,200.50", "400", "89,9" -> cents. Undefined if it is not a plausible amount. */
export function parseAmountMinor(raw: string): number | undefined {
  const text = raw.replace(/\s/g, '')
  if (!/^\d[\d.,]*$/.test(text)) return undefined
  const lastSeparator = Math.max(text.lastIndexOf('.'), text.lastIndexOf(','))
  let normalized = text.replace(/[.,]/g, '')
  if (lastSeparator >= 0) {
    const decimals = text.length - lastSeparator - 1
    const separators = text.replace(/\d/g, '')
    const mixed = separators.includes('.') && separators.includes(',')
    // One kind of separator followed by exactly three digits is a thousands separator ("1.200").
    const isDecimal = decimals >= 1 && decimals <= 2 && (mixed || separators.length === 1)
    if (isDecimal) normalized = `${text.slice(0, lastSeparator).replace(/[.,]/g, '')}.${text.slice(lastSeparator + 1)}`
  }
  const value = Number.parseFloat(normalized)
  if (!Number.isFinite(value) || value < 0 || value > 1_000_000) return undefined
  return Math.round(value * 100)
}

const NUMBER = String.raw`(\d[\d.,]*\d|\d)(?:[.,]-)?`
const CURRENCY = String.raw`(?:€|eur\b|euro\b|euros\b)`
const AMOUNT_THEN_CURRENCY = new RegExp(`${NUMBER}\\s*${CURRENCY}`)
const CURRENCY_THEN_AMOUNT = new RegExp(String.raw`(?:€|\beur|\beuro)\s*${NUMBER}`)
const COST_CUE_THEN_AMOUNT = new RegExp(
  String.raw`\b(?:kostet|kosten|kostenpunkt|kostenvoranschlag|preis|costs?|price|estimate|quote)\b[^\d\n]{0,25}?${NUMBER}`,
)

/** The first amount of money in a folded text: "kostet 400 Euro", "ca. 250,50 €", "costs 120". */
export function findMoney(foldedText: string): Money | undefined {
  for (const pattern of [AMOUNT_THEN_CURRENCY, CURRENCY_THEN_AMOUNT, COST_CUE_THEN_AMOUNT]) {
    const match = pattern.exec(foldedText)
    if (match === null) continue
    const amountMinor = parseAmountMinor(match[1])
    if (amountMinor !== undefined) return { amountMinor, currency: 'EUR' }
  }
  return undefined
}

export function formatMoney(money: Money, language: 'de' | 'en'): string {
  const whole = Math.trunc(money.amountMinor / 100)
  const cents = String(Math.abs(money.amountMinor) % 100).padStart(2, '0')
  return language === 'de' ? `${whole},${cents} €` : `€${whole}.${cents}`
}
