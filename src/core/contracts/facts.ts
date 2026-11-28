import type { EventId, IsoTime, MediaId } from './ids'
import type { NormalizedBox } from './common'

export type FactValue = string | number | boolean | string[] | null

/**
 * Where a fact comes from.
 * - inferred: a model read it out of text, speech, a picture or a video. Not yet confirmed by anyone.
 * - guest_confirmed: the guest confirmed it (plan card, direct yes/no answer).
 * - contractor_reported: a registered contractor reported it.
 * - staff_stated: the back office said so.
 * - system: looked up in reference data or stored knowledge.
 */
export type FactProvenance = 'inferred' | 'guest_confirmed' | 'contractor_reported' | 'staff_stated' | 'system'

export interface FactAssertion {
  /** Namespaced key, e.g. "hot_water.status" or "tap.drips_after_closing". */
  key: string
  /** null (or blank text) means "could not tell": the fact counts as unknown in conditions and in missingFacts. */
  value: FactValue
  provenance: FactProvenance
  /** 0..1, only meaningful for inferred facts. */
  confidence?: number
  at: IsoTime
  sourceEventId?: EventId
}

/** Current facts of a case: the latest assertion per key. */
export type FactSet = Record<string, FactAssertion>

/** Fact keys the engine itself understands, independent of any playbook. */
export const RESERVED_FACTS = {
  /** text: the guest's own description when no playbook matched yet. ask_guest with this key means "what is wrong?". */
  problem: 'case.problem',
  /** boolean: the guest explicitly asks for money back or a discount. */
  requestsCompensation: 'guest.requests_compensation',
  /** 'guest_present' | 'entry_consented': how a craftsman gets in. Set from the plan card answer. */
  accessMode: 'access.mode',
  /** ISO time: start of the window in which the guest is at home or entry is allowed. */
  accessFrom: 'access.window_from',
  /** ISO time: end of that window. */
  accessTo: 'access.window_to',
  /** number: nights affected by the problem so far (input for compensation). */
  nightsAffected: 'problem.nights_affected',
} as const

/** Tickets and money decisions may only build on facts with one of these provenances. */
export const CONFIRMED_PROVENANCES: readonly FactProvenance[] = [
  'guest_confirmed',
  'contractor_reported',
  'staff_stated',
  'system',
]

export function isConfirmed(assertion: FactAssertion | undefined): boolean {
  return assertion !== undefined && CONFIRMED_PROVENANCES.includes(assertion.provenance)
}

export type MediaKind = 'photo' | 'video' | 'audio'
/** 'work_proof': a craftsman's picture or narrated video of the finished work. */
export type MediaPurpose = 'cleanliness' | 'damage' | 'device_error' | 'general' | 'work_proof'
export type MediaOrigin = 'guest' | 'contractor' | 'reference' | 'live_session' | 'derived'

/**
 * Result of looking at guest media, compared with reference pictures where available.
 * - significant: clearly not as it should be, someone has to act.
 * - minor: a small deviation.
 * - normal: matches the expected state (possibly normal wear that is also visible in the reference).
 * - unclear: cannot tell; a closer look or a live session is needed.
 * - suspicious: the media does not look like a fresh recording of this apartment; a person decides.
 */
export type MediaVerdict = 'significant' | 'minor' | 'normal' | 'unclear' | 'suspicious'

export interface MediaFinding {
  label: string
  room?: string
  severity: 'hygiene' | 'defect' | 'minor' | 'normal'
  mediaId: MediaId
  /** Position in a video, in seconds. */
  atSeconds?: number
  box?: NormalizedBox
  /** Whether the same thing is visible in the reference pictures. null = no reference to compare with. */
  alsoInReference: boolean | null
  /**
   * The guest's answer to "Ist es das?" for this finding: true confirmed, false rejected, undefined not asked
   * yet. Rejected findings never become evidence on a ticket; confirmed ones are preferred.
   */
  confirmedByGuest?: boolean
}
