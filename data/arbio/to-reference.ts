import {
  asId,
  type Address,
  type Building,
  type BuildingId,
  type CheckInStep,
  type Contractor,
  type ContractorId,
  type Guest,
  type GuestId,
  type IsoTime,
  type Reservation,
  type ReservationId,
  type SecretName,
  type SeedSecret,
  type StaffId,
  type Team,
  type Unit,
  type UnitAttributeValue,
  type UnitId,
  type WeeklyHours,
} from '@core/contracts'
import { heatingNotices } from './heating-notices'
import { parseAvailability, type ParsedAvailability } from './availability'
import { accessCodesOfReservation, allReservations, teamOf, type ResolvedReservation } from './indexes'
import type { ArbioPack } from './load'
import { buildingsOfProperty, resolveBuilding, unitsOfBuilding, type ResolvedUnit } from './resolve'
import type { ChannelName, LifecycleState, RawBuilding, RawCheckInStep, RawNamedText, RawPerson } from './schema'
import { slugify } from './util'

/**
 * Maps single records of the pack into the reference types of our contract (buildings, units, guests,
 * reservations, contractors). snapshot.ts puts them together into the ReferenceSnapshot.
 *
 * Secrets never end up in these records: the wifi password stays in unitSecrets, codes are collected in
 * secrets.ts, and every free text that is mapped (notes of buildings, check-in steps, attribute texts) goes
 * through a scrub function that replaces secret values. The unit's own notes, check-in hints and FAQs are
 * not mapped, because they are free text in which codes occur (the notes of Lindenhof Studio 11 contain a
 * key box code).
 */

// ---------------------------------------------------------------------------------------------------
// Ids and small conversions
// ---------------------------------------------------------------------------------------------------

/** One guest per reservation: "rsv-3eeb36b503f1" -> "gst-3eeb36b503f1". The pack has no guest ids. */
export function guestIdOf(reservationResourceId: string): GuestId {
  return asId<GuestId>(`gst-${reservationResourceId.replace(/^rsv-/, '')}`)
}

/**
 * "+49 30 23125 986" -> "+493023125986". Undefined for anything that is not a full international number.
 * The pack's numbers are invented and cannot be dialled; they must never be called or messaged.
 */
export function toE164(phone: string | null | undefined): string | undefined {
  if (phone === null || phone === undefined) return undefined
  const compact = phone.replace(/[\s().\-/]/g, '')
  const digits = compact.startsWith('+') ? compact.slice(1) : compact.startsWith('00') ? compact.slice(2) : compact
  return /^[1-9]\d{6,14}$/.test(digits) ? `+${digits}` : undefined
}

const CHANNELS: Readonly<Record<ChannelName, Reservation['channel']>> = {
  bookingcom: 'booking',
  airbnbOfficial: 'airbnb',
  direct: 'direct',
  expedia: 'expedia',
  homeaway: 'vrbo',
}

export function mapChannel(channelName: ChannelName): Reservation['channel'] {
  return CHANNELS[channelName]
}

const STATUSES: Readonly<Record<LifecycleState, Reservation['status']>> = {
  during_stay: 'in_house',
  booked: 'upcoming',
  confirmed: 'upcoming',
  pre_checkin: 'upcoming',
  post_checkout: 'checked_out',
  completed: 'checked_out',
  cancelled: 'cancelled',
  expired: 'cancelled',
  no_show: 'cancelled',
}

export function mapLifecycleState(lifecycleState: LifecycleState): Reservation['status'] {
  return STATUSES[lifecycleState]
}

/** Euros with cents as decimals -> cents. */
function toMinorUnits(amount: number): number {
  return Math.round(amount * 100)
}

// ---------------------------------------------------------------------------------------------------
// Buildings
// ---------------------------------------------------------------------------------------------------

/**
 * The buildings of the pack have no name of their own. A property with one building lends it its name
 * ("Kanalblick"). Where a property has several, the first part of locationInBuilding that all units of the
 * building share tells them apart: "Lindenhof (Front building)", "Lindenhof (Back building)". Without
 * such a common part the building's idReference is used. This naming is ours, not the pack's.
 */
