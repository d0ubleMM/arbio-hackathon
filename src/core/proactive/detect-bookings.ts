import type { IssueDetected, Reservation } from '@core/contracts'
import { activeReservationsOfUnit, allUnits } from './context'
import type { ScanContext } from './context'
import { HOUR_MS, PROACTIVE_THRESHOLDS as T } from './thresholds'
import { ms } from './time'

/** HOW_WE_WORK #10: Guest Experience only counts double bookings where both guests have paid. */
const PAID = 'paid'

function overlaps(a: Reservation, b: Reservation): boolean {
  return ms(a.checkIn) < ms(b.checkOut) && ms(b.checkIn) < ms(a.checkOut)
}

function byCheckIn(a: Reservation, b: Reservation): number {
  return ms(a.checkIn) - ms(b.checkIn) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

/**
 * double_booking: two paid, non-cancelled reservations of one unit whose stays overlap (S08: Kanalblick 1.2,
 * Expedia 3 to 6 December and Airbnb 4 to 7 December). The guest who arrives first is named first: they are
 * the one who must hear first, and the reservation the S08 situation starts with.
 */
export function detectDoubleBookings(ctx: ScanContext): IssueDetected[] {
  return allUnits(ctx.directory).flatMap((unit) => {
    const paid = activeReservationsOfUnit(ctx, unit)
      .filter((reservation) => reservation.paymentState === PAID)
      .sort(byCheckIn)
    const issues: IssueDetected[] = []
    for (const [i, first] of paid.entries()) {
      for (const second of paid.slice(i + 1)) {
        if (!overlaps(first, second)) continue
        const emergency = ms(second.checkIn) - ctx.nowMs <= T.doubleBookingEmergencyHours * HOUR_MS
        issues.push({
          type: 'issue.detected',
          issueKey: `double_booking:${first.id}:${second.id}`,
          kind: 'double_booking',
          category: 'double_booking',
          unitId: unit.id,
          buildingId: unit.buildingId,
          reservationIds: [first.id, second.id],
          priority: emergency ? 'emergency' : 'high',
          summary: `Two paid bookings overlap in ${unit.label}: ${first.checkIn.slice(0, 10)} to ${first.checkOut.slice(0, 10)} and ${second.checkIn.slice(0, 10)} to ${second.checkOut.slice(0, 10)}.`,
          evidence: [`reservation:${first.id}`, `reservation:${second.id}`, `unit:${unit.id}`],
          actBy: second.checkIn,
        })
      }
    }
    return issues
  })
}
