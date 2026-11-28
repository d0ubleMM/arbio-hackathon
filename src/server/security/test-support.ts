import { asId } from '@core/contracts'
import type {
  Building,
  BuildingId,
  Clock,
  Contractor,
  ContractorId,
  Directory,
  Guest,
  GuestId,
  IsoTime,
  LockDevice,
  Logger,
  Party,
  Reservation,
  ReservationId,
  SeedSecret,
  Unit,
  UnitId,
} from '@core/contracts'

/**
 * Helpers for the tests of this module. Not part of what index.ts exports.
 * Every name, number and code in here is invented (phone range +49 155 5550 1xx, reserved .example domain).
 */

export const RESERVATION = asId<ReservationId>('res_test_1')
export const OTHER_RESERVATION = asId<ReservationId>('res_test_2')
/** An earlier stay in the same unit as RESERVATION. */
export const PAST_RESERVATION = asId<ReservationId>('res_test_0')
export const UNIT = asId<UnitId>('unit_test_11')
export const OTHER_UNIT = asId<UnitId>('unit_test_12')
export const BUILDING = asId<BuildingId>('bld_test_1')
const GUEST = asId<GuestId>('guest_test_1')
const OTHER_GUEST = asId<GuestId>('guest_test_2')
const PAST_GUEST = asId<GuestId>('guest_test_0')
export const GATE = 'lock_test_gate'
export const HOUSE_DOOR = 'lock_test_house'

export const CHECK_IN = '2026-11-26T14:00:00.000Z'
export const CHECK_OUT = '2026-11-30T10:00:00.000Z'

export interface TestReference {
  buildings: Building[]
  units: Unit[]
  guests: Guest[]
  reservations: Reservation[]
  contractors: Contractor[]
  parties: Party[]
  lockDevices: LockDevice[]
  secrets: SeedSecret[]
}

const at = (iso: string): IsoTime => asId<IsoTime>(iso)

function unit(id: UnitId, label: string): Unit {
  return {
    id,
    buildingId: BUILDING,
    label,
    attributes: {},
    secrets: ['door_code', 'wifi_password', 'lockbox_code', 'building_code'],
    referenceMedia: [],
    checkInSteps: [
      { order: 1, layer: 'property', title: 'Gate', instructions: 'Enter your code on the pad.', deviceId: GATE },
      { order: 2, layer: 'building', title: 'House door', instructions: 'Enter the house code.', deviceId: HOUSE_DOOR },
    ],
  }
}

function reservation(id: ReservationId, unitId: UnitId, guestId: GuestId, checkIn: string, checkOut: string): Reservation {
  return {
    id,
    unitId,
    guestId,
    checkIn: at(checkIn),
    checkOut: at(checkOut),
    channel: 'direct',
    status: 'in_house',
    guestCount: 2,
    nights: 4,
    totalPrice: { amountMinor: 51600, currency: 'EUR' },
  }
}

function contractor(id: string, name: string, kind: Contractor['kind']): Contractor {
  return {
    id: asId<ContractorId>(id),
    name,
    team: kind === 'technician' ? 'maintenance' : kind === 'staff' ? 'local_ops' : 'cleaning',
    skills: [],
    serviceBuildingIds: 'all',
    contact: { channel: 'whatsapp', addressE164: '+491555550199', verified: true },
    workingHours: {},
    external: false,
    kind,
  }
}

const party = (id: string, name: string, role: Party['role']): Party => ({ id, name, role, languages: ['de'] })