export function buildingName(pack: ArbioPack, building: RawBuilding): string {
  const { property } = resolveBuilding(pack, building.resourceId)
  if (buildingsOfProperty(pack, property.resourceId).length <= 1) return property.profile.name
  const firstParts = unitsOfBuilding(pack, building.resourceId).map((unit) => (unit.profile.locationInBuilding ?? '').split(',')[0]?.trim() ?? '')
  const first = firstParts[0]
  const label = first !== undefined && first !== '' && firstParts.every((part) => part === first) ? first : building.idReference
  return `${property.profile.name} (${label})`
}

/**
 * A building of our contract: address inherited from the property, the city's zone, German as the
 * operating language (every team of the pack works in German), the property it belongs to and the city's
 * name as the pack writes it ("Berlin", "Wien"). scrub removes secret values from the internal notes.
 */
export function toBuilding(pack: ArbioPack, building: RawBuilding, scrub: (text: string) => string = (text) => text): Building {
  const { property, city, timezone } = resolveBuilding(pack, building.resourceId)
  const source = building.profile.address ?? property.profile.address
  const address: Address = {
    street: `${source.street} ${source.houseNumber}`.trim(),
    postalCode: source.zipCode,
    city: source.city,
    country: source.country,
  }
  const notes = [building.operationalInfo.notes, property.operationalInfo.notes].filter((note): note is string => typeof note === 'string' && note.trim() !== '')
  const mapped: Building = {
    id: asId<BuildingId>(building.resourceId),
    name: buildingName(pack, building),
    address,
    timezone,
    operatingLanguage: 'de',
    propertyId: property.resourceId,
    propertyName: property.profile.name,
    city: city.city,
  }
  const notices = heatingNotices(pack, property, address.street, mapped.name, buildingsOfProperty(pack, property.resourceId).length > 1, timezone)
  if (notices.length) mapped.heatingNotices = notices
  // Internal notes of the building and of its property. They name owners and building managers.
  if (notes.length > 0) mapped.notes = scrub(notes.join('\n'))
  return mapped
}

// ---------------------------------------------------------------------------------------------------
// Unit attributes
// ---------------------------------------------------------------------------------------------------

function joinNamed(items: readonly RawNamedText[] | undefined | null): string | undefined {
  if (items === undefined || items === null || items.length === 0) return undefined
  return items.map((item) => `${item.name}: ${item.description}`).join(' | ')
}

/**
 * Heuristic. 'building': the heating text says it belongs to the building or is district heating, so a
 * failure concerns every flat of the house. 'unit': the flat has its own gas boiler or electric heaters.
 * Undefined when the text says neither.
 */
export function heatingScope(heating: string | null | undefined): 'building' | 'unit' | undefined {
  if (heating === null || heating === undefined) return undefined
  if (/\bof the building\b|\bdistrict heating\b/i.test(heating)) return 'building'
  if (/\bgas boiler\b|\bgastherme\b|\bnight storage\b/i.test(heating)) return 'unit'
  return undefined
}

/**
 * Heuristic. 'building': the boiler text says the hot water is the building's. 'unit': a boiler is
 * described for the flat itself. Undefined when the unit has no boiler text.
 */
export function hotWaterScope(boiler: string | null | undefined): 'building' | 'unit' | undefined {
  if (boiler === null || boiler === undefined || boiler.trim() === '') return undefined
  return /\bof the building\b/i.test(boiler) ? 'building' : 'unit'
}

/** The step that opens the apartment itself: the last primary step on the way in. */
function apartmentStep(steps: readonly { value: RawCheckInStep }[]): RawCheckInStep | undefined {
  let last: RawCheckInStep | undefined
  for (const step of steps) {
    if (step.value.lock.classification === 'primary') last = step.value
  }
  return last
}

