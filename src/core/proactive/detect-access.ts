import type { Building, Directory, IsoTime, IssueDetected, Reservation, ReservationId, SecretName, Unit, UnitId } from '@core/contracts'
import { activeReservationsOfUnit, allUnits, conversationOf, openCasesOf } from './context'
import type { ScanContext } from './context'
import { DAY_MS, PROACTIVE_THRESHOLDS as T } from './thresholds'
import { iso, localMinutes, ms, nextFirstOfMonthMs, parseClock, sameLocalDay } from './time'
import { ARRIVAL_WORDS, BACKUP_WORDS, mentionsAny, MONTHLY_CODE_CHANGE } from './vocabulary'

// ---------------------------------------------------------------------------------------------------
// When shared codes change
// ---------------------------------------------------------------------------------------------------

/** When a secret of a unit is valid. Never the value. */
export interface SecretWindow {
  name: SecretName
  reservationId?: ReservationId
  validFrom?: IsoTime
  validUntil?: IsoTime
}

/**
 * Optional extension of the directory: the validity of a unit's secrets, without their values. The contract's
 * Directory does not have it yet (see the contract request); a directory that offers it is used, otherwise the
 * company's own words about a monthly code change are.
 */
export interface SecretScheduleSource {
  secretSchedule(unitId: UnitId): SecretWindow[]
}

export function hasSecretSchedule(directory: Directory): directory is Directory & SecretScheduleSource {
  return typeof (directory as Partial<SecretScheduleSource>).secretSchedule === 'function'
}

/** Kanalblick: "Code is set by the building management and changes on the 1st of each month." */
function changesMonthly(unit: Unit, building: Building | undefined): boolean {
  const texts = [...(unit.checkInSteps ?? []).filter((step) => step.layer !== 'unit').map((step) => step.instructions), building?.notes ?? '']
  return texts.some((text) => MONTHLY_CODE_CHANGE.some((pattern) => pattern.test(text)))
}

/** Moments within the horizon at which the shared building door code of the unit stops being valid. */
export function buildingCodeChanges(ctx: ScanContext, unit: Unit): IsoTime[] {
  if (!unit.secrets.includes('building_code')) return []
  const building = ctx.directory.getBuilding(unit.buildingId)
  const horizon = ctx.nowMs + T.codeChangeHorizonDays * DAY_MS
  const scheduled = hasSecretSchedule(ctx.directory)
    ? ctx.directory
        .secretSchedule(unit.id)
        .filter((window) => window.name === 'building_code' && window.reservationId === undefined)
        .flatMap((window) => (window.validUntil === undefined ? [] : [window.validUntil]))
    : []
  const monthly = changesMonthly(unit, building) && building !== undefined ? [iso(nextFirstOfMonthMs(ctx.nowMs, building.timezone))] : []
  const all = [...new Set([...scheduled, ...monthly])]
  return all.filter((at) => ms(at) > ctx.nowMs && ms(at) <= horizon).sort()
}

/**
 * access_code_change: the building door code ends during a guest's stay (S05, S08, S09: the Kanalblick house
 * door code changes on 1 December, while Carlos stays until 2 December and Henrik until 3 December, both with
 * the November code from their check-in message).
 */
export function detectAccessCodeChanges(ctx: ScanContext): IssueDetected[] {
  return allUnits(ctx.directory).flatMap((unit) =>
    buildingCodeChanges(ctx, unit).flatMap((change) =>
      activeReservationsOfUnit(ctx, unit)
        .filter((reservation) => ms(reservation.checkIn) < ms(change) && ms(change) < ms(reservation.checkOut))
        .map(
          (reservation): IssueDetected => ({
            type: 'issue.detected',
            issueKey: `access_code_change:${reservation.id}:${change}`,
            kind: 'access_code_change',
            category: 'access',
            unitId: unit.id,
            buildingId: unit.buildingId,
            reservationIds: [reservation.id],
            priority: 'normal',
            summary: `The building door code of ${unit.label} changes at ${change}, during a stay that only has the old code.`,
            evidence: [`reservation:${reservation.id}`, `unit:${unit.id}`, `change:${change}`, 'secret:building_code'],
            actBy: change,
          }),
        ),
    ),
  )
}

