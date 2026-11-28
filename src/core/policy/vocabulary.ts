import { CASE_CATEGORIES } from '@core/contracts'
import type { CaseCategory, SystemActionType, Team, TicketPriority, VerificationPurpose } from '@core/contracts'

/** Closed vocabularies of the contract as runtime lists, for the schema and for checks on unvalidated input. */

export const SYSTEM_ACTIONS = [
  'resend_access_code',
  'share_wifi_credentials',
  'grant_late_checkout',
  'grant_early_checkin',
  'send_unit_info',
] as const satisfies readonly SystemActionType[]

export const VERIFICATION_PURPOSES = [
  'reveal_access_secret',
  'accept_compensation',
  'entry_consent',
  'change_reservation',
] as const satisfies readonly VerificationPurpose[]

export const TEAMS = [
  'maintenance',
  'cleaning',
  'local_ops',
  'guest_comms',
  'guest_experience',
  'central_ops',
  'finance',
] as const satisfies readonly Team[]

export const TICKET_PRIORITIES = ['emergency', 'high', 'normal', 'low'] as const satisfies readonly TicketPriority[]

/** Fails to compile when the contract gains a value that the lists above do not know yet. */
export type NothingMissing<Missing extends never> = Missing
type AllSystemActionsListed = NothingMissing<Exclude<SystemActionType, (typeof SYSTEM_ACTIONS)[number]>>
type AllVerificationPurposesListed = NothingMissing<Exclude<VerificationPurpose, (typeof VERIFICATION_PURPOSES)[number]>>
type AllTeamsListed = NothingMissing<Exclude<Team, (typeof TEAMS)[number]>>
type AllPrioritiesListed = NothingMissing<Exclude<TicketPriority, (typeof TICKET_PRIORITIES)[number]>>
export type VocabularyComplete = [AllSystemActionsListed, AllVerificationPurposesListed, AllTeamsListed, AllPrioritiesListed]

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && values.some((known) => known === value)
}

export function isTeam(value: unknown): value is Team {
  return isOneOf(TEAMS, value)
}

export function isVerificationPurpose(value: unknown): value is VerificationPurpose {
  return isOneOf(VERIFICATION_PURPOSES, value)
}

export function isCaseCategory(value: unknown): value is CaseCategory {
  return isOneOf(CASE_CATEGORIES, value)
}

/**
 * The team named in the rules. Rules that did not go through parseRules may name something else: then the
 * evaluation fails, and the gate answers deny instead of sending an approval to a team nobody reads.
 */
export function teamFromRules(value: unknown): Team {
  if (isTeam(value)) return value
  throw new TypeError('the rules name no known team')
}