/**
 * Everything the pack knows about a unit as dotted keys. A key is only present when the pack has a value.
 * Never contains a secret: no wifi password, no door or key box code, and none of the free-text notes.
 *
 *   listing.reference, listing.unit_number, listing.type          the unit's ids and kind
 *   location.in_building, location.floor, location.view, location.area_sqm
 *   layout.bedrooms, layout.bathrooms, layout.balconies, layout.beds, layout.rooms
 *   occupancy.max, occupancy.max_children, occupancy.max_infants
 *   pets.max, pets.allowed
 *   stay.min_nights, stay.max_nights
 *   checkout.time, checkout.instructions                          inherited from the property's house rules
 *   heating.description, boiler.description, water.description, electrical.description
 *   heating.scope, hot_water.scope                                heuristics, see heatingScope and hotWaterScope
 *   fusebox.location                                              electrical text without its "Fuse box " prefix
 *   water.main_valve_location                                     water text without its "Main water valve " prefix
 *   wifi.ssid, wifi.instructions, router.location
 *   trash.location, trash.instructions, trash.collection_schedule, trash.separation
 *   laundry.description, storage.description
 *   parking.description, parking.instructions, parking.spaces, parking.included
 *   elevator.available, elevator.instructions                     inherited from the building
 *   safety.fire, safety.first_aid                                 inherited from the property's house rules
 *   lock.type, lock.subtype, lock.provider, lock.key_storage, lock.battery_powered, lock.backup.key_storage
 *   fees.<slug>.amount_eur, fees.<slug>.type                      fees of the property and of the unit
 *   equipment.<slug>.status, .kind, .availability, .brand, .model, .location, .note, .instructions
 *
 * equipment.<slug>.note is statusNote followed by notes (the pack never fills both for one item).
 */
