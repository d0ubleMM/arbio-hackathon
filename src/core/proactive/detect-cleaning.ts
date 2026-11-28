import type { CaseCategory, IsoTime, IssueDetected, PlannedJob, Reservation, ReservationId, Unit } from '@core/contracts'
import { allUnits } from './context'
import type { ScanContext } from './context'
import { localMinutes, ms, parseClock } from './time'

export type CleaningConflict = 'before_checkout' | 'after_next_checkin'

const OPEN_JOB: readonly PlannedJob['status'][] = ['not_started', 'in_progress']

/** The departure cleaning of a reservation that has not been done yet. */
type DepartureCleaning = PlannedJob & { scheduledAt: IsoTime; reservationId: ReservationId }

function openDepartureCleanings(ctx: ScanContext, unit: Unit): DepartureCleaning[] {
  return ctx.directory.listJobs({ unitId: unit.id }).flatMap((job) => {
    if (job.department !== 'housekeeping' || job.reservationId === undefined || job.scheduledAt === undefined) return []
    if (!OPEN_JOB.includes(job.status)) return []
    return [{ ...job, scheduledAt: job.scheduledAt, reservationId: job.reservationId }]
  })
}

/**
 * The check-out was moved past the flat's own check-out time (a late check-out was granted): then the conflict
 * belongs to the late check-out; otherwise to the cleaning.
 */
export function lateCheckoutGranted(ctx: ScanContext, unit: Unit, departing: Reservation): boolean {
  const regular = unit.attributes['checkout.time']
  const regularMinutes = typeof regular === 'string' ? parseClock(regular) : undefined
  const timeZone = ctx.directory.getBuilding(unit.buildingId)?.timezone
  if (regularMinutes === undefined || timeZone === undefined) return false
  return localMinutes(ms(departing.checkOut), timeZone) > regularMinutes
}

function conflictIssue(input: {
  unit: Unit
  job: DepartureCleaning
  conflict: CleaningConflict
  primary: Reservation
  other?: Reservation
  category: CaseCategory
  summary: string
  actBy: IsoTime
  /** The check-out or check-in the cleaning collides with. */
  collidesWith: IsoTime
}): IssueDetected {
  const { unit, job, conflict, primary, other } = input
  return {
    type: 'issue.detected',
    // The planned time and the stay time belong to the key: once the plan follows the stay the issue resolves,
    // and a later change that breaks it again (a second late check-out) is a new issue, not a resolved old one.
    issueKey: `cleaning_conflict:${job.id}:${conflict}:${job.scheduledAt}:${input.collidesWith}`,
    kind: 'cleaning_conflict',
    category: input.category,
    unitId: unit.id,
    buildingId: unit.buildingId,
    reservationIds: other === undefined ? [primary.id] : [primary.id, other.id],
    priority: 'high',
    summary: input.summary,
    evidence: [`job:${job.id}`, `conflict:${conflict}`, `reservation:${primary.id}`, ...(other === undefined ? [] : [`reservation:${other.id}`])],
    actBy: input.actBy,
  }
}

/**
 * cleaning_conflict, two ways (HOW_WE_WORK #1 and #3: "the cleaning time does not move with the check-out
 * time, and the cleaner arrives while the guest is still there"; #9: the guest arrives before the cleaner):
 * - before_checkout: the departure cleaning is planned while the departing guest is still in the flat, for
 *   example after a granted late check-out (stay.changed check_out_moved) the job did not follow (S05, S06);
 * - after_next_checkin: the departure cleaning is not finished and planned after the next guest checks in.
 */
export function detectCleaningConflicts(ctx: ScanContext): IssueDetected[] {
  return allUnits(ctx.directory).flatMap((unit) =>
    openDepartureCleanings(ctx, unit).flatMap((job) => {
      const departing = ctx.directory.getReservation(job.reservationId)
      if (departing === undefined || departing.status === 'cancelled' || departing.status === 'checked_out') return []
      const next = ctx.directory.nextCheckIn(unit.id, departing.checkOut)
      const issues: IssueDetected[] = []
      const planned = ms(job.scheduledAt)
      const stillThere = planned > ms(departing.checkIn) && planned < ms(departing.checkOut) && ms(departing.checkOut) > ctx.nowMs
      if (stillThere) {
        const late = lateCheckoutGranted(ctx, unit, departing)
        issues.push(
          conflictIssue({
            unit,
            job,
            conflict: 'before_checkout',
            primary: departing,
            ...(next === undefined ? {} : { other: next }),
            category: late ? 'late_checkout' : 'cleanliness',
            summary: `Departure cleaning ${job.id} in ${unit.label} is planned for ${job.scheduledAt}, before the guest checks out at ${departing.checkOut}${late ? ' (a later check-out was granted)' : ''}.`,
            actBy: job.scheduledAt,
            collidesWith: departing.checkOut,
          }),
        )
      }
      if (next !== undefined && planned >= ms(next.checkIn)) {
        issues.push(
          conflictIssue({
            unit,
            job,
            conflict: 'after_next_checkin',
            primary: next,
            other: departing,
            category: 'cleanliness',
            summary: `Departure cleaning ${job.id} in ${unit.label} is not done and planned for ${job.scheduledAt}, after the next guest checks in at ${next.checkIn}.`,
            actBy: next.checkIn,
            collidesWith: next.checkIn,
          }),
        )
      }
      return issues
    }),
  )
}
