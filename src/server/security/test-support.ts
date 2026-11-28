import { asId } from '@core/contracts'
import type {
  Building,
  BuildingId,
  Clock,
  Directory,
  Guest,
  GuestId,
  IsoTime,
  Logger,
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
export const UNIT = asId<UnitId>('unit_test_11')
export const OTHER_UNIT = asId<UnitId>('unit_test_12')
const BUILDING = asId<BuildingId>('bld_test_1')
const GUEST = asId<GuestId>('guest_test_1')
const OTHER_GUEST = asId<GuestId>('guest_test_2')

export const CHECK_OUT = '2026-11-30T10:00:00.000Z'

export interface TestReference {
  buildings: Building[]
  units: Unit[]
  guests: Guest[]
  reservations: Reservation[]
  secrets: SeedSecret[]
}

function unit(id: UnitId, label: string): Unit {
  return { id, buildingId: BUILDING, label, attributes: {}, secrets: ['door_code', 'wifi_password', 'lockbox_code'], referenceMedia: [] }
}

function reservation(id: ReservationId, unitId: UnitId, guestId: GuestId): Reservation {
  return {
    id,
    unitId,
    guestId,
    checkIn: asId<IsoTime>('2026-11-26T14:00:00.000Z'),
    checkOut: asId<IsoTime>(CHECK_OUT),
    channel: 'direct',
    status: 'in_house',
    guestCount: 2,
    nights: 4,
    totalPrice: { amountMinor: 51600, currency: 'EUR' },
  }
}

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
      },
    ],
    units: [unit(UNIT, 'Amselhof 11'), unit(OTHER_UNIT, 'Amselhof 12')],
    guests: [
      { id: GUEST, displayName: 'Jörg Köhler-Weiß', phoneE164: '+491555550142', email: 'joerg.koehler@guest.example', language: 'de' },
      { id: OTHER_GUEST, displayName: 'Li Wu', language: 'en' },
    ],
    reservations: [reservation(RESERVATION, UNIT, GUEST), reservation(OTHER_RESERVATION, OTHER_UNIT, OTHER_GUEST)],
    secrets: [
      { unitId: UNIT, name: 'door_code', value: '482913' },
      { unitId: UNIT, name: 'wifi_password', value: 'Sommer-Regen-2024' },
      { unitId: UNIT, name: 'lockbox_code', value: '4711' },
      { unitId: OTHER_UNIT, name: 'door_code', value: '905512' },
    ],
  }
}

/** Reads the given reference on every call, so changes to it show through. Only the lookups are real. */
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
    listContractors: () => [],
    getContractor: () => undefined,
    findContractorByAddress: () => undefined,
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
