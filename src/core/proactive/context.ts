import type {
  CoreDeps,
  Directory,
  IsoTime,
  IssueDetected,
  Reservation,
  ReservationId,
  TranscriptEntry,
  Unit,
  WorldState,
} from '@core/contracts'
import { guestOwnsCase } from '../guest-access'
import { HOUR_MS } from './thresholds'
import { iso, ms } from './time'

/** What every detector reads: the world, the live directory and the moment of the scan. */
export interface ScanContext {
  world: WorldState
  deps: CoreDeps
  directory: Directory
  now: IsoTime
  nowMs: number
}

export function scanContext(world: WorldState, deps: CoreDeps): ScanContext {
  const nowMs = deps.clock.now().getTime()
  return { world, deps, directory: deps.directory, now: iso(nowMs), nowMs }
}

/** A detector returns the issues that are true right now; scan turns them into events. */
export type Detector = (ctx: ScanContext) => IssueDetected[]

// ---------------------------------------------------------------------------------------------------
// Stays
// ---------------------------------------------------------------------------------------------------

/**
 * A stay that is going on or still ahead. A guest marked in house stays so until stay.changed says they left,
 * also past the booked check-out (S06: the Hoffmanns are still in Top 7 at 10:00, their check-out time).
 */
export function isActive(reservation: Reservation, nowMs: number): boolean {
  if (reservation.status === 'in_house') return true
  return reservation.status === 'upcoming' && ms(reservation.checkOut) > nowMs
}

export function isInHouse(reservation: Reservation, nowMs: number): boolean {
  if (reservation.status === 'in_house') return true
  return reservation.status === 'upcoming' && ms(reservation.checkIn) <= nowMs && ms(reservation.checkOut) > nowMs
}

/** Not arrived yet and due within the given hours; a check-in time already passed still counts (late arrival). */
export function arrivesWithin(reservation: Reservation, nowMs: number, hours: number): boolean {
  return reservation.status === 'upcoming' && ms(reservation.checkIn) <= nowMs + hours * HOUR_MS && ms(reservation.checkOut) > nowMs
}

/** In house now, or arriving within the given hours. */
export function presentOrArriving(reservation: Reservation, nowMs: number, hours: number): boolean {
  return isInHouse(reservation, nowMs) || arrivesWithin(reservation, nowMs, hours)
}

/** The active reservations of a unit. */
export function activeReservationsOfUnit(ctx: ScanContext, unit: Unit): Reservation[] {
  return ctx.directory.listReservationsForUnit(unit.id).filter((reservation) => isActive(reservation, ctx.nowMs))
}

export function allUnits(directory: Directory): Unit[] {
  return directory.listBuildings().flatMap((building) => directory.listUnitsInBuilding(building.id))
}

export function guestLanguage(directory: Directory, reservation: Reservation): string {
  return directory.getGuest(reservation.guestId)?.language ?? 'en'
}

/** Nights of the stay still ahead, counted from now (or from the check-in, if that is later). */
export function nightsRemaining(reservation: Reservation, nowMs: number): number {
  const from = Math.max(nowMs, ms(reservation.checkIn))
  return Math.max(0, Math.round((ms(reservation.checkOut) - from) / (24 * HOUR_MS)))
}

// ---------------------------------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------------------------------

/** One message of a reservation's conversation, from the imported history or a case transcript. */
export interface ConversationMessage {
  at: IsoTime
  from: 'guest' | 'agent' | 'staff' | 'automation'
  text: string
  kind?: TranscriptEntry['kind']
}

/** History before the snapshot plus everything the cases of the reservation recorded since, oldest first. */
export function conversationOf(ctx: ScanContext, reservationId: ReservationId): ConversationMessage[] {
  const history: ConversationMessage[] = ctx.directory.conversationHistory(reservationId).map((message) => ({
    at: message.at,
    from: message.from,
    text: message.text,
  }))
  const current = ctx.directory.getReservation(reservationId)
  const live: ConversationMessage[] = Object.values(ctx.world.cases)
    .filter((caseState) => guestOwnsCase(caseState,current))
    .flatMap((caseState) => caseState.transcript.filter((entry) => entry.historical !== true))
    .map((entry) => ({ at: entry.at, from: entry.from, text: entry.text, kind: entry.kind }))
  return [...history, ...live].sort((left, right) => ms(left.at) - ms(right.at))
}

/** Open (not resolved) cases of a reservation. */
export function openCasesOf(world: WorldState, reservationId: ReservationId) {
  return Object.values(world.cases).filter((caseState) => caseState.reservationId === reservationId && caseState.status !== 'resolved')
}
