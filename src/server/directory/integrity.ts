import type { Reservation, SeedReference, WeeklyHours } from '@core/contracts'
import { normalizeE164 } from './phones'

/**
 * One inconsistency in a set of reference data. subject and detail contain ids and field names only, never
 * names, phone numbers or secret values, so issues can be logged.
 */
export interface ReferenceIssue {
  code:
    | 'duplicate_id'
    | 'unknown_reference'
    | 'invalid_stay'
    | 'overlapping_stays'
    | 'secret_mismatch'
    | 'invalid_contact'
    | 'invalid_hours'
  /** The entry the issue was found on, e.g. "reservation res_1". */
  subject: string
  detail: string
}

const CLOCK_TIME = /^([01]\d|2[0-3]):[0-5]\d$/
const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const

function duplicateIds(kind: string, items: readonly { id: string }[]): ReferenceIssue[] {
  const seen = new Set<string>()
  const issues: ReferenceIssue[] = []
  for (const { id } of items) {
    if (seen.has(id)) issues.push({ code: 'duplicate_id', subject: `${kind} ${id}`, detail: 'id is used more than once' })
    seen.add(id)
  }
  return issues
}

function unknown(subject: string, field: string, id: string): ReferenceIssue {
  return { code: 'unknown_reference', subject, detail: `${field} ${id} does not exist` }
}

function referenceIssues(reference: SeedReference): ReferenceIssue[] {
  const buildingIds = new Set<string>(reference.buildings.map((building) => building.id))
  const unitIds = new Set<string>(reference.units.map((unit) => unit.id))
  const guestIds = new Set<string>(reference.guests.map((guest) => guest.id))
  const issues: ReferenceIssue[] = []
  for (const unit of reference.units) {
    if (!buildingIds.has(unit.buildingId)) issues.push(unknown(`unit ${unit.id}`, 'building', unit.buildingId))
  }
  for (const reservation of reference.reservations) {
    const subject = `reservation ${reservation.id}`
    if (!unitIds.has(reservation.unitId)) issues.push(unknown(subject, 'unit', reservation.unitId))
    if (!guestIds.has(reservation.guestId)) issues.push(unknown(subject, 'guest', reservation.guestId))
  }
  for (const contractor of reference.contractors) {
    if (contractor.serviceBuildingIds === 'all') continue
    for (const buildingId of contractor.serviceBuildingIds) {
      if (!buildingIds.has(buildingId)) issues.push(unknown(`contractor ${contractor.id}`, 'building', buildingId))
    }
  }
  for (const secret of reference.secrets) {
    if (!unitIds.has(secret.unitId)) issues.push(unknown(`secret ${secret.name}`, 'unit', secret.unitId))
  }
  return issues
}

function stayIssues(reservation: Reservation): ReferenceIssue[] {
  const subject = `reservation ${reservation.id}`
  const checkIn = Date.parse(reservation.checkIn)
  const checkOut = Date.parse(reservation.checkOut)
  const issues: ReferenceIssue[] = []
  if (Number.isNaN(checkIn) || Number.isNaN(checkOut)) issues.push({ code: 'invalid_stay', subject, detail: 'check-in or check-out is not a time' })
  else if (checkIn >= checkOut) issues.push({ code: 'invalid_stay', subject, detail: 'check-out is not after check-in' })
  if (!Number.isInteger(reservation.nights) || reservation.nights < 1) issues.push({ code: 'invalid_stay', subject, detail: 'nights is not a positive whole number' })
  if (!Number.isInteger(reservation.guestCount) || reservation.guestCount < 1) issues.push({ code: 'invalid_stay', subject, detail: 'guestCount is not a positive whole number' })
  if (!Number.isInteger(reservation.totalPrice.amountMinor) || reservation.totalPrice.amountMinor < 0) issues.push({ code: 'invalid_stay', subject, detail: 'totalPrice is not a whole, non-negative amount in minor units' })
  return issues
}

