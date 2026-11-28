import type {
  Building,
  BuildingId,
  Contractor,
  ContractorId,
  Directory,
  Guest,
  GuestId,
  IsoTime,
  Reservation,
  ReservationId,
  SeedReference,
  Team,
  Unit,
  UnitId,
} from '@core/contracts'
import { normalizeE164 } from './phones'

/** A reservation with its times parsed once, so that lookups compare numbers. */
interface Stay {
  reservation: Reservation
  checkInMs: number
  checkOutMs: number
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value)) deepFreeze(child)
  return value
}

/** The first entry wins when the source lists an id twice, in the lookup as well as in the listing. */
function indexById<Id extends string, T extends { id: Id }>(items: readonly T[]): { byId: Map<Id, T>; all: T[] } {
  const byId = new Map<Id, T>()
  for (const item of items) {
    if (!byId.has(item.id)) byId.set(item.id, item)
  }
  return { byId, all: [...byId.values()] }
}

function groupBy<Key, T>(items: readonly T[], keyOf: (item: T) => Key): Map<Key, T[]> {
  const groups = new Map<Key, T[]>()
  for (const item of items) {
    const group = groups.get(keyOf(item))
    if (group) group.push(item)
    else groups.set(keyOf(item), [item])
  }
  return groups
}

/** Unparseable times sort last and never satisfy a comparison. */
function byCheckIn(a: Stay, b: Stay): number {
  const left = Number.isNaN(a.checkInMs) ? Infinity : a.checkInMs
  const right = Number.isNaN(b.checkInMs) ? Infinity : b.checkInMs
  return left === right ? 0 : left < right ? -1 : 1
}

function staysByUnit(reservations: readonly Reservation[]): Map<UnitId, Stay[]> {
  const stays = reservations.map((reservation) => ({
    reservation,
    checkInMs: Date.parse(reservation.checkIn),
    checkOutMs: Date.parse(reservation.checkOut),
  }))
  const groups = groupBy(stays, (stay) => stay.reservation.unitId)
  // Array.prototype.sort is stable: reservations with the same check-in keep their source order.
  for (const group of groups.values()) group.sort(byCheckIn)
  return groups
}

function normalizeSkill(skill: string): string {
  return skill.trim().toLowerCase().replace(/[\s-]+/g, '_')
}

function serves(contractor: Contractor, buildingId: BuildingId): boolean {
  return contractor.serviceBuildingIds === 'all' || contractor.serviceBuildingIds.includes(buildingId)
}

function contractorsByAddress(contractors: readonly Contractor[]): Map<string, Contractor> {
  const byAddress = new Map<string, Contractor>()
  for (const contractor of contractors) {
    const address = normalizeE164(contractor.contact.addressE164)
    if (address !== undefined && !byAddress.has(address)) byAddress.set(address, contractor)
  }
  return byAddress
}

/**
 * Builds the read-only view of the reference data.
 *
 * The directory works on its own frozen copy: later changes to the given reference do not show through,
 * and the objects it hands out cannot be changed (an attempt throws in strict mode). Lists are returned as
 * fresh arrays, so callers may sort or filter them freely. Secret values are not copied; the directory only
 * knows which secrets exist for a unit.
 */