export function unitAttributes(resolved: ResolvedUnit): Record<string, UnitAttributeValue> {
  const attributes: Record<string, UnitAttributeValue> = {}
  const put = (key: string, value: UnitAttributeValue | null | undefined): void => {
    if (value === null || value === undefined) return
    if (typeof value === 'string' && value.trim() === '') return
    attributes[key] = typeof value === 'string' ? value.trim() : value
  }
  const { unit } = resolved
  const profile = unit.profile

  put('listing.reference', unit.idReference)
  put('listing.unit_number', profile.unitNumber)
  put('listing.type', profile.unitType)

  put('location.in_building', profile.locationInBuilding)
  put('location.floor', profile.floor)
  put('location.view', profile.viewType)
  put('location.area_sqm', profile.area)

  put('layout.bedrooms', unit.bedrooms)
  put('layout.bathrooms', unit.bathrooms)
  put('layout.balconies', unit.balconies)
  put('layout.beds', profile.beds.map((bed) => `${bed.name}: ${bed.type} ${bed.size.width}x${bed.size.length}`).join(' | '))
  put('layout.rooms', profile.rooms.map((room) => room.name).join(', '))

  put('occupancy.max', unit.maxOccupancy)
  put('occupancy.max_children', unit.maxChildrenAllowed)
  put('occupancy.max_infants', unit.maxInfantsAllowed)
  put('pets.max', unit.maxPetsAllowed)
  put('pets.allowed', unit.maxPetsAllowed > 0)
  put('stay.min_nights', unit.minNights)
  put('stay.max_nights', unit.maxNights)

  const houseRules = resolved.houseRules?.value
  put('checkout.time', houseRules?.checkOutTime)
  put('checkout.instructions', joinNamed(houseRules?.checkOutInstructions))
  put('safety.fire', joinNamed(houseRules?.fireSafetyInstructions))
  put('safety.first_aid', joinNamed(houseRules?.firstAidInstructions))

  const technical = profile.technical
  put('heating.description', technical.heating)
  put('heating.scope', heatingScope(technical.heating))
  put('boiler.description', technical.boiler)
  put('hot_water.scope', hotWaterScope(technical.boiler))
  put('water.description', technical.water)
  put('water.main_valve_location', /^main water valve\s+(.+)$/i.exec(technical.water ?? '')?.[1])
  put('electrical.description', technical.electrical)
  put('fusebox.location', /^fuse box\s+(.+)$/i.exec(technical.electrical ?? '')?.[1])

  // The password is a SeedSecret (see unitSecrets) and must not appear here.
  const wifi = resolved.wifi?.value
  put('wifi.ssid', wifi?.ssid)
  put('wifi.instructions', wifi?.instructions)
  put('router.location', wifi?.routerLocation)

  const garbage = houseRules?.garbageDisposal
  put('trash.location', profile.facilities.trash)
  put('trash.instructions', joinNamed(garbage?.trashLocationInstructions))
  put('trash.collection_schedule', garbage?.collectionSchedule)
  put('trash.separation', garbage?.wasteSeparationInfo)
  put('laundry.description', profile.facilities.laundry)
  put('storage.description', profile.facilities.storage)

  const parking = resolved.parking?.value
  put('parking.description', profile.facilities.parking)
  put('parking.instructions', parking?.instructions)
  put('parking.spaces', parking?.numberOfSpaces)
  put('parking.included', parking?.parkingIncluded)

  const elevator = resolved.elevator?.value
  put('elevator.available', elevator?.available)
  put('elevator.instructions', elevator?.instructions)

  // The way in, without any code.
  const door = apartmentStep(resolved.checkInSteps)
  if (door !== undefined) {
    put('lock.type', door.lock.type)
    put('lock.subtype', door.lock.subtype)
    put('lock.provider', door.lock.provider)
    put('lock.key_storage', door.lock.storageType)
    // README: "Only vendor_b runs on batteries."
    if (door.lock.type === 'smart_lock' && door.lock.provider !== null) put('lock.battery_powered', door.lock.provider === 'vendor_b')
  }
  const backup = resolved.checkInSteps.find((step) => step.value.lock.classification === 'backup')?.value
  put('lock.backup.key_storage', backup?.lock.storageType ?? (backup === undefined ? undefined : backup.lock.type))

  for (const fee of resolved.fees) {
    const slug = slugify(fee.value.name)
    if (slug === '') continue
    put(`fees.${slug}.amount_eur`, fee.value.amount)
    put(`fees.${slug}.type`, fee.value.type)
  }

  const used = new Map<string, number>()
  for (const item of unit.equipmentAndAmenities) {
    const base = slugify(item.name)
    if (base === '') continue
    const count = (used.get(base) ?? 0) + 1
    used.set(base, count)
    const key = `equipment.${count === 1 ? base : `${base}_${count}`}`
    put(`${key}.status`, item.status)
    put(`${key}.kind`, item.type)
    put(`${key}.availability`, item.availabilityType)
    put(`${key}.brand`, item.brand)
    put(`${key}.model`, item.model)
    put(`${key}.location`, item.location)
    put(`${key}.note`, [item.statusNote, item.notes].filter((note): note is string => typeof note === 'string' && note.trim() !== '').join(' '))
    put(`${key}.instructions`, joinNamed(item.instructions))
    if (item.suppressed) put(`${key}.suppressed`, true)
  }

  return attributes
}

// ---------------------------------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------------------------------

/**
 * The wifi password of a unit (profile.wifiDetails.password). Every other secret of the pack (personal
 * door codes, shared building codes, key box, pickup and backup codes) is collected in secrets.ts, because
 * it needs more than the unit: access codes, messages, notes and e-mails.
 */
export function unitSecrets(resolved: ResolvedUnit): SeedSecret[] {
  const unitId = asId<UnitId>(resolved.unit.resourceId)
  const password = resolved.wifi?.value.password
  return password !== undefined && password !== '' ? [{ unitId, name: 'wifi_password', value: password }] : []
}

/**
 * The personal door code of a reservation: what the check-in message calls "your personal code for all
 * doors". The contract's SeedSecret is per unit and cannot hold it, so it lives in this type of our own.
 */
export interface ReservationDoorCode {
  reservationId: ReservationId
  unitId: UnitId
  /** The secret. Never log, store in events or pass to a model. */
  code: string
  validFrom: IsoTime
  validUntil: IsoTime
  /** The locks the code opens, in the order of the way in. */
  lockDeviceIds: string[]
  /** expired, active or scheduled, as the pack states it for the snapshot. */
  status: string
}

/**
 * One entry per reservation and distinct code. In the pack every reservation has the same code on all its
 * locks, so there is one entry per reservation; should a reservation ever carry different codes on
 * different locks, it gets one entry per code.
 */
