import type { BuildingId, ContractorId, GuestId, IsoTime, MediaId, ReservationId, UnitId } from './ids'
import type { LanguageTag, Money, Team } from './common'
import type { SecretName } from './security'

/**
 * Reference data: what the company already knows (apartments, reservations, crews). In production this is
 * the company's own database; here it is loaded from data/seed through a mapping layer, so that the
 * company's mock data can replace the seed without touching the engine.
 */

export interface Address {
  street: string
  postalCode: string
  city: string
  country: string
}

export interface Building {
  id: BuildingId
  name: string
  address: Address
  /** IANA time zone, e.g. "Europe/Berlin". */
  timezone: string
  /** Language in which tickets and job messages for this building are written, e.g. "de". */
  operatingLanguage: LanguageTag
  notes?: string
}

export type UnitAttributeValue = string | number | boolean

export interface ReferenceMedia {
  mediaId: MediaId
  room: string
  takenAt: IsoTime
  source: 'cleaning' | 'listing' | 'inspection'
}

export interface Unit {
  id: UnitId
  buildingId: BuildingId
  label: string
  floor?: string
  /**
   * What is known about the apartment, as dotted keys: "lock.type", "heating.type", "router.location",
   * "fusebox.location", "water.main_valve_location", "bathroom.tap.model", "boiler.model", ...
   * A missing key is meaningful: the agent asks the back office once and the answer is stored as knowledge.
   */
  attributes: Record<string, UnitAttributeValue>
  /** Names of the secrets that exist for this unit. Values are only reachable through a SecretResolver. */
  secrets: SecretName[]
  /** Pictures of the apartment in its expected state, e.g. taken after the last cleaning. */
  referenceMedia: ReferenceMedia[]
}

/** Personal data. Never leaves the server towards model, search or analytics providers. */
export interface Guest {
  id: GuestId
  displayName: string
  phoneE164?: string
  email?: string
  language: LanguageTag
}

export interface Reservation {
  id: ReservationId
  unitId: UnitId
  guestId: GuestId
  checkIn: IsoTime
  checkOut: IsoTime
  channel: 'booking' | 'airbnb' | 'direct' | 'other'
  status: 'upcoming' | 'in_house' | 'checked_out' | 'cancelled'
  guestCount: number
  nights: number
  totalPrice: Money
}

/** Local opening hours per weekday (0 = Sunday), times as "HH:mm" in the building's time zone. */
export type WeeklyHours = Partial<Record<0 | 1 | 2 | 3 | 4 | 5 | 6, { from: string; to: string }[]>>

export interface Contractor {
  id: ContractorId
  name: string
  team: Team
  skills: string[]
  serviceBuildingIds: BuildingId[] | 'all'
  contact: { channel: 'whatsapp'; addressE164: string; verified: boolean }
  workingHours: WeeklyHours
  /** True for an outside firm that is only engaged with back-office approval. */
  external: boolean
}

/** Read-only, synchronous view of the reference data (an in-memory snapshot). */
export interface Directory {
  getReservation(id: ReservationId): Reservation | undefined
  getGuest(id: GuestId): Guest | undefined
  getUnit(id: UnitId): Unit | undefined
  getBuilding(id: BuildingId): Building | undefined
  listBuildings(): Building[]
  listUnitsInBuilding(id: BuildingId): Unit[]
  listReservations(): Reservation[]
  listReservationsForUnit(unitId: UnitId): Reservation[]
  /** First non-cancelled reservation in this unit whose check-in is after the given time. */
  nextCheckIn(unitId: UnitId, after: IsoTime): Reservation | undefined
  /** Last non-cancelled reservation in this unit whose check-out is at or before the given time. */
  previousCheckOut(unitId: UnitId, before: IsoTime): Reservation | undefined
  listContractors(filter?: { team?: Team; buildingId?: BuildingId; skill?: string }): Contractor[]
  getContractor(id: ContractorId): Contractor | undefined
  /** Maps an incoming messenger address to a registered contractor. Unknown senders return undefined. */
  findContractorByAddress(addressE164: string): Contractor | undefined
}
