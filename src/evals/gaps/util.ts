import { createHash } from 'node:crypto'
import { CASE_CATEGORIES } from '@core/contracts'
import type { AgentAction, CaseCategory, IsoTime, KnowledgeGap, KnowledgeScope } from '@core/contracts'

/** Helpers shared by gap mining and case generation. Pure: no clock, no randomness. */

export type GapScope = KnowledgeGap['scope']

/** Stable short id: the same parts always give the same id. */
export function stableId(prefix: string, ...parts: string[]): string {
  return `${prefix}-${hashHex(parts.join('\u0000')).slice(0, 16)}`
}

export function hashHex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** Deterministic sequence of byte values derived from a seed string. */
export function hashBytes(seed: string, count: number): number[] {
  const bytes: number[] = []
  let round = 0
  while (bytes.length < count) {
    const digest = createHash('sha256').update(`${seed}\u0000${round}`).digest()
    for (const byte of digest) {
      if (bytes.length >= count) break
      bytes.push(byte)
    }
    round += 1
  }
  return bytes
}

export function scopeKey(scope: GapScope): string {
  switch (scope.level) {
    case 'unit':
      return `unit:${scope.unitId}`
    case 'building':
      return `building:${scope.buildingId}`
    case 'global':
      return 'global'
    case 'case':
      return 'case'
  }
}

/** Whether knowledge stored at `stored` applies to the place described by `target`. */
export function scopeCovers(stored: KnowledgeScope, target: GapScope): boolean {
  if (target.level === 'case') return false
  switch (stored.level) {
    case 'global':
      return true
    case 'building':
      return target.level !== 'global' && target.buildingId === stored.buildingId
    case 'unit':
      return target.level === 'unit' && target.unitId === stored.unitId
  }
}

export function gapId(kind: KnowledgeGap['kind'], key: string, scope: GapScope): string {
  return stableId('gap', kind, key, scopeKey(scope))
}

/** Whole minutes between two ISO times, never negative. Parsing a given time is not reading a clock. */
export function minutesBetween(from: IsoTime, to: IsoTime): number {
  const start = Date.parse(from)
  const end = Date.parse(to)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0
  return Math.round((end - start) / 60000)
}

export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

export function isCaseCategory(value: unknown): value is CaseCategory {
  return typeof value === 'string' && (CASE_CATEGORIES as readonly string[]).includes(value)
}

/** Primary subtag of a language tag, lower case: "de-AT" -> "de". */
export function primaryLanguage(tag: string): string {
  const primary = tag.split(/[-_]/)[0]
  return (primary ?? tag).toLowerCase()
}

const EMAIL_PATTERN = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu
/** Seven or more digits, optionally separated by spaces, dashes, dots, slashes or brackets. */
const PHONE_PATTERN = /\+?\d(?:[\s\-./()]{0,2}\d){6,}/g

/** 2026-11-28 (the start of an ISO time) and 28.11.2026: dates, not phone numbers. */
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const DOTTED_DATE = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/

function isDate(match: string): boolean {
  const iso = ISO_DATE.exec(match)
  if (iso !== null) return validDate(Number(iso[3]), Number(iso[2]))
  const dotted = DOTTED_DATE.exec(match)
  return dotted !== null && validDate(Number(dotted[1]), Number(dotted[2]))
}

function validDate(day: number, month: number): boolean {
  return day >= 1 && day <= 31 && month >= 1 && month <= 12
}

/**
 * The phone-like runs of a text that are not dates. A date is left alone only where its digits end, so that
 * "2026-11-28T14:00" keeps its time and "28.11.2026 0151 2345678" still loses the number.
 */
function phoneMatches(text: string): { index: number; length: number }[] {
  const found: { index: number; length: number }[] = []
  for (const match of text.matchAll(PHONE_PATTERN)) {
    const value = match[0]
    if (isDate(value) && !/\d/.test(text.charAt(match.index + value.length))) continue
    found.push({ index: match.index, length: value.length })
  }
  return found
}

/** Safety net after redaction: no e-mail address or phone-like number survives into a test case. */
export function scrubContactData(text: string): string {
  const withoutEmail = text.replace(EMAIL_PATTERN, '[EMAIL]')
  let output = ''
  let last = 0
  for (const { index, length } of phoneMatches(withoutEmail)) {
    output += `${withoutEmail.slice(last, index)}[PHONE]`
    last = index + length
  }
  return output + withoutEmail.slice(last)
}

export function containsContactData(text: string): boolean {
  return new RegExp(EMAIL_PATTERN.source, 'u').test(text) || phoneMatches(text).length > 0
}

/** A complete ISO date or timestamp: carries no personal data and must not be touched by redaction. */
export function isIsoTimestamp(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(value) && Number.isFinite(Date.parse(value))
}

/** The reference of a menu entry: the fact key, step id, rule id, knowledge key or reason it points at. */
export function actionRef(action: AgentAction): string | undefined {
  switch (action.type) {
    case 'ask_guest':
      return action.factKey
    case 'request_media':
      return action.purpose
    case 'instruct_guest':
      return action.stepId
    case 'run_system_action':
    case 'propose_compensation':
      return action.ruleId
    case 'ask_backoffice':
      return action.knowledgeKey ?? action.kind
    case 'handover':
      return action.reason
    case 'wait':
      return action.on
    case 'offer_live_session':
    case 'propose_plan':
    case 'check_resolution':
    case 'offer_human':
    case 'resolve':
      return undefined
  }
}

export function menuEntry(action: AgentAction): { type: AgentAction['type']; ref?: string } {
  const ref = actionRef(action)
  return ref === undefined ? { type: action.type } : { type: action.type, ref }
}