export function reservationDoorCodes(pack: ArbioPack): ReservationDoorCode[] {
  const out: ReservationDoorCode[] = []
  for (const stay of allReservations(pack)) {
    const byCode = new Map<string, ReservationDoorCode>()
    for (const entry of accessCodesOfReservation(pack, stay.reservation.resourceId)) {
      const key = `${entry.accessCode.code}|${entry.validFrom}|${entry.validUntil}|${entry.accessCode.status}`
      const existing = byCode.get(key)
      if (existing !== undefined) {
        existing.lockDeviceIds.push(entry.device.resourceId)
        continue
      }
      byCode.set(key, {
        reservationId: asId<ReservationId>(stay.reservation.resourceId),
        unitId: asId<UnitId>(stay.reservation.unitResourceId),
        code: entry.accessCode.code,
        validFrom: entry.validFrom,
        validUntil: entry.validUntil,
        lockDeviceIds: [entry.device.resourceId],
        status: entry.accessCode.status,
      })
    }
    out.push(...byCode.values())
  }
  return out
}

// ---------------------------------------------------------------------------------------------------
// Contractors and staff
// ---------------------------------------------------------------------------------------------------

/**
 * Skills are read from the description of a person with these patterns (the description is free text:
 * "Heating and plumbing, Berlin. Our main technician for gas boilers."). Cleaners and cleaning partners
 * always have "cleaning". A description that matches nothing yields no skill.
 */
export const SKILL_PATTERNS: readonly (readonly [skill: string, pattern: RegExp])[] = [
  ['heating', /\bheating\b/i],
  ['plumbing', /\bplumb(?:ing|er)\b/i],
  ['gas_boiler', /\bgas boilers?\b/i],
  ['electrical', /\belectric(?:al|ian)?\b/i],
  ['appliances', /\bappliances?\b/i],
  ['pest_control', /\bpest control\b/i],
  ['bed_bugs', /\bbed ?bugs?\b/i],
  ['cleaning', /\bclean(?:ing|er|ers)\b/i],
]

export function skillsFromDescription(description: string | null | undefined): string[] {
  if (description === null || description === undefined) return []
  return SKILL_PATTERNS.filter(([, pattern]) => pattern.test(description)).map(([skill]) => skill)
}

/** A contractor as the contract wants it, with what the contract has no field for. */
export interface ArbioContractorProfile {
  contractor: Contractor
  person: RawPerson
  kind: ContractorKind
  /** The cleaning partner a cleaner works for, or the team of a staff member. Cleaners have no contact of their own. */
  partner?: RawPerson
  company?: string
  city?: string
  languages: string[]
  /** The availability text as written and how it was read into working hours. */
  availability: ParsedAvailability
  emails: string[]
  /** Phone numbers as written in the pack. Invented numbers: never call or message them. */
  phones: string[]
}

/** The kinds of people of the pack who receive jobs. */
export type ContractorKind = 'technician' | 'cleaner' | 'cleaning_partner' | 'staff'

/** An employee with what the contract's staff entry has no field for. */
export interface ArbioStaffProfile {
  staffId: StaffId
  person: RawPerson
  /** The internal team (guest_comm_de_at, property_management_de, ...). */
  team?: RawPerson
  /** The description, e.g. "Field Ops Berlin, on site". */
  role?: string
  city?: string
  languages: string[]
  /** As written, e.g. "On call Sat 28.11. and Sun 29.11. Has a car and the spare keys box." */
  availabilityText?: string
  emails: string[]
  phones: string[]
}

export interface SeedReferenceOptions {
  /**
   * Value of Contractor.contact.verified. Default false: the pack's numbers are invented and nobody has
   * confirmed a messenger address. Set it when real demo numbers are put in place of them.
   */
  contractorContactsVerified?: boolean
}

/** Arbio's team names (people.json Team entries) in our vocabulary (common.ts, Team). */
const TEAM_BY_ARBIO_NAME: Readonly<Record<string, Team>> = {
  guest_comm_de_at: 'guest_comms',
  property_management_de: 'local_ops',
  property_management_at: 'local_ops',
  guest_experience: 'guest_experience',
  central_ops: 'central_ops',
  finops: 'finance',
}

