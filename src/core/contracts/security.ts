import type { Brand, IsoTime, MediaId, ReservationId, StaffId, UnitId } from './ids.ts'
import type { ScopeLevel, Team, TicketPriority } from './common.ts'

/**
 * DATA SECURITY RULES (binding for every module)
 *
 * 1. Personal data (guest name, phone, e-mail, address) and secrets (door codes, wifi passwords) never
 *    leave the server towards a model provider, a search provider or the analytics store. Text that goes
 *    to a model must be RedactedText. The only way to obtain RedactedText is a Redactor.
 * 2. Secret values never enter the event log, logs, model prompts or guest-visible transcripts. Events
 *    carry a SecretRef; the value is resolved at the moment of delivery by a SecretResolver.
 * 3. Events never contain phone numbers or e-mail addresses. Recipients are referenced by id and resolved
 *    from the Directory at the moment of delivery.
 * 4. Analytics rows are AnalyticsEvent: categorical and numeric only, people referenced by pseudonym.
 * 5. Guests, staff and contractors each see only their audience view (see views.ts). Internal state is
 *    never serialised to a client directly.
 * 6. Money-relevant and access-relevant actions are decided by the policy engine in code, never by a
 *    model, and never by text that came from a guest, a contractor or a web page.
 * 7. Everything a model returns is untrusted input: it is validated against a closed schema before use.
 */

/** Text from which personal data and secrets have been removed. Only a Redactor can produce it. */
export type RedactedText = Brand<string, 'RedactedText'>

export interface Redactor {
  /**
   * Returns a function that replaces everything known about this reservation (guest name parts, phone,
   * e-mail, street address, unit secrets) with placeholders such as [GUEST_NAME], and additionally
   * applies the generic patterns.
   */
  forReservation(reservationId: ReservationId): (text: string) => RedactedText
  /** Redact across a set of reservations with one combined dictionary when supported. */
  forReservations?(reservationIds: Iterable<ReservationId>): (text: string) => RedactedText
  /** Pattern-based only (phones, e-mails, IBANs, card numbers, code-like digit runs). */
  generic(text: string): RedactedText
}

/**
 * Why a guest has to prove once more that they are the person on the booking (a one-time code sent to the
 * phone number of the reservation). The link alone is enough to report a problem, but links get forwarded.
 */
export type VerificationPurpose = 'reveal_access_secret' | 'accept_compensation' | 'entry_consent' | 'change_reservation'

/** door_code with a reservationId is the guest's personal code; building_code is a shared house-door code. */
export type SecretName = 'door_code' | 'wifi_password' | 'lockbox_code' | 'backup_code' | 'building_code'

export interface SecretRef {
  unitId: UnitId
  name: SecretName
  /** For personal access codes: the reservation the code belongs to. */
  reservationId?: ReservationId
  /** For codes bound to one lock device (gate, house door, apartment door). */
  deviceId?: string
}

/** Looks up a secret value at the moment it is delivered. Results must never be stored or logged. */
export interface SecretResolver {
  /** at: the instant the code must be valid (codes change, e.g. monthly building codes). Default: now. */
  resolve(ref: SecretRef, at?: IsoTime): string | undefined
}

export type PseudonymKind = 'guest' | 'reservation' | 'contractor' | 'staff'

/** Keyed, one-way mapping (HMAC). The same id always yields the same pseudonym; it cannot be reversed. */
export interface Pseudonymizer {
  pseudonym(kind: PseudonymKind, id: string): string
}

/**
 * One row for the analytics store. No free text written by people, no names, no contact data.
 * Units and buildings keep their ids (they are not personal data); people are pseudonyms.
 */
export interface AnalyticsEvent {
  eventId: string
  seq: number
  at: IsoTime
  type: string
  actorKind: 'guest' | 'agent' | 'staff' | 'contractor' | 'system' | 'external' | 'device'
  caseId?: string
  ticketId?: string
  questionId?: string
  unitId?: string
  buildingId?: string
  reservationKey?: string
  contractorKey?: string
  staffKey?: string
  category?: string
  team?: Team
  scopeLevel?: ScopeLevel
  priority?: TicketPriority
  /** Closed vocabulary values only (outcomes, reasons, statuses, model names). */
  labels: Record<string, string>
  /** Durations in seconds, amounts in minor units, counts, confidences. */
  numbers: Record<string, number>
}

export type MediaAudience = 'guest' | 'staff' | 'contractor' | 'provider'

export interface GuestAccess {
  reservationId: ReservationId
  expiresAt: IsoTime
}

/** Guest links, staff sessions and signed media links. Tokens are random or HMAC-signed, never guessable. */
export interface TokenService {
  /** A link token for one reservation. Expires shortly after check-out. Stored hashed. */
  issueGuestToken(reservationId: ReservationId): { token: string; expiresAt: IsoTime }
  verifyGuestToken(token: string): GuestAccess | undefined
  issueStaffSession(staffId: StaffId): { sessionId: string; expiresAt: IsoTime }
  /**
   * sessionRef: an opaque id of this one session, derived on the server (never the cookie value, never supplied
   * by a client) and stable for the session's lifetime. Several people can sign in with the shared passcode and
   * get the same staffId; what must belong to one of them (a call, a claim) is bound to the sessionRef. Optional
   * until every token service sets it.
   */
  verifyStaffSession(sessionId: string): { staffId: StaffId; sessionRef?: string } | undefined
  /** Whether the session with this sessionRef is still valid (not expired, not signed out). */
  hasActiveStaffSession?(sessionRef: string): boolean
  revokeStaffSession(sessionId: string): void
  /** Returns a query string ("exp=...&aud=...&sig=...") that authorises one media item for a limited time. */
  signMediaAccess(mediaId: MediaId, audience: MediaAudience, ttlSeconds: number): string
  verifyMediaAccess(mediaId: MediaId, query: Record<string, string | undefined>): { audience: MediaAudience } | undefined
  /** Constant-time comparison of the back-office passcode. */
  checkStaffPasscode(passcode: string): boolean
}

export interface RateLimiter {
  /** Takes one unit from the bucket identified by key. */
  take(key: string, cost?: number): { ok: boolean; retryAfterSeconds?: number }
}

export interface UploadValidator {
  /** Checks size limits and the real file type by content (magic bytes), not by the declared type. */
  validate(input: { bytes: Uint8Array; declaredMime: string; kind: 'photo' | 'video' | 'audio' }):
    | { ok: true; mime: string }
    | { ok: false; reason: 'too_large' | 'type_not_allowed' | 'type_mismatch' | 'empty' }
}

/** Structured logger that never writes message bodies, tokens, phone numbers or secrets. */
export interface Logger {
  info(message: string, fields?: Record<string, string | number | boolean | undefined>): void
  warn(message: string, fields?: Record<string, string | number | boolean | undefined>): void
  error(message: string, fields?: Record<string, string | number | boolean | undefined>): void
}
