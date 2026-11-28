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

/**
 * A guest arriving into the heating outage of their building (S04#4: Daniel into the front building at 23:40)
 * is affected by it like every guest already there: their flat is on the same central system, so it is cold
 * and not restored. With those facts the guest's case needs the same building work as the others, and the
 * reconciler links it to the open building case instead of leaving it beside it (or next to an unrelated
 * ticket of the flat). Only for a building-level problem and a flat whose heating the building runs.
 */
function arrivalFacts(issue: IssueDetected, unit: Unit): IssueFact[] {
  if (issue.category === 'hot_water' && issue.evidence.some(entry => entry.startsWith('building:')) && unit.attributes['hot_water.scope'] === 'building') {
    return [['hot_water.scope', 'building'], ['hot_water.status', 'none'], ['hot_water.where', 'everywhere'], ['hot_water.restored', false]]
  }
  if (issue.category !== 'heating') return []
  const facts: IssueFact[] = [...attribute(unit, 'heating.scope'), ['heating.building_outage_at_arrival', true]]
  const buildingProblem = issue.evidence.some((entry) => entry.startsWith('building:'))
  if (buildingProblem && unit.attributes['heating.scope'] === 'building') facts.push(['heating.status', 'all_cold'], ['heating.restored', false])
  return facts
}

/** Minutes within which an opened outer door of the same way in shows the guest walking in right now. */
export const AT_DOOR_MINUTES = 15

const LAYER_OF_STEP: Record<'property' | 'building' | 'unit', string> = { property: 'gate', building: 'building_door', unit: 'apartment_door' }

/**
 * The guest is standing at the failing door right now (S02, 23:46: the gate and the house door opened with
 * Daniel's code at 23:41 and 23:44, then the keypad of Studio 11 cannot reach its lock). Read from the way
 * in: the offline device is one step of it, and an earlier step's device opened within AT_DOOR_MINUTES,
 * after the booked check-in time. Then the guest knows about the problem (they face a shut door), which door
 * it is, and that their code does not open it: the facts that let the access playbook send them to the
 * backup key at once instead of waiting quietly for staff.
 */
function atTheDoorFacts(ctx: ScanContext, issue: IssueDetected, reservation: Reservation, unit: Unit): IssueFact[] {
  const deviceId = evidenceRef(issue, 'lock')
  const steps = [...(unit.checkInSteps ?? [])].sort((left, right) => left.order - right.order)
  const failing = steps.find((step) => step.deviceId !== undefined && step.deviceId === deviceId)
  if (failing === undefined || ms(reservation.checkIn) > ctx.nowMs) return []
  const since = ctx.nowMs - AT_DOOR_MINUTES * 60_000
  const walkedIn = steps
    .filter((step) => step.order < failing.order && step.deviceId !== undefined)
    .some((step) => {
      const state = step.deviceId === undefined || !Object.hasOwn(ctx.world.devices, step.deviceId) ? undefined : ctx.world.devices[step.deviceId]
      return state !== undefined && state.lastKind === 'unlocked' && ms(state.lastEventAt) >= since && ms(state.lastEventAt) <= ctx.nowMs
    })
  if (!walkedIn) return []
  return [
    ['access.guest_at_door', true],
    ['access.layer', LAYER_OF_STEP[failing.layer]],
    ['access.status', 'code_not_working'],
  ]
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
      return [
        ['access.device_offline', true],
        ['stay.arrives_today', arrivesToday(ctx, reservation, unit)],
        ...attribute(unit, 'lock.backup.key_storage'),
        ...atTheDoorFacts(ctx, issue, reservation, unit),
      ]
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