/** Our team for an internal team of the pack; cleaning partners are 'cleaning'. Undefined for anything else. */
export function teamOfArbioTeam(pack: ArbioPack, team: RawPerson): Team | undefined {
  if (team.type !== 'Team') return undefined
  return TEAM_BY_ARBIO_NAME[team.name] ?? (isCleaningPartner(pack, team) ? 'cleaning' : undefined)
}

/** Property Management employees who go to the flats themselves ("Field Ops Berlin, on site"). */
const FIELD_STAFF = /\bfield ops\b|\bon site\b/i

function contactValues(person: RawPerson, type: string): string[] {
  return person.contacts.filter((contact) => contact.type === type).map((contact) => contact.value)
}

function isCleaningPartner(pack: ArbioPack, person: RawPerson): boolean {
  return person.type === 'Team' && pack.people.some((member) => member.parent === person._id && member.type === 'Cleaner')
}

function contractorKindOf(pack: ArbioPack, person: RawPerson): ContractorKind | undefined {
  if (person.type === 'Technician') return 'technician'
  if (person.type === 'Cleaner') return 'cleaner'
  if (isCleaningPartner(pack, person)) return 'cleaning_partner'
  if (person.type !== 'Employee' || !FIELD_STAFF.test(person.description ?? '')) return undefined
  const team = teamOf(pack, person)
  return team !== undefined && teamOfArbioTeam(pack, team) === 'local_ops' ? 'staff' : undefined
}

const TEAM_OF_KIND: Readonly<Record<ContractorKind, Team>> = {
  technician: 'maintenance',
  cleaner: 'cleaning',
  cleaning_partner: 'cleaning',
  staff: 'local_ops',
}

/** "call out 180 EUR" -> 18000 cents. */
const CALL_OUT_FEE = /\bcall[- ]?out\s+(\d+(?:[.,]\d{1,2})?)\s*(?:EUR|€)/i

/**
 * What the availability text says about work outside the regular hours: an emergency or on-call clause
 * ("Weekend emergency service with surcharge (call out 180 EUR plus hours)", "On call Sat 28.11. and
 * Sun 29.11.") makes the contractor available after hours; a call-out fee is read where the text names one.
 */
export function afterHoursOf(availability: ParsedAvailability): Contractor['afterHours'] {
  if (availability.onCall.length === 0) return undefined
  const note = availability.onCall.join('; ')
  const fee = CALL_OUT_FEE.exec(note)?.[1]
  const afterHours: NonNullable<Contractor['afterHours']> = { available: true, note }
  if (fee !== undefined) afterHours.callOutFee = { amountMinor: toMinorUnits(Number(fee.replace(',', '.'))), currency: 'EUR' }
  return afterHours
}

/** The buildings in the city a person works in ("Berlin", "Wien"), or 'all' when the person names no city. */
function serviceBuildings(pack: ArbioPack, cityName: string | undefined): BuildingId[] | 'all' {
  if (cityName === undefined) return 'all'
  const wanted = cityName.trim().toLowerCase()
  return pack.buildings
    .filter((building) => resolveBuilding(pack, building.resourceId).city.city.toLowerCase() === wanted)
    .map((building) => asId<BuildingId>(building.resourceId))
}

/** Field staff have no trade in their description; what they do on site is ours to name. */
const STAFF_SKILLS: readonly string[] = ['site_visit', 'key_handover']

/**
 * Technicians, cleaners, cleaning partners and Property Management field staff as contractors.
 * - team: 'maintenance' for technicians, 'cleaning' for cleaners and partners, 'local_ops' for field staff.
 * - external: true for technicians (README: "Technicians are external companies"), false otherwise.
 * - serviceBuildingIds: the buildings of the city in attributes.city. That a Berlin company serves all
 *   Berlin buildings and no Vienna building is our reading; the pack does not say which houses it serves.
 * - workingHours: parsed from the availability text (see availability.ts). A cleaner who names days but no
 *   times gets the hours of the cleaning partner, field staff the hours of their team ("Mon to Fri" of
 *   Field Ops Vienna is 08:00 to 18:00 of Property Management Austria). availabilityText keeps the text.
 * - afterHours: see afterHoursOf.
 * - contact: the first phone number in E.164. Cleaners have no contact in the pack; their address is the
 *   empty string, which no incoming message can match.
 */
