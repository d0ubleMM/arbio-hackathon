import type {
  CaseId,
  CaseNote,
  CaseState,
  DeviceEventReceived,
  ExternalMessageReceived,
  IsoTime,
  IssueState,
  JobUpdated,
  ReservationUpserted,
  StayChanged,
  WorldState,
} from '@core/contracts'
import { lookup } from './util'
import { changeCases } from './world'

/**
 * Where internal notes go (CaseNote in contracts/state.ts). Every routing function here reads only what the
 * event that adds the notes does not change (case status, reservation, unit, building, earlier notes), so it
 * gives the same cases for the world before and after the event, and refsOf can use it with either.
 */

/** A case that still needs work. Handed-over cases count: a person is working on them and needs the notes. */
export function isOpenCase(c: CaseState): boolean {
  return c.status !== 'resolved'
}

type Match = (c: CaseState) => boolean

/**
 * The cases of the first level that names any. A level is skipped when its id is absent or when it matches no
 * case, so that a note falls back to the wider level (the unit, the building) instead of getting lost.
 */
function firstMatching(world: WorldState, levels: readonly (Match | undefined)[]): CaseId[] {
  const cases = Object.values(world.cases)
  for (const level of levels) {
    if (level === undefined) continue
    const matching = cases.filter(level).map((c) => c.id)
    if (matching.length > 0) return matching
  }
  return []
}

function when<T>(value: T | undefined, match: (value: T) => Match): Match | undefined {
  return value === undefined ? undefined : match(value)
}

const openOf =
  (match: Match): Match =>
  (c) =>
    isOpenCase(c) && match(c)

export function externalMessageTargets(world: WorldState, p: ExternalMessageReceived): CaseId[] {
  const r = p.relatesTo
  const ticketCases = r.ticketId === undefined ? [] : (lookup(world.tickets, r.ticketId)?.caseIds ?? [])
  return firstMatching(world, [
    when(r.caseId, (caseId) => (c) => c.id === caseId),
    r.ticketId === undefined ? undefined : openOf((c) => ticketCases.includes(c.id)),
    when(r.reservationId, (reservationId) => openOf((c) => c.reservationId === reservationId)),
    when(r.unitId, (unitId) => openOf((c) => c.unitId === unitId)),
    when(r.buildingId, (buildingId) => openOf((c) => c.buildingId === buildingId)),
  ])
}

/** The cases that carry the note of the message, so that its interpretation lands next to it. */
export function interpretedMessageTargets(world: WorldState, messageId: string): CaseId[] {
  return Object.values(world.cases)
    .filter((c) => c.notes.some((note) => note.kind === 'external' && note.refId === messageId))
    .map((c) => c.id)
}

export function deviceEventTargets(world: WorldState, p: DeviceEventReceived): CaseId[] {
  return firstMatching(world, [
    when(p.reservationId, (reservationId) => openOf((c) => c.reservationId === reservationId)),
    when(p.unitId, (unitId) => openOf((c) => c.unitId === unitId)),
  ])
}

export function jobTargets(world: WorldState, p: JobUpdated): CaseId[] {
  return firstMatching(world, [
    when(p.job.reservationId, (reservationId) => openOf((c) => c.reservationId === reservationId)),
    openOf((c) => c.unitId === p.job.unitId),
  ])
}

export function stayTargets(world: WorldState, p: StayChanged): CaseId[] {
  return firstMatching(world, [openOf((c) => c.reservationId === p.reservationId)])
}

/**
 * Open cases of the unit whose stay overlaps the booking. The state holds no stay dates of a case (see
 * the CaseState), so the overlap is approximated: the case's own booking always overlaps, and another booking
 * of the unit overlaps when it had not ended when the case was opened. A cancelled booking counts too: its dates
 * still overlap, and its cancellation is what ends a double booking handled on the other reservation's case.
 */
export function reservationTargets(world: WorldState, p: ReservationUpserted): CaseId[] {
  const booking = p.reservation
  const overlaps = (c: CaseState): boolean => c.reservationId === booking.id || endsAfter(booking.checkOut, c.openedAt)
  return firstMatching(world, [openOf((c) => c.unitId === booking.unitId && overlaps(c))])
}

/** Compared as instants: reference data may carry offsets such as +01:00. Unreadable times never overlap. */
function endsAfter(end: IsoTime, start: IsoTime): boolean {
  const endMs = Date.parse(end)
  const startMs = Date.parse(start)
  return Number.isFinite(endMs) && Number.isFinite(startMs) && endMs > startMs
}

export function issueTargets(world: WorldState, issueKey: string): CaseId[] {
  return Object.values(world.cases)
    .filter((c) => c.issueKeys.includes(issueKey))
    .map((c) => c.id)
}

export function issueNote(issue: Pick<IssueState, 'issueKey' | 'kind' | 'summary'>, at: IsoTime): CaseNote {
  return { at, kind: 'issue', text: oneLine(`${issue.kind}: ${issue.summary}`), refId: issue.issueKey }
}

export function withNote(c: CaseState, note: CaseNote): CaseState {
  return { ...c, notes: [...c.notes, note] }
}

export function addNotes(world: WorldState, caseIds: readonly CaseId[], note: CaseNote): WorldState {
  return changeCases(world, caseIds, (c) => withNote(c, note))
}

const MAX_NOTE_LENGTH = 200

/** Untrusted outside text as an internal one-liner: whitespace collapsed, cut to a readable length. */
export function oneLine(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length <= MAX_NOTE_LENGTH ? collapsed : `${collapsed.slice(0, MAX_NOTE_LENGTH - 1)}…`
}
