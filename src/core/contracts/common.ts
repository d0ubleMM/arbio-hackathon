import type { BuildingId, IsoTime, ReservationId, UnitId } from './ids'

/** BCP-47 language tag, e.g. "de" or "en". */
export type LanguageTag = string

/** Text in several languages. "en" is always present and is the fallback. */
export interface LocalizedText {
  en: string
  de?: string
  [language: string]: string | undefined
}

/** Money in minor units (cents). Never use floating point amounts. */
export interface Money {
  amountMinor: number
  currency: 'EUR'
}

export interface TimeWindow {
  from: IsoTime
  to: IsoTime
}

export type Team = 'maintenance' | 'cleaning' | 'local_ops' | 'guest_comms' | 'finance'

export type TicketPriority = 'emergency' | 'high' | 'normal' | 'low'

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
