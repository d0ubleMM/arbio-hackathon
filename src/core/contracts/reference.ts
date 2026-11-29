import type { BuildingId, ContractorId, GuestId, IsoTime, MediaId, ReservationId, UnitId } from './ids'
import type { LanguageTag, Money, Team } from './common'
import type { SecretName } from './security'
import type { EventEnvelope } from './events'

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

export interface HeatingNotice {
  id: string
  received: IsoTime
  start: IsoTime
  end: IsoTime
}

export interface Building {
  id: BuildingId
  name: string
  address: Address
  /** IANA time zone, e.g. "Europe/Berlin". */
  timezone: string
  /** Language in which tickets and job messages for this building are written, e.g. "de". */
  operatingLanguage: LanguageTag
  /** The property (estate) the building belongs to, e.g. "Lindenhof". Owners and building management sit there. */
  heatingNotices?: HeatingNotice[]
  propertyId?: string
  propertyName?: string
  city?: string
  notes?: string
}

export type UnitAttributeValue = string | number | boolean

export interface ReferenceMedia {
  /** A staff-curated clean baseline cleared for model comparison. Before-work documentation is separate. */
  cleaningComparisonApproved?: true
  /** Curated label identifying the surface in a reference photo. */
  subject?: string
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
  /** How a guest gets in, layer by layer (property gate, house door, apartment door), in order. */
  checkInSteps?: CheckInStep[]
  /** What the listing promises and allows: guests rely on it. */
  listing?: { name: string; maxOccupancy?: number; bedrooms?: number; maxPets?: number; houseRules?: string }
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
  /** Set to false on withdrawal of proactive service contact for this stay. */
  serviceContactAllowed?: boolean
  id: ReservationId
  unitId: UnitId
  guestId: GuestId
  checkIn: IsoTime
  checkOut: IsoTime
  channel: 'booking' | 'airbnb' | 'expedia' | 'vrbo' | 'direct' | 'other'
  status: 'upcoming' | 'in_house' | 'checked_out' | 'cancelled'
  guestCount: number
  nights: number
  totalPrice: Money
  /** Who is in the party. Small children change how urgent a cold flat is. */
  party?: { adults: number; children: number; infants: number; pets: number }
  nightlyRate?: Money
  /** The company's own states, kept as they are: lifecycle (booked, during_stay, ...) and payment (paid, ...). */
  lifecycleState?: string
  paymentState?: string
  /** "business" or "leisure" where the booking says so. Guests who work from the flat need wifi more. */
  travelPurpose?: string
}

/** Local opening hours per weekday (0 = Sunday), times as "HH:mm" in the building's time zone. */
export type WeeklyHours = Partial<Record<0 | 1 | 2 | 3 | 4 | 5 | 6, { from: string; to: string }[]>>

export interface Contractor {
  id: ContractorId
  name: string
  team: Team
  skills: string[]
  serviceBuildingIds: BuildingId[] | 'all'
  contact: { channel: 'web' | 'whatsapp'; addressE164: string; verified: boolean }
  workingHours: WeeklyHours
  /**
   * True for a firm outside the regular roster that is only engaged with back-office approval. Arbio's regular
   * technicians are external companies too, but they are on the roster, so external stays false for them.
   */
  external: boolean
  kind?: 'technician' | 'cleaning_partner' | 'cleaner' | 'staff' | 'building_management'
  /** Outside working hours, e.g. "weekend emergency service with surcharge (call out 180 EUR plus hours)". */
  afterHours?: { available: boolean; callOutFee?: Money; note?: string }
  /** Availability as the company wrote it, for staff views. */
  availabilityText?: string
}

/** Who someone other than the guest is, in Arbio's terms (people.json types and README "Who is who"). */
export type PartyRole =
  | 'team'
  | 'staff'
  | 'technician'
  | 'cleaning_partner'
  | 'cleaner'
  | 'owner'
  | 'building_management'
  | 'guest'
  | 'system'
  | 'other'