export function contractorProfiles(pack: ArbioPack, options: SeedReferenceOptions = {}): ArbioContractorProfile[] {
  const verified = options.contractorContactsVerified === true
  const partnerHours = new Map<string, WeeklyHours>()
  for (const person of pack.people) {
    if (isCleaningPartner(pack, person)) partnerHours.set(person._id, parseAvailability(person.attributes.availability).hours)
  }

  const profiles: ArbioContractorProfile[] = []
  for (const person of pack.people) {
    const kind = contractorKindOf(pack, person)
    if (kind === undefined) continue
    const partner = kind === 'cleaner' || kind === 'staff' ? teamOf(pack, person) : undefined
    // Days named without times take the hours of the cleaning partner or of the employee's own team.
    const fallback = partner === undefined ? undefined : kind === 'cleaner' ? partnerHours.get(partner._id) : parseAvailability(partner.attributes.availability).hours
    const availability = parseAvailability(person.attributes.availability, fallback)
    const phones = contactValues(person, 'phone')
    const skills = kind === 'staff' ? [...STAFF_SKILLS] : skillsFromDescription(person.description)
    if ((kind === 'cleaner' || kind === 'cleaning_partner') && !skills.includes('cleaning')) skills.push('cleaning')

    const contractor: Contractor = {
      id: asId<ContractorId>(person._id),
      name: person.name,
      team: TEAM_OF_KIND[kind],
      skills,
      serviceBuildingIds: serviceBuildings(pack, person.attributes.city),
      contact: { channel: 'web', addressE164: phones.map(toE164).find((phone) => phone !== undefined) ?? '', verified },
      workingHours: availability.hours,
      external: kind === 'technician',
      kind,
    }
    const afterHours = afterHoursOf(availability)
    if (afterHours !== undefined) contractor.afterHours = afterHours
    if (availability.text !== '') contractor.availabilityText = availability.text

    const profile: ArbioContractorProfile = {
      contractor,
      person,
      kind,
      languages: [...(person.attributes.languages ?? [])],
      availability,
      emails: contactValues(person, 'email'),
      phones,
    }
    if (partner !== undefined) profile.partner = partner
    if (person.attributes.company !== undefined) profile.company = person.attributes.company
    if (person.attributes.city !== undefined) profile.city = person.attributes.city
    profiles.push(profile)
  }
  return profiles
}

/** The employees of people.json with their team, languages, availability text and contacts. */
export function staffProfiles(pack: ArbioPack): ArbioStaffProfile[] {
  return pack.people
    .filter((person) => person.type === 'Employee')
    .map((person) => {
      const profile: ArbioStaffProfile = {
        staffId: asId<StaffId>(person._id),
        person,
        languages: [...(person.attributes.languages ?? [])],
        emails: contactValues(person, 'email'),
        phones: contactValues(person, 'phone'),
      }
      const team = teamOf(pack, person)
      if (team !== undefined) profile.team = team
      if (person.description !== null) profile.role = person.description
      if (person.attributes.city !== undefined) profile.city = person.attributes.city
      if (person.attributes.availability !== undefined) profile.availabilityText = person.attributes.availability
      return profile
    })
}

// ---------------------------------------------------------------------------------------------------
// Units, guests, reservations
// ---------------------------------------------------------------------------------------------------

function joinTexts(parts: readonly (string | null | undefined)[]): string {
  return parts
    .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
    .map((part) => part.trim())
    .join(' ')
}

/**
 * The way in, layer by layer, as the guest walks it. instructions joins the step's description, the
 * instructions of its access methods and its additional info; scrub removes any secret value.
 */