/** A fresh, mutable copy on every call, so that a test can change the data it works on. */
export function testReference(): TestReference {
  return {
    buildings: [
      {
        id: BUILDING,
        name: 'Amselhof',
        address: { street: 'Amselhofstraße 14', postalCode: '10435', city: 'Berlin', country: 'DE' },
        timezone: 'Europe/Berlin',
        operatingLanguage: 'de',
        propertyId: 'prop_amselhof',
        propertyName: 'Amselhof',
      },
    ],
    units: [unit(UNIT, 'Amselhof 11'), unit(OTHER_UNIT, 'Amselhof 12')],
    guests: [
      { id: GUEST, displayName: 'Jörg Köhler-Weiß', phoneE164: '+491555550142', email: 'joerg.koehler@guest.example', language: 'de' },
      { id: OTHER_GUEST, displayName: 'Li Wu', language: 'en' },
      { id: PAST_GUEST, displayName: 'Mara Lindqvist', language: 'en' },
    ],
    reservations: [
      reservation(RESERVATION, UNIT, GUEST, CHECK_IN, CHECK_OUT),
      reservation(OTHER_RESERVATION, OTHER_UNIT, OTHER_GUEST, CHECK_IN, CHECK_OUT),
      reservation(PAST_RESERVATION, UNIT, PAST_GUEST, '2026-11-20T14:00:00.000Z', '2026-11-24T10:00:00.000Z'),
    ],
    contractors: [
      contractor('c_tech', 'Haustechnik Kowalczyk', 'technician'),
      contractor('c_partner', 'CleanCrew Berlin', 'cleaning_partner'),
      contractor('c_cleaner', 'Olena Shevchenko', 'cleaner'),
      contractor('c_visit', 'Marek Nowak', 'staff'),
    ],
    parties: [
      party('team_gc', 'guest_comm_de_at', 'team'),
      party('p_lena', 'Lena Hartmann', 'staff'),
      party('p_tomas', 'Tomás Ribeiro', 'staff'),
      party('p_olena', 'Olena Shevchenko', 'cleaner'),
      party('p_mirela', 'Mirela Kovač', 'cleaner'),
      party('p_owner', 'Sabine Reiter', 'owner'),
      party('p_owner_company', 'Amselhof Grundbesitz GmbH', 'owner'),
      party('p_tech', 'Haustechnik Kowalczyk', 'technician'),
      party('p_partner', 'CleanCrew Berlin', 'cleaning_partner'),
      party('p_bm', 'Hausverwaltung Petersen', 'building_management'),
      party('p_auto', 'Auto-reply', 'system'),
    ],
    lockDevices: [
      { id: GATE, name: 'Amselhof gate', provider: 'vendor_a', kind: 'pinpad', unitIds: [UNIT, OTHER_UNIT], status: 'online' },
      { id: HOUSE_DOOR, name: 'Amselhof house door', provider: 'vendor_a', kind: 'pinpad', unitIds: [UNIT, OTHER_UNIT], status: 'online' },
    ],
    secrets: [
      { unitId: UNIT, name: 'door_code', value: '482913', reservationId: RESERVATION, validFrom: at(CHECK_IN), validUntil: at(CHECK_OUT) },
      { unitId: UNIT, name: 'door_code', value: '360174', reservationId: PAST_RESERVATION, validFrom: at('2026-11-20T14:00:00.000Z'), validUntil: at('2026-11-24T10:00:00.000Z') },
      { unitId: UNIT, name: 'wifi_password', value: 'Sommer-Regen-2024' },
      { unitId: UNIT, name: 'lockbox_code', value: '4711' },
      { unitId: OTHER_UNIT, name: 'door_code', value: '905512', reservationId: OTHER_RESERVATION },
      // The monthly house code is filed under the other unit only; it opens the door of both.
      { unitId: OTHER_UNIT, name: 'building_code', value: '7395', deviceId: HOUSE_DOOR, validFrom: at('2026-11-01T00:00:00.000Z'), validUntil: at('2026-12-01T00:00:00.000Z') },
      { unitId: OTHER_UNIT, name: 'building_code', value: '8026', deviceId: HOUSE_DOOR, validFrom: at('2026-12-01T00:00:00.000Z'), validUntil: at('2027-01-01T00:00:00.000Z') },
      { unitId: asId<UnitId>('unit_elsewhere'), name: 'backup_code', value: '615243', deviceId: GATE },
    ],
  }
}

const notInTest = (): never => {
  throw new Error('not used by the tests of this module')
}

/** Reads the given reference on every call, so changes to it show through. Only the lookups the module uses are real. */
export function fakeDirectory(reference: TestReference): Directory {
  return {
    getReservation: (id) => reference.reservations.find((entry) => entry.id === id),
    getGuest: (id) => reference.guests.find((entry) => entry.id === id),
    getUnit: (id) => reference.units.find((entry) => entry.id === id),
    getBuilding: (id) => reference.buildings.find((entry) => entry.id === id),
    listBuildings: () => [...reference.buildings],
    listUnitsInBuilding: (id) => reference.units.filter((entry) => entry.buildingId === id),
    listReservations: () => [...reference.reservations],
    listReservationsForUnit: (unitId) => reference.reservations.filter((entry) => entry.unitId === unitId),
    nextCheckIn: () => undefined,
    previousCheckOut: () => undefined,
    listContractors: () => [...reference.contractors],
    getContractor: (id) => reference.contractors.find((entry) => entry.id === id),
    findContractorByAddress: () => undefined,
    listParties: (filter) => reference.parties.filter((entry) => filter?.role === undefined || entry.role === filter.role),
    findPartyByName: (name) => reference.parties.find((entry) => entry.name.toLowerCase() === name.toLowerCase()),
    partiesForUnit: () => [],
    listArticles: () => [],
    conversationHistory: () => [],
    listJobs: () => [],
    getJob: () => undefined,
    listLockDevices: (unitId) => reference.lockDevices.filter((entry) => entry.unitIds.includes(unitId)),
    getLockDevice: (id) => reference.lockDevices.find((entry) => entry.id === id),
    snapshotAt: notInTest,
  }
}

export interface TestClock extends Clock {
  set(iso: string): void
  advance(milliseconds: number): void
}

export function testClock(iso = '2026-11-28T12:00:00.000Z'): TestClock {
  let nowMs = Date.parse(iso)
  return {
    now: () => new Date(nowMs),
    set(next: string): void {
      nowMs = Date.parse(next)
    },
    advance(milliseconds: number): void {
      nowMs += milliseconds
    },
  }
}

export interface LogCall {
  level: 'info' | 'warn' | 'error'
  message: string
  fields: Record<string, string | number | boolean | undefined>
}

export function recordingLogger(): Logger & { calls: LogCall[] } {
  const calls: LogCall[] = []
  return {
    calls,
    info: (message, fields = {}) => void calls.push({ level: 'info', message, fields }),
    warn: (message, fields = {}) => void calls.push({ level: 'warn', message, fields }),
    error: (message, fields = {}) => void calls.push({ level: 'error', message, fields }),
  }
}