/** Two reservations that are not cancelled must not occupy the same unit at the same time. */
function overlapIssues(reservations: readonly Reservation[]): ReferenceIssue[] {
  const active = reservations
    .filter((reservation) => reservation.status !== 'cancelled')
    .map((reservation) => ({ reservation, from: Date.parse(reservation.checkIn), to: Date.parse(reservation.checkOut) }))
  const issues: ReferenceIssue[] = []
  active.forEach((first, index) => {
    for (const second of active.slice(index + 1)) {
      const sameUnit = first.reservation.unitId === second.reservation.unitId
      if (sameUnit && first.from < second.to && second.from < first.to) {
        issues.push({
          code: 'overlapping_stays',
          subject: `reservation ${first.reservation.id}`,
          detail: `overlaps reservation ${second.reservation.id} in unit ${first.reservation.unitId}`,
        })
      }
    }
  })
  return issues
}

/** The secret names listed on a unit and the secret values supplied for it must describe the same set. */
function secretIssues(reference: SeedReference): ReferenceIssue[] {
  const supplied = new Set(reference.secrets.map((secret) => `${secret.unitId}/${secret.name}`))
  const listed = new Set(reference.units.flatMap((unit) => unit.secrets.map((name) => `${unit.id}/${name}`)))
  const issues: ReferenceIssue[] = []
  for (const key of listed) {
    if (!supplied.has(key)) issues.push({ code: 'secret_mismatch', subject: `secret ${key}`, detail: 'listed on the unit but no value is supplied' })
  }
  for (const key of supplied) {
    if (!listed.has(key)) issues.push({ code: 'secret_mismatch', subject: `secret ${key}`, detail: 'a value is supplied but the unit does not list it' })
  }
  // A unit may hold several values of one name (personal codes per reservation and device, a code that
  // changes at a given time); the same name, owner, device and validity twice is a mistake.
  const distinct = new Set(reference.secrets.map((secret) => [secret.unitId, secret.name, secret.reservationId ?? '', secret.deviceId ?? '', secret.validFrom ?? '', secret.validUntil ?? ''].join('|')))
  if (distinct.size !== reference.secrets.length) issues.push({ code: 'secret_mismatch', subject: 'secrets', detail: 'a secret is supplied more than once for the same unit, reservation, device and validity' })
  return issues
}

function hoursAreValid(hours: WeeklyHours): boolean {
  return WEEKDAYS.every((day) =>
    (hours[day] ?? []).every((slot) => CLOCK_TIME.test(slot.from) && CLOCK_TIME.test(slot.to) && slot.from < slot.to),
  )
}

function contractorIssues(reference: SeedReference): ReferenceIssue[] {
  const issues: ReferenceIssue[] = []
  const addresses = new Set<string>()
  for (const contractor of reference.contractors) {
    const subject = `contractor ${contractor.id}`
    const address = normalizeE164(contractor.contact.addressE164)
    if (address === undefined) issues.push({ code: 'invalid_contact', subject, detail: 'address is not an E.164 number' })
    else if (addresses.has(address)) issues.push({ code: 'invalid_contact', subject, detail: 'address is shared with another contractor, replies cannot be told apart' })
    else addresses.add(address)
    if (!hoursAreValid(contractor.workingHours)) issues.push({ code: 'invalid_hours', subject, detail: 'working hours must be "HH:mm" slots with from before to' })
  }
  return issues
}

/**
 * Lists what is inconsistent in a set of reference data: ids used twice, references that do not resolve,
 * impossible stays, double bookings, secrets without a value and contractor contacts that cannot be used.
 * An empty list means the data is consistent. Meant for the seed tests and for checking the company's own
 * data at start-up; createDirectory itself tolerates all of these.
 */
export function findReferenceIssues(reference: SeedReference): ReferenceIssue[] {
  return [
    ...duplicateIds('building', reference.buildings),
    ...duplicateIds('unit', reference.units),
    ...duplicateIds('guest', reference.guests),
    ...duplicateIds('reservation', reference.reservations),
    ...duplicateIds('contractor', reference.contractors),
    ...duplicateIds('staff', reference.staff),
    ...referenceIssues(reference),
    ...reference.reservations.flatMap(stayIssues),
    ...overlapIssues(reference.reservations),
    ...secretIssues(reference),
    ...contractorIssues(reference),
  ]
}
