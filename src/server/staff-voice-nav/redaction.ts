import { asId, type CaseId, type ReservationId } from '../../core/contracts/ids'
import type { Directory } from '../../core/contracts/reference'
import type { RedactedText, Redactor } from '../../core/contracts/security'
import type { WorldState } from '../../core/contracts/state'
import { PLACEHOLDER } from '../security/patterns'

const CONTROL_CHARS = /[\u0000-\u001F\u007F]+/g
const MULTI_SPACE = /\s+/g
const FALLBACK_RESERVATION_ID = asId<ReservationId>('__inbox_people_fallback__')
const SENSITIVE_PLACEHOLDER_PATTERN = new RegExp(
  `\\[(?:${Object.values(PLACEHOLDER)
    .map((p) => p.slice(1, -1))
    .join('|')})\\]`,
)

export interface InboxRedactorOptions {
  /** Optional directory so reservations without an open case/issue are also covered. */
  directory?: Pick<Directory, 'listReservations'>
  /** Optional extra reservation IDs (e.g. from notices or upcoming arrivals). */
  reservationIds?: Iterable<ReservationId>
}

/** Collapses line breaks and control characters so untrusted text cannot forge prompt headers. */
export function singleLine(text: string, maxChars: number): string {
  const cleaned = text.replace(CONTROL_CHARS, ' ').replace(MULTI_SPACE, ' ').trim()
  if (cleaned.length <= maxChars) return cleaned
  return cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd() + '…'
}

/**
 * Scrubs text across all reservations visible or referenced in the world (open and resolved cases,
 * proactive issues, tickets, questions, and optional directory reservations), then applies generic
 * PII patterns. Guarantees that neither staff speech nor candidate descriptors leak names, phones,
 * emails, street addresses, IBANs or unit secrets to external model or TTS providers.
 */
export function createInboxRedactor(
  world: WorldState,
  redactor: Redactor,
  caseIds?: Iterable<CaseId>,
  options?: InboxRedactorOptions,
): (text: string) => RedactedText {
  const reservations = new Set<ReservationId>()

  const addCase = (caseId: CaseId) => {
    const c = world.cases[caseId]
    if (c) reservations.add(c.reservationId)
  }

  if (caseIds) {
    for (const caseId of caseIds) addCase(caseId)
  }
  for (const c of Object.values(world.cases ?? {})) {
    reservations.add(c.reservationId)
  }
  for (const issue of Object.values(world.issues ?? {})) {
    for (const resId of issue.reservationIds ?? []) reservations.add(resId)
    for (const cid of issue.caseIds ?? []) addCase(cid)
  }
  for (const ticket of Object.values(world.tickets ?? {})) {
    for (const cid of ticket.caseIds ?? []) addCase(cid)
  }
  for (const question of Object.values(world.questions ?? {})) {
    for (const cid of question.caseIds ?? []) addCase(cid)
  }
  if (options?.reservationIds) {
    for (const resId of options.reservationIds) reservations.add(resId)
  }
  if (typeof options?.directory?.listReservations === 'function') {
    for (const res of options.directory.listReservations()) {
      reservations.add(res.id)
    }
  }

  // Always invoke at least one forReservation scrubber so directory people rules (staff/cleaner/owner)
  // still run when the world has no cases or issues yet.
  const targetReservationIds = reservations.size > 0 ? [...reservations] : [FALLBACK_RESERVATION_ID]
  if (redactor.forReservations) return redactor.forReservations(targetReservationIds)
  const perReservation = targetReservationIds.map((reservationId) => redactor.forReservation(reservationId))
  return (text: string): RedactedText => {
    let current = text
    for (const scrub of perReservation) {
      current = scrub(current)
    }
    return redactor.generic(current)
  }
}

/** Checks whether redacted text still carries sensitive placeholders that should not be spoken aloud verbatim. */
export function containsSensitivePlaceholder(text: RedactedText): boolean {
  return SENSITIVE_PLACEHOLDER_PATTERN.test(text)
}