// ---------------------------------------------------------------------------------------------------
// Late arrivals without a backup
// ---------------------------------------------------------------------------------------------------

export function hasBackupAccess(unit: Unit): boolean {
  if (unit.secrets.includes('backup_code') || unit.secrets.includes('lockbox_code')) return true
  const steps = unit.checkInSteps ?? []
  return steps.some((step) => mentionsAny(`${step.title} ${step.instructions}`, BACKUP_WORDS))
}

const CLOCK_IN_TEXT = /\b([01]?\d|2[0-3])[:.]([0-5]\d)\b/g

/** The latest clock time a guest message about the arrival names, e.g. "maybe around 23:30" (S02). */
function statedInMessages(ctx: ScanContext, reservation: Reservation): number | undefined {
  const times = conversationOf(ctx, reservation.id)
    .filter((message) => message.from === 'guest' && mentionsAny(message.text, ARRIVAL_WORDS))
    .flatMap((message) => [...message.text.matchAll(CLOCK_IN_TEXT)].map((match) => Number(match[1]) * 60 + Number(match[2])))
  return times.at(-1)
}

/** What the cases of the reservation know about the arrival (stay.arrival_time, stay.late_arrival). */
function statedInCases(ctx: ScanContext, reservation: Reservation): { minutes?: number; late?: boolean } {
  const facts = openCasesOf(ctx.world, reservation.id).map((caseState) => caseState.facts)
  const time = facts.map((set) => set['stay.arrival_time']?.value).find((value): value is string => typeof value === 'string')
  const late = facts.map((set) => set['stay.late_arrival']?.value).find((value): value is boolean => typeof value === 'boolean')
  const minutes = time === undefined ? undefined : parseClock(time)
  return { ...(minutes === undefined ? {} : { minutes }), ...(late === undefined ? {} : { late }) }
}

/**
 * Expected local arrival, as minutes after midnight of the check-in day (past 24 hours for after midnight):
 * the case facts first, then the guest's own words, never earlier than the booked check-in time.
 */
export function expectedArrivalMinutes(ctx: ScanContext, reservation: Reservation, timeZone: string): number {
  const booked = localMinutes(ms(reservation.checkIn), timeZone)
  const fromCases = statedInCases(ctx, reservation)
  const stated = fromCases.minutes ?? statedInMessages(ctx, reservation)
  const lateFloor = fromCases.late === true ? T.lateArrivalLocalHour * 60 : 0
  const statedMinutes = stated === undefined ? 0 : stated < T.afterMidnightUntilLocalHour * 60 ? stated + 24 * 60 : stated
  return Math.max(booked, statedMinutes, lateFloor)
}

/**
 * no_backup_access: a flat without backup code, key box code or key box in its check-in steps, and a guest
 * arriving today after 22:00 local time (HOW_WE_WORK #6: "some flats have no backup at all, so a move is the
 * only way out"; at night only the night phone is there).
 */
export function detectNoBackupAccess(ctx: ScanContext): IssueDetected[] {
  return allUnits(ctx.directory)
    .filter((unit) => !hasBackupAccess(unit))
    .flatMap((unit) => {
      const timeZone = ctx.directory.getBuilding(unit.buildingId)?.timezone
      if (timeZone === undefined) return []
      return activeReservationsOfUnit(ctx, unit)
        .filter((reservation) => reservation.status === 'upcoming' && sameLocalDay(ms(reservation.checkIn), ctx.nowMs, timeZone))
        .filter((reservation) => expectedArrivalMinutes(ctx, reservation, timeZone) >= T.lateArrivalLocalHour * 60)
        .map(
          (reservation): IssueDetected => ({
            type: 'issue.detected',
            issueKey: `no_backup_access:${unit.id}:${reservation.id}`,
            kind: 'no_backup_access',
            category: 'access',
            unitId: unit.id,
            buildingId: unit.buildingId,
            reservationIds: [reservation.id],
            priority: 'normal',
            summary: `${unit.label} has no backup key or key box, and a guest arrives late tonight.`,
            evidence: [`unit:${unit.id}`, `reservation:${reservation.id}`],
            actBy: reservation.checkIn,
          }),
        )
    })
}