export function createDirectory(reference: SeedReference): Directory {
  const snapshot = deepFreeze(
    structuredClone({
      buildings: reference.buildings,
      units: reference.units,
      guests: reference.guests,
      reservations: reference.reservations,
      contractors: reference.contractors,
    }),
  )
  const buildings = indexById<BuildingId, Building>(snapshot.buildings)
  const units = indexById<UnitId, Unit>(snapshot.units)
  const guests = indexById<GuestId, Guest>(snapshot.guests)
  const reservations = indexById<ReservationId, Reservation>(snapshot.reservations)
  const contractors = indexById<ContractorId, Contractor>(snapshot.contractors)

  const unitsByBuilding = groupBy(units.all, (unit) => unit.buildingId)
  const stays = staysByUnit(reservations.all)
  const byAddress = contractorsByAddress(contractors.all)
  const skills = new Map(contractors.all.map((contractor) => [contractor.id, new Set(contractor.skills.map(normalizeSkill))]))

  const activeStays = (unitId: UnitId): Stay[] =>
    (stays.get(unitId) ?? []).filter((stay) => stay.reservation.status !== 'cancelled')

  return {
    getReservation: (id) => reservations.byId.get(id),
    getGuest: (id) => guests.byId.get(id),
    getUnit: (id) => units.byId.get(id),
    getBuilding: (id) => buildings.byId.get(id),
    getContractor: (id) => contractors.byId.get(id),

    /** In the order of the source data. */
    listBuildings: () => [...buildings.all],
    listUnitsInBuilding: (id) => [...(unitsByBuilding.get(id) ?? [])],
    listReservations: () => [...reservations.all],

    /** Every reservation of the unit, cancelled ones included, by check-in time. */
    listReservationsForUnit: (unitId) => (stays.get(unitId) ?? []).map((stay) => stay.reservation),

    nextCheckIn(unitId: UnitId, after: IsoTime): Reservation | undefined {
      const afterMs = Date.parse(after)
      return activeStays(unitId).find((stay) => stay.checkInMs > afterMs)?.reservation
    },

    previousCheckOut(unitId: UnitId, before: IsoTime): Reservation | undefined {
      const beforeMs = Date.parse(before)
      let latest: Stay | undefined
      for (const stay of activeStays(unitId)) {
        if (stay.checkOutMs <= beforeMs && (latest === undefined || stay.checkOutMs >= latest.checkOutMs)) latest = stay
      }
      return latest?.reservation
    },

    /**
     * In the order of the source data. A skill matches regardless of case and of spaces, hyphens or
     * underscores between words; a blank skill does not filter.
     */
    listContractors(filter: { team?: Team; buildingId?: BuildingId; skill?: string } = {}): Contractor[] {
      const { team, buildingId } = filter
      const skill = filter.skill === undefined ? '' : normalizeSkill(filter.skill)
      return contractors.all.filter(
        (contractor) =>
          (team === undefined || contractor.team === team) &&
          (buildingId === undefined || serves(contractor, buildingId)) &&
          (skill === '' || skills.get(contractor.id)?.has(skill) === true),
      )
    },

    /**
     * Compares canonical E.164 forms, so spaces, separators, a leading 00 and a missing plus sign do not
     * matter. If several contractors share an address, the first one in the source data is returned.
     */
    findContractorByAddress(addressE164: string): Contractor | undefined {
      if (typeof addressE164 !== 'string') return undefined
      const address = normalizeE164(addressE164)
      return address === undefined ? undefined : byAddress.get(address)
    },
  }
}

/** A directory whose data can be replaced while the system runs. */
export interface ReloadableDirectory extends Directory {
  /** Points the directory at new reference data. Entries handed out before stay as they were. */
  reload(reference: SeedReference): void
}

/**
 * A Directory that every module can keep for the life of the process although the reference data behind
 * it is replaced: the demo reset rebuilds the seed for the current time, and replayed bookings add
 * reservations. Between two reloads it behaves exactly like createDirectory.
 */
export function createReloadableDirectory(reference: SeedReference): ReloadableDirectory {
  let current = createDirectory(reference)
  return {
    getReservation: (id) => current.getReservation(id),
    getGuest: (id) => current.getGuest(id),
    getUnit: (id) => current.getUnit(id),
    getBuilding: (id) => current.getBuilding(id),
    getContractor: (id) => current.getContractor(id),
    listBuildings: () => current.listBuildings(),
    listUnitsInBuilding: (id) => current.listUnitsInBuilding(id),
    listReservations: () => current.listReservations(),
    listReservationsForUnit: (unitId) => current.listReservationsForUnit(unitId),
    nextCheckIn: (unitId, after) => current.nextCheckIn(unitId, after),
    previousCheckOut: (unitId, before) => current.previousCheckOut(unitId, before),
    listContractors: (filter) => current.listContractors(filter),
    findContractorByAddress: (addressE164) => current.findContractorByAddress(addressE164),
    reload(next: SeedReference): void {
      current = createDirectory(next)
    },
  }
}
