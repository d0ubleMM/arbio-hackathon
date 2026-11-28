import type { CaseState, GuestId, Reservation } from './contracts'

/** The guest recorded at opening owns the conversation, including after a reservation correction. */
export function guestOwnsCase(c: CaseState | undefined, booking: Pick<Reservation, 'id'|'guestId'> | undefined): boolean {
  return !!c && !!booking && c.reservationId === booking.id && matchesGuest(c.guestId,booking.guestId)
}

/** Missing is the unversioned representation in stand-alone core consumers. The engine resolves it at replay. */
export function matchesGuest(recorded: GuestId | null | undefined, guestId: GuestId): boolean {
  return recorded === undefined || recorded === guestId
}
