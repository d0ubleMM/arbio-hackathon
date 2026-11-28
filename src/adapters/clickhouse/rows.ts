import type { AnalyticsEvent } from '@core/contracts'
import { toClickHouseDateTime } from './client'

/**
 * AnalyticsEvent -> one row of analytics_events.
 *
 * The analytics store is outside the server, and this is the last code a row passes before it leaves.
 * By contract a row holds only ids, pseudonyms, vocabulary and numbers. This is checked here once more,
 * structurally: a value that looks like an e-mail address or a phone number, or a label that is not a
 * single vocabulary token, is removed and counted instead of sent. A row is rejected as a whole only if
 * it cannot be stored at all (no id, no type, no valid time).
 *
 * The check also guarantees that the server never has a reason to refuse a batch because of its content
 * (every value has the column's type), so a batch that fails is always worth retrying.
 */

export type AnalyticsRow = Record<string, unknown>

export interface RowResult {
  row: AnalyticsRow
  /** Values that were removed from the row. */
  scrubbed: number
}

const MAX_TEXT_LENGTH = 128
/** An e-mail address, or a phone number in international format. */
const LOOKS_PERSONAL = /[^\s@]+@[^\s@]+\.[^\s@]+|\+\d{7,15}(?!\d)/
/** Outcomes, reasons, statuses, model names and map keys are single tokens. A sentence is not vocabulary. */
const VOCABULARY = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,95}$/
/** No vocabulary value is a long run of digits; a phone number without its plus sign is. */
const LONG_NUMBER = /^\d{7,}$/

export function toAnalyticsRow(event: AnalyticsEvent): RowResult | undefined {
  // The type says AnalyticsEvent; the sink must not fall over if a caller hands it something else.
  if (typeof event !== 'object' || event === null) return undefined
  const at = toClickHouseDateTime(event.at)
  const identity = [event.eventId, event.type, event.actorKind].map(cleanText)
  if (at === undefined || !isSeq(event.seq) || identity.some(value => value === undefined || value === '')) return undefined
  const scrub = createScrubber()
  const row: AnalyticsRow = {
    event_id: event.eventId,
    seq: event.seq,
    at,
    type: event.type,
    actor_kind: event.actorKind,
    case_id: scrub.text(event.caseId),
    ticket_id: scrub.text(event.ticketId),
    question_id: scrub.text(event.questionId),
    unit_id: scrub.text(event.unitId),
    building_id: scrub.text(event.buildingId),
    reservation_key: scrub.text(event.reservationKey),
    contractor_key: scrub.text(event.contractorKey),
    staff_key: scrub.text(event.staffKey),
    category: scrub.text(event.category),
    team: scrub.text(event.team),
    scope_level: scrub.text(event.scopeLevel),
    priority: scrub.text(event.priority),
    labels: scrub.labels(event.labels),
    numbers: scrub.numbers(event.numbers),
  }
  return { row, scrubbed: scrub.removed() }
}

function createScrubber() {
  let removed = 0

  /** Absent fields become '' (the table has no NULLs). */
  function text(value: unknown): string {
    if (value === undefined || value === '') return ''
    const clean = cleanText(value)
    if (clean === undefined) removed += 1
    return clean ?? ''
  }

  function labels(source: unknown): Record<string, string> {
    const kept: Record<string, string> = {}
    for (const [key, value] of entries(source)) {
      if (value === '' || value === undefined) continue
      if (isVocabulary(key) && isVocabulary(value)) kept[key] = value
      else removed += 1
    }
    return kept
  }

  /** JSON has no NaN or Infinity; such a number would arrive as null. */
  function numbers(source: unknown): Record<string, number> {
    const kept: Record<string, number> = {}
    for (const [key, value] of entries(source)) {
      if (isVocabulary(key) && typeof value === 'number' && Number.isFinite(value)) kept[key] = value
      else removed += 1
    }
    return kept
  }

  return { text, labels, numbers, removed: () => removed }
}

function cleanText(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_TEXT_LENGTH || LOOKS_PERSONAL.test(value)) return undefined
  return value
}

function isVocabulary(value: unknown): value is string {
  return typeof value === 'string' && VOCABULARY.test(value) && !LONG_NUMBER.test(value)
}

function isSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function entries(source: unknown): [string, unknown][] {
  return typeof source === 'object' && source !== null && !Array.isArray(source) ? Object.entries(source) : []
}