export function checkInStepsOf(resolved: ResolvedUnit, scrub: (text: string) => string): CheckInStep[] {
  return resolved.checkInSteps.map((step) => {
    const layer: CheckInStep['layer'] = step.layer === 'property' ? 'property' : step.layer === 'building' ? 'building' : 'unit'
    const raw = step.value
    const mapped: CheckInStep = {
      order: raw.order,
      layer,
      title: scrub(raw.name),
      instructions: scrub(joinTexts([raw.description, ...raw.accessMethods.map((method) => method.instructions), raw.additionalInfo, raw.lock.additionalInfo])),
    }
    if (raw.lock.smartLockResourceId !== null) mapped.deviceId = raw.lock.smartLockResourceId
    return mapped
  })
}

/** What the listing promises: name, occupancy, bedrooms, pets and the house rules guests rely on. */
export function listingOf(resolved: ResolvedUnit): NonNullable<Unit['listing']> {
  const { unit } = resolved
  const rules = resolved.houseRules?.value
  const parts: string[] = []
  if (rules !== undefined) {
    parts.push(`Check-out until ${rules.checkOutTime}.`)
    for (const item of rules.checkOutInstructions) parts.push(`${item.name}: ${item.description}`)
  }
  parts.push(unit.maxPetsAllowed > 0 ? `Pets: up to ${unit.maxPetsAllowed}.` : 'Pets: not allowed.')
  parts.push(`Maximum ${unit.maxOccupancy} guests.`)
  return { name: unit.profile.name, maxOccupancy: unit.maxOccupancy, bedrooms: unit.bedrooms, maxPets: unit.maxPetsAllowed, houseRules: parts.join(' ') }
}

export function toUnit(resolved: ResolvedUnit, secretNames: readonly SecretName[], scrub: (text: string) => string = (text) => text): Unit {
  const attributes: Record<string, UnitAttributeValue> = {}
  for (const [key, value] of Object.entries(unitAttributes(resolved))) attributes[key] = typeof value === 'string' ? scrub(value) : value
  const listing = listingOf(resolved)
  if (listing.houseRules !== undefined) listing.houseRules = scrub(listing.houseRules)
  return {
    id: asId<UnitId>(resolved.unit.resourceId),
    buildingId: asId<BuildingId>(resolved.building.resourceId),
    label: resolved.unit.profile.name,
    floor: String(resolved.unit.profile.floor),
    attributes,
    secrets: [...new Set(secretNames)],
    // The pack has no pictures of the apartments.
    referenceMedia: [],
    checkInSteps: checkInStepsOf(resolved, scrub),
    listing,
  }
}

export function toGuest(stay: ResolvedReservation): Guest {
  const source = stay.reservation.guest
  const guest: Guest = {
    id: guestIdOf(stay.reservation.resourceId),
    displayName: source.fullName,
    language: source.preferredLanguage,
  }
  const phone = toE164(source.phone)
  if (phone !== undefined) guest.phoneE164 = phone
  if (source.email !== null && source.email !== '') guest.email = source.email
  return guest
}

export function toReservation(stay: ResolvedReservation): Reservation {
  const source = stay.reservation
  const { composition, trip } = source.guest
  const mapped: Reservation = {
    id: asId<ReservationId>(source.resourceId),
    unitId: asId<UnitId>(source.unitResourceId),
    guestId: guestIdOf(source.resourceId),
    checkIn: stay.checkIn,
    checkOut: stay.checkOut,
    channel: mapChannel(source.channelName),
    status: mapLifecycleState(source.lifecycleState),
    guestCount: composition.numberOfGuests,
    nights: stay.nights,
    totalPrice: { amountMinor: toMinorUnits(source.totalPrice), currency: source.pricing.currency },
    party: { adults: composition.adults, children: composition.children, infants: composition.infants, pets: composition.pets },
    nightlyRate: { amountMinor: toMinorUnits(source.pricing.nightlyRate), currency: source.pricing.currency },
    lifecycleState: source.lifecycleState,
    paymentState: source.paymentState,
  }
  if (trip.purposeOfTravel !== null && trip.purposeOfTravel.trim() !== '') mapped.travelPurpose = trip.purposeOfTravel
  return mapped
}
