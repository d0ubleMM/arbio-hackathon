import type { Directory, FactValue, IssueDetected, Reservation, Unit } from '@core/contracts'
import { nightsRemaining } from './context'
import type { ScanContext } from './context'
import { lateCheckoutGranted } from './detect-cleaning'
import { batteryLevel } from './detect-devices'
import { promisedToGuest } from './detect-equipment'
import { ms, sameLocalDay } from './time'

/** A fact the issue stands for, before it becomes a FactAssertion. */
export type IssueFact = [key: string, value: FactValue]

/** The value after "<prefix>:" in the issue's evidence, e.g. "lock:sml-..." -> "sml-...". */
export function evidenceRef(issue: Pick<IssueDetected, 'evidence'>, prefix: string): string | undefined {
  const entry = issue.evidence.find((item) => item.startsWith(`${prefix}:`))
  return entry === undefined ? undefined : entry.slice(prefix.length + 1)
}

/** Appliances whose status the appliance playbook knows as appliance.<kind>_status. */
const RECORDED_APPLIANCES = ['washing_machine', 'dryer', 'dishwasher']
const APPLIANCE_KINDS = ['washing_machine', 'dryer', 'dishwasher', 'oven_or_stove', 'fridge', 'coffee_machine', 'other']

function attribute(unit: Unit, key: string): IssueFact[] {
  const value = unit.attributes[key]
  return value === undefined ? [] : [[key, value]]
}

function timeZone(directory: Directory, unit: Unit): string {
  return directory.getBuilding(unit.buildingId)?.timezone ?? 'Europe/Berlin'
}

function arrivesToday(ctx: ScanContext, reservation: Reservation, unit: Unit): boolean {
  return reservation.status === 'upcoming' && sameLocalDay(ms(reservation.checkIn), ctx.nowMs, timeZone(ctx.directory, unit))
}

function lockFacts(ctx: ScanContext, issue: IssueDetected, reservation: Reservation, unit: Unit): IssueFact[] {
  const deviceId = evidenceRef(issue, 'lock')
  const device = deviceId === undefined ? undefined : ctx.directory.getLockDevice(deviceId)
  const level = device === undefined ? undefined : batteryLevel(ctx.world, device)
  return [
    ['access.lock_battery_low', true],
    ...(level === undefined ? [] : ([['access.lock_battery_percent', level]] as IssueFact[])),
    ['stay.arrives_today', arrivesToday(ctx, reservation, unit)],
    ['stay.arrives_tonight', issue.priority === 'emergency'],
    ...attribute(unit, 'lock.type'),
    ...attribute(unit, 'lock.backup.key_storage'),
  ]
}

function equipmentFacts(ctx: ScanContext, issue: IssueDetected, reservation: Reservation, unit: Unit): IssueFact[] {
  const slug = evidenceRef(issue, 'equipment')
  if (slug === undefined) return []
  const kind = APPLIANCE_KINDS.includes(slug) ? slug : 'other'
  const status = unit.attributes[`equipment.${slug}.status`]
  return [
    ['appliance.kind', kind],
    ...(RECORDED_APPLIANCES.includes(slug) && typeof status === 'string' ? ([[`appliance.${slug}_status`, status]] as IssueFact[]) : []),
    ...(promisedToGuest(ctx, reservation, slug) ? ([['appliance.promised_to_guest', true]] as IssueFact[]) : []),
    ['appliance.broken_item_needed', true],
  ]
}

function cleaningFacts(ctx: ScanContext, issue: IssueDetected, reservation: Reservation, unit: Unit): IssueFact[] {
  const conflict = evidenceRef(issue, 'conflict')
  if (conflict === 'after_next_checkin') return [['cleanliness.cleaning_after_arrival', true]]
  if (issue.category !== 'late_checkout' || !lateCheckoutGranted(ctx, unit, reservation)) return [['cleanliness.cleaning_before_checkout', true]]
  const next = ctx.directory.nextCheckIn(unit.id, reservation.checkOut)
  const sameDay = next !== undefined && sameLocalDay(ms(next.checkIn), ms(reservation.checkOut), timeZone(ctx.directory, unit))
  return [['late_checkout.cleaning_too_early', true], ['stay.same_day_arrival', sameDay], ...attribute(unit, 'checkout.time')]
}

function arrivalFacts(issue: IssueDetected, unit: Unit): IssueFact[] {
  if (issue.category !== 'heating') return []
  return [...attribute(unit, 'heating.scope'), ['heating.building_outage_at_arrival', true]]
}

/**
 * The facts a detected issue stands for, in the keys of the playbook of its category: the battery level, that
 * the arrival is tonight, the overlapping booking, the out-of-order item, the cleaning conflict. Looked up from
 * the directory and the world, so they enter the case with provenance system.
 */
export function issueFacts(ctx: ScanContext, issue: IssueDetected, reservation: Reservation, unit: Unit): IssueFact[] {
  switch (issue.kind) {
    case 'lock_battery_low':
      return lockFacts(ctx, issue, reservation, unit)
    case 'device_offline':
      return [['access.device_offline', true], ['stay.arrives_today', arrivesToday(ctx, reservation, unit)], ...attribute(unit, 'lock.backup.key_storage')]
    case 'access_code_change':
      return [['access.code_changes_during_stay', true]]
    case 'no_backup_access':
      return [['access.no_backup_key', true], ['stay.late_arrival', true], ['stay.arrives_today', arrivesToday(ctx, reservation, unit)]]
    case 'double_booking':
      return [['double_booking.both_paid', true], ['double_booking.found_ahead', true], ['stay.nights_remaining', nightsRemaining(reservation, ctx.nowMs)]]
    case 'equipment_out_of_order':
      return equipmentFacts(ctx, issue, reservation, unit)
    case 'cleaning_conflict':
      return cleaningFacts(ctx, issue, reservation, unit)
    case 'arrival_into_open_problem':
      return arrivalFacts(issue, unit)
    case 'promise_unkept':
      return [['compensation_claim.earlier_promise', true], ...(reservation.status === 'cancelled' ? [] : ([['stay.status', reservation.status]] as IssueFact[]))]
    case 'stale_knowledge':
    case 'other':
      return []
  }
}
