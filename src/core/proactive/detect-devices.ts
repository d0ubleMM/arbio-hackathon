import type { DeviceState, IssueDetected, LockDevice, Reservation, TicketPriority, Unit, WorldState } from '@core/contracts'
import { activeReservationsOfUnit, allUnits, arrivesWithin, isInHouse, presentOrArriving } from './context'
import type { ScanContext } from './context'
import { PROACTIVE_THRESHOLDS as T } from './thresholds'
import { localParts, ms, sameLocalDay } from './time'

function deviceState(world: WorldState, deviceId: string): DeviceState | undefined {
  return Object.hasOwn(world.devices, deviceId) ? world.devices[deviceId] : undefined
}

/**
 * The latest battery level of the device: the last device event that reported one (S02: batteries changed,
 * 100 %), else the directory. Not the lowest of both: a plain snapshot directory still says 9 % after the change.
 */
export function batteryLevel(world: WorldState, device: LockDevice): number | undefined {
  return deviceState(world, device.id)?.batteryLevel ?? device.batteryLevel
}

function batteryLow(world: WorldState, device: LockDevice): boolean {
  const level = batteryLevel(world, device)
  if (level !== undefined && level <= T.lockBatteryLowPercent) return true
  const kind = deviceState(world, device.id)?.lastKind
  return kind === 'battery_low' || kind === 'battery_critical'
}

function offline(world: WorldState, device: LockDevice): boolean {
  const kind = deviceState(world, device.id)?.lastKind
  if (kind === 'offline' || kind === 'unreachable') return true
  if (kind !== undefined) return false
  return device.status === 'offline' || device.status === 'unreachable'
}

/** The reservation checks in today at or after the evening hour, in the building's time zone. */
export function arrivesThisEvening(ctx: ScanContext, reservation: Reservation, timeZone: string): boolean {
  if (reservation.status !== 'upcoming') return false
  const checkIn = ms(reservation.checkIn)
  return sameLocalDay(checkIn, ctx.nowMs, timeZone) && localParts(checkIn, timeZone).hour >= T.eveningArrivalLocalHour
}

function devicesOf(ctx: ScanContext, unit: Unit): LockDevice[] {
  return ctx.directory.listLockDevices(unit.id)
}

function timezoneOf(ctx: ScanContext, unit: Unit): string {
  return ctx.directory.getBuilding(unit.buildingId)?.timezone ?? 'Europe/Berlin'
}

function actByOf(ctx: ScanContext, reservation: Reservation) {
  return isInHouse(reservation, ctx.nowMs) ? undefined : reservation.checkIn
}

/**
 * lock_battery_low: a lock on the unit's way in at or below the threshold (snapshot or device events), with a
 * guest in house or arriving within 24 hours (S02: Studio 11 at 9 %, Daniel arrives tonight). One issue per
 * device and reservation, so that the next guest gets the check again after a battery change.
 */
export function detectLockBattery(ctx: ScanContext): IssueDetected[] {
  return allUnits(ctx.directory).flatMap((unit) =>
    devicesOf(ctx, unit)
      .filter((device) => batteryLow(ctx.world, device))
      .flatMap((device) =>
        activeReservationsOfUnit(ctx, unit)
          .filter((reservation) => presentOrArriving(reservation, ctx.nowMs, T.lockBatteryArrivalHours))
          .map((reservation): IssueDetected => {
            const level = batteryLevel(ctx.world, device)
            const priority: TicketPriority = arrivesThisEvening(ctx, reservation, timezoneOf(ctx, unit)) ? 'emergency' : 'high'
            const actBy = actByOf(ctx, reservation)
            return {
              type: 'issue.detected',
              issueKey: `lock_battery_low:${device.id}:${reservation.id}`,
              kind: 'lock_battery_low',
              category: 'access',
              unitId: unit.id,
              buildingId: unit.buildingId,
              reservationIds: [reservation.id],
              priority,
              summary: `Lock "${device.name}" on the way into ${unit.label} is at ${level === undefined ? 'a low' : `${level} %`} battery while a guest ${isInHouse(reservation, ctx.nowMs) ? 'is in house' : 'arrives soon'}.`,
              evidence: [`lock:${device.id}`, `reservation:${reservation.id}`, ...(level === undefined ? [] : [`battery:${level}`])],
              ...(actBy === undefined ? {} : { actBy }),
            }
          }),
      ),
  )
}

/**
 * One offline episode of a device: the directory keeps lastSeenAt while the device is offline and moves it when
 * the device reports again, so a device that comes back and fails again later in the same stay is a new issue
 * (a resolved key is never detected again), while repeated "not reachable" reports of one episode are not.
 */
function offlineEpisode(device: LockDevice): string {
  return device.lastSeenAt ?? 'unseen'
}

/** device_offline: a device of the way in is offline or unreachable while a guest is in or arrives within 6 hours. */
export function detectDeviceOffline(ctx: ScanContext): IssueDetected[] {
  return allUnits(ctx.directory).flatMap((unit) =>
    devicesOf(ctx, unit)
      .filter((device) => offline(ctx.world, device))
      .flatMap((device) =>
        activeReservationsOfUnit(ctx, unit)
          .filter((reservation) => isInHouse(reservation, ctx.nowMs) || arrivesWithin(reservation, ctx.nowMs, T.deviceOfflineArrivalHours))
          .map((reservation): IssueDetected => {
            const actBy = actByOf(ctx, reservation)
            return {
              type: 'issue.detected',
              issueKey: `device_offline:${device.id}:${reservation.id}:${offlineEpisode(device)}`,
              kind: 'device_offline',
              category: 'access',
              unitId: unit.id,
              buildingId: unit.buildingId,
              reservationIds: [reservation.id],
              priority: 'emergency',
              summary: `Lock "${device.name}" on the way into ${unit.label} is offline or not reachable while a guest is in house or about to arrive.`,
              evidence: [`lock:${device.id}`, `reservation:${reservation.id}`],
              ...(actBy === undefined ? {} : { actBy }),
            }
          }),
      ),
  )
}
