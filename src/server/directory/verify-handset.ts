import { instantToLocal, localToInstant } from '../../../data/arbio/time'
import type { Directory, Guest, ReservationId } from '../../core/contracts'
import { normalizeE164 } from './phones'

/** The bundled pack has fictional phones. Only the explicit handset can receive a code,
 * and only for its selected, in-house reservation during that stay. */
export function fixtureVerifyHandset(directory: Directory, rawPhone: string | undefined, configuredBooking: string | undefined,
  now: () => Date, fixtureGuests: readonly Guest[]) {
  const phone = rawPhone && normalizeE164(rawPhone)
  if (!phone || fixtureGuests.some(guest => guest.phoneE164 && normalizeE164(guest.phoneE164) === phone)) return
  const time = now()
  const chosen = directory
    .listReservations()
    .filter((booking) => {
      if (configuredBooking && booking.id !== configuredBooking) return false
      if (
        booking.status !== 'in_house' ||
        Date.parse(booking.checkIn) > +time ||
        Date.parse(booking.checkOut) <= +time
      )
        return false
      const unit = directory.getUnit(booking.unitId)
      const zone = unit && directory.getBuilding(unit.buildingId)?.timezone
      if (!zone) return false
      const today = instantToLocal(time, zone).date
      const tomorrow = new Date(Date.parse(today + 'T12:00Z') + 86_400_000).toISOString().slice(0, 10)
      return Date.parse(booking.checkOut) >= +localToInstant(tomorrow, '17:30', zone)
    })
    .sort((a, b) => a.id.localeCompare(b.id))[0]
  if (!chosen) return
  return {
    reservationId: chosen.id,
    recipient(id: ReservationId) {
      if (id !== chosen.id) return
      const stay = directory.getReservation(id)
      const at = +now()
      if (stay?.status === 'in_house' && Date.parse(stay.checkIn) <= at && at < Date.parse(stay.checkOut)) return phone
    },
  }
}
