import type { BuildingId, IsoTime, ReservationId, UnitId } from './ids.ts'

/** BCP-47 language tag, e.g. "de" or "en". */
export type LanguageTag = string

/** Text in several languages. "en" is always present and is the fallback. A translation that is present is never blank. */
export interface LocalizedText {
  en: string
  de?: string
  [language: string]: string | undefined
}

/** A confirmed remedy for a failed service covered by the booking. */
export type ReplacementRemedy = 'accommodation' | 'parking' | 'cleaning'

/** Money in minor units (cents). Never use floating point amounts. */
export interface Money {
  amountMinor: number
  currency: 'EUR'
}

export interface TimeWindow {
  from: IsoTime
  to: IsoTime
}

/**
 * Teams in our vocabulary, mapped to Arbio's (data/arbio-pack/README.md, "Who is who"):
 * - guest_comms: Guest Communication (guest_comm_de_at). Answers guests and stays responsible for the guest.
 * - local_ops: Property Management (property_management_de, property_management_at). The local team on the
 *   ground: owners, technicians, cleaning partners, visits. Owners talk only to this team.
 * - guest_experience: Guest Experience. Compensation above the limits, refunds, reviews, escalated guests.
 * - central_ops: Central Ops. Calendar, availability, relocations, channel listings.
 * - finance: FinOps. Payments, deposits, very large compensation together with senior people.
 * - maintenance: technicians (external companies) who do repairs.
 * - cleaning: cleaning partners (CleanCrew Berlin, Sauber & Co Wien) and their cleaners.
 * Work goes to a team, never to a person ("Hand over to a team, not a person").
 */
export type Team = 'maintenance' | 'cleaning' | 'local_ops' | 'guest_comms' | 'guest_experience' | 'central_ops' | 'finance'

/**
 * Ticket priority. Shown to people in Arbio's words (HOW_WE_WORK.md, "How fast"): emergency = "urgent"
 * (at once), high (within 2 hours), normal = "medium" (the same working day), low (within 24 hours).
 */
export type TicketPriority = 'emergency' | 'high' | 'normal' | 'low'

/** Closed vocabulary of situation categories, shared by playbooks, policies, fixtures and test cases. */
export const CASE_CATEGORIES = [
  'heating',
  'hot_water',
  'tap',
  'water_leak',
  'electricity',
  'appliance',
  'wifi',
  'access',
  'cleanliness',
  'missing_item',
  'item_request',
  'late_checkout',
  'early_checkin',
  'stay_extension',
  'parking',
  'luggage_storage',
  'pets',
  'noise',
  'mould',
  'pests',
  'smoke_detector',
  'double_booking',
  'compensation_claim',
  'payment',
  'arrival_info',
  'gas_or_fire',
  'other',
] as const

export type CaseCategory = (typeof CASE_CATEGORIES)[number]

/**
 * What a ticket belongs to. A reservation-scoped ticket ends with the stay. A unit-scoped ticket survives
 * the guest. A building-scoped ticket covers several units.
 */
export type Scope =
  | { level: 'reservation'; reservationId: ReservationId; unitId: UnitId; buildingId: BuildingId }
  | { level: 'unit'; unitId: UnitId; buildingId: BuildingId }
  | { level: 'building'; buildingId: BuildingId }

export type ScopeLevel = Scope['level']

/** Where a piece of back-office knowledge applies. The most specific matching entry wins. */
export type KnowledgeScope =
  | { level: 'unit'; unitId: UnitId; buildingId: BuildingId }
  | { level: 'building'; buildingId: BuildingId }
  | { level: 'global' }

/** Rectangle relative to an image or video frame. All values 0..1, origin top-left. */
export interface NormalizedBox {
  x: number
  y: number
  w: number
  h: number
}

/** Which model produced something. Recorded on every model-derived event for the audit trail. */
export interface ModelRef {
  provider: string
  model: string
}

export function assertNever(value: never, context = 'unexpected value'): never {
  throw new Error(`${context}: ${JSON.stringify(value)}`)
}
