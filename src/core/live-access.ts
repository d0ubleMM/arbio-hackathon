import type { CaseState, Directory } from './contracts'
import { guestOwnsCase } from './guest-access'

/** A camera call belongs to the active case and its current booked apartment. */
export function liveCaseAccessible(c: CaseState | undefined, directory: Directory, now: Date): boolean {
  if (!c || c.status === 'resolved') return false
  const stay = directory.getReservation(c.reservationId)
  return !!stay && guestOwnsCase(c, stay) && stay.unitId === c.unitId && (stay.status === 'in_house' || stay.status === 'upcoming') &&
    Date.parse(stay.checkOut) > now.getTime()
}
