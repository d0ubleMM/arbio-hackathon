import { asId } from '@core/contracts'
import type {
  BuildingId,
  Contractor,
  ContractorId,
  GuestId,
  IsoTime,
  Reservation,
  ReservationId,
  SeedReference,
  StaffId,
  Team,
  UnitId,
} from '@core/contracts'

/** Small hand-written reference data with explicit times, for the tests of this module. */

export const ids = {
  north: asId<BuildingId>('b_north'),
  south: asId<BuildingId>('b_south'),
  flatA: asId<UnitId>('u_a'),
  flatB: asId<UnitId>('u_b'),
  flatC: asId<UnitId>('u_c'),
  plumber: asId<ContractorId>('c_plumber'),
  electrician: asId<ContractorId>('c_electrician'),
  cleanersNorth: asId<ContractorId>('c_clean_north'),
  cleanersSouth: asId<ContractorId>('c_clean_south'),
  emergency: asId<ContractorId>('c_emergency'),
}

export function at(iso: string): IsoTime {
  return iso as IsoTime
}

export function res(id: string): ReservationId {
  return asId<ReservationId>(id)
}

function reservation(id: string, unitId: UnitId, guest: string, checkIn: string, checkOut: string, status: Reservation['status']): Reservation {
  const nights = Math.round((Date.parse(checkOut) - Date.parse(checkIn)) / 86_400_000)
  return {
    id: res(id),
    unitId,
    guestId: asId<GuestId>(guest),
    checkIn: at(checkIn),
    checkOut: at(checkOut),
    channel: 'direct',
    status,
    guestCount: 2,
    nights,
    totalPrice: { amountMinor: nights * 10_000, currency: 'EUR' },
  }
}

function contractor(id: ContractorId, team: Team, skills: string[], serves: Contractor['serviceBuildingIds'], address: string, external = false): Contractor {
  return {
    id,
    name: `Contractor ${id}`,
    team,
    skills,
    serviceBuildingIds: serves,
    contact: { channel: 'whatsapp', addressE164: address, verified: true },
    workingHours: { 1: [{ from: '08:00', to: '16:00' }] },
    external,
  }
}

/**
 * Flat A, in the order of the source data (deliberately not chronological):
 *   r_later            05.12. -> 07.12.  upcoming
 *   r_now              26.11. -> 29.11.  in house (out at 10:00 UTC on the 29th)
 *   r_cancelled_next   29.11. -> 01.12.  cancelled, same check-in as r_next
 *   r_next             29.11. -> 02.12.  upcoming (in at 14:00 UTC on the 29th)
 *   r_cancelled_past   24.11. -> 26.11.  cancelled
 *   r_past             20.11. -> 24.11.  checked out
 * Flat B has no reservations. Flat C has one guest in house.
 */
export function buildTinyReference(): SeedReference {
  return {
    buildings: [
      { id: ids.north, name: 'North House', address: { street: 'Nordweg 1', postalCode: '10115', city: 'Berlin', country: 'DE' }, timezone: 'Europe/Berlin', operatingLanguage: 'de' },
      { id: ids.south, name: 'South House', address: { street: 'Südweg 2', postalCode: '12043', city: 'Berlin', country: 'DE' }, timezone: 'Europe/Berlin', operatingLanguage: 'de' },
    ],
    units: [
      { id: ids.flatA, buildingId: ids.north, label: 'Flat A', floor: '1. OG', attributes: { 'router.location': 'in the hallway' }, secrets: ['door_code', 'wifi_password'], referenceMedia: [] },
      { id: ids.flatB, buildingId: ids.north, label: 'Flat B', attributes: {}, secrets: [], referenceMedia: [] },
      { id: ids.flatC, buildingId: ids.south, label: 'Flat C', attributes: {}, secrets: ['door_code'], referenceMedia: [] },
    ],
    guests: [
      { id: asId<GuestId>('g_1'), displayName: 'Guest One', phoneE164: '+491555550101', language: 'de' },
      { id: asId<GuestId>('g_2'), displayName: 'Guest Two', phoneE164: '+491555550102', email: 'two@guest.example', language: 'en' },
      { id: asId<GuestId>('g_3'), displayName: 'Guest Three', language: 'en' },
      { id: asId<GuestId>('g_4'), displayName: 'Guest Four', phoneE164: '+491555550104', language: 'de' },
    ],
    reservations: [
      reservation('r_later', ids.flatA, 'g_3', '2026-12-05T14:00:00.000Z', '2026-12-07T10:00:00.000Z', 'upcoming'),
      reservation('r_now', ids.flatA, 'g_1', '2026-11-26T14:00:00.000Z', '2026-11-29T10:00:00.000Z', 'in_house'),
      reservation('r_cancelled_next', ids.flatA, 'g_4', '2026-11-29T14:00:00.000Z', '2026-12-01T10:00:00.000Z', 'cancelled'),
      reservation('r_next', ids.flatA, 'g_2', '2026-11-29T14:00:00.000Z', '2026-12-02T10:00:00.000Z', 'upcoming'),
      reservation('r_cancelled_past', ids.flatA, 'g_4', '2026-11-24T14:00:00.000Z', '2026-11-26T10:00:00.000Z', 'cancelled'),
      reservation('r_past', ids.flatA, 'g_4', '2026-11-20T14:00:00.000Z', '2026-11-24T10:00:00.000Z', 'checked_out'),
      reservation('r_south', ids.flatC, 'g_3', '2026-11-27T14:00:00.000Z', '2026-11-30T10:00:00.000Z', 'in_house'),
    ],
    contractors: [
      contractor(ids.plumber, 'maintenance', ['plumbing', 'Drain Cleaning'], 'all', '+491555550151'),
      contractor(ids.electrician, 'maintenance', ['electrical'], [ids.north], '+491555550152'),
      contractor(ids.cleanersNorth, 'cleaning', ['cleaning'], [ids.north], '+491555550153'),
      contractor(ids.cleanersSouth, 'cleaning', ['cleaning', 'deep_cleaning'], [ids.south, ids.north], '+491555550154'),
      contractor(ids.emergency, 'maintenance', ['plumbing', 'electrical'], 'all', '+491555550155', true),
    ],
    secrets: [
      { unitId: ids.flatA, name: 'door_code', value: 'FIXTURE-DOOR-A' },
      { unitId: ids.flatA, name: 'wifi_password', value: 'fixture-wifi-a' },
      { unitId: ids.flatC, name: 'door_code', value: 'FIXTURE-DOOR-C' },
    ],
    staff: [{ id: asId<StaffId>('s_1'), name: 'Staff One' }],
  }
}

/** The entry at an index, for tests that change one entry of the fixture. */
export function nth<T>(items: T[], index: number): T {
  const item = items[index]
  if (item === undefined) throw new Error(`the fixture has no entry at index ${index}`)
  return item
}