export interface Party {
  /** people.json _id where the pack has one, otherwise a stable slug. */
  id: string
  name: string
  role: PartyRole
  /** For teams and staff: the team in our vocabulary. */
  team?: Team
  description?: string
  languages: string[]
  city?: string
  /** Availability as the company wrote it. */
  availabilityText?: string
  /** Where this party is responsible, e.g. the owner of a property. */
  scope?: { level: 'city' | 'property' | 'building' | 'unit'; id: string }[]
  /** Set if this party also receives jobs as a contractor. */
  contractorId?: ContractorId
}

/** A note written by colleagues (knowledge.json). Not a rulebook: some are out of date, some disagree. */
export interface KnowledgeArticle {
  id: string
  title: string
  bodyMarkdown: string
  tags: string[]
  status: string
  /** The company allows its automatic replies to use this entry. */
  aiEligible: boolean
  updatedAt: IsoTime
  authorPartyId?: string
  /** Where it applies. An entry linked to a property or a city applies to all their units unless excluded. */
  links: { level: 'city' | 'property' | 'building' | 'unit'; id: string; mode: 'include' | 'exclude' }[]
}

/** A message of a guest conversation from before the system took it over (from the channel manager). */
export interface HistoryMessage {
  at: IsoTime
  from: 'guest' | 'automation' | 'staff'
  /** Name of the colleague, or "Auto-reply" / "Arbio (automatic message)". */
  sentBy?: string
  text: string
  /** airbnb, bookingcom, expedia, email, whatsapp, ... */
  channel: string
  attachments: string[]
}

/** A job in the company's cleaning and repair plan (cleaning_and_repairs.json). */
export interface PlannedJob {
  id: string
  unitId: UnitId
  reservationId?: ReservationId
  department: 'housekeeping' | 'maintenance'
  name: string
  status: 'not_started' | 'in_progress' | 'finished' | 'cancelled'
  scheduledAt?: IsoTime
  finishedAt?: IsoTime
  assignees: string[]
  notes?: string
}

/** A lock or pin pad on the guest's way in. Codes are secrets and never part of this record. */
export interface LockDevice {
  id: string
  name: string
  provider: string
  kind: string
  /** Units whose way in uses this device (gate, house door, apartment door). */
  unitIds: UnitId[]
  /** Percent; undefined for devices without a battery. */
  batteryLevel?: number
  status: string
  lastSeenAt?: IsoTime
}

export interface CheckInStep {
  order: number
  layer: 'property' | 'building' | 'unit'
  title: string
  /** Instructions as written, without codes (codes are secrets). */
  instructions: string
  deviceId?: string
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
  listParties(filter?: { role?: PartyRole; city?: string }): Party[]
  /** Case-insensitive match on the name as it appears in messages, e.g. "Haustechnik Kowalczyk". */
  findPartyByName(name: string): Party | undefined
  /** Parties responsible for a unit through its building, property or city (owner, building management). */
  partiesForUnit(unitId: UnitId): Party[]
  /** Knowledge entries that apply to a unit through links to it, its building, property or city. */
  listArticles(unitId: UnitId): KnowledgeArticle[]
  /** The guest conversation before the snapshot, oldest first. Empty if there is none. */
  conversationHistory(reservationId: ReservationId): HistoryMessage[]
  listJobs(filter: { unitId?: UnitId; reservationId?: ReservationId; status?: PlannedJob['status'] }): PlannedJob[]
  getJob(id: string): PlannedJob | undefined
  listLockDevices(unitId: UnitId): LockDevice[]
  getLockDevice(id: string): LockDevice | undefined
  /** The moment the reference data was taken. */
  snapshotAt(): IsoTime
  /** The guest in a dated reference snapshot, when that snapshot predates the case. */
  snapshotGuestAt?(reservationId: ReservationId, at: IsoTime): GuestId | undefined
}

/**
 * The directory as the engine sees it: the reference snapshot, overlaid with what events changed: new or
 * changed reservations (reservation.upserted, stay.changed), the job plan (job.updated) and device state
 * (device.event_received). The engine calls applyEvent for every stored event in order, before reactors run,
 * also while replaying the log at start, so core code always sees the directory as of the event it handles.
 */
export interface LiveDirectory extends Directory {
  applyEvent(event: EventEnvelope): void
  /** Back to the snapshot (demo reset). */
  reset(): void
}
