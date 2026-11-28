import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { asId } from '@core/contracts'
import type { Logger, ReservationId, UnitId } from '@core/contracts'

/**
 * Which reservations and units each of Arbio's situations is about (data/arbio-pack/data/situations.json).
 * Read once at start, used for two things only: the situation id of a case in the observation, and the
 * reservation or unit an event without refs belongs to (e.g. "Haustechnik Kowalczyk" calls in S01).
 */
export interface SituationRefs {
  id: string
  reservationIds: ReservationId[]
  unitIds: UnitId[]
}

export interface SituationIndex {
  get(situationId: string): SituationRefs | undefined
  /** The first situation that lists the reservation. */
  ofReservation(reservationId: ReservationId): string | undefined
}

export const DEFAULT_SITUATIONS_PATH = fileURLToPath(new URL('../../../data/arbio-pack/data/situations.json', import.meta.url))

const refId = z.string().min(1).max(64)
const situationsSchema = z.array(
  z.object({
    id: z.string().regex(/^S\d{2}$/),
    refs: z.object({
      unitResourceIds: z.array(refId).max(20).default([]),
      reservationResourceIds: z.array(refId).max(20).default([]),
    }),
  }),
)

export function createSituationIndex(situations: readonly SituationRefs[]): SituationIndex {
  const byId = new Map(situations.map((situation) => [situation.id, situation]))
  const byReservation = new Map<string, string>()
  for (const situation of situations) {
    for (const reservationId of situation.reservationIds) {
      if (!byReservation.has(reservationId)) byReservation.set(reservationId, situation.id)
    }
  }
  return {
    get: (situationId) => byId.get(situationId),
    ofReservation: (reservationId) => byReservation.get(reservationId),
  }
}

/** Parses the pack's situations; anything that does not fit the expected shape gives an empty index. */
export function parseSituations(raw: unknown): SituationRefs[] {
  const parsed = situationsSchema.safeParse(raw)
  if (!parsed.success) return []
  return parsed.data.map((situation) => ({
    id: situation.id,
    reservationIds: situation.refs.reservationResourceIds.map((id) => asId<ReservationId>(id)),
    unitIds: situation.refs.unitResourceIds.map((id) => asId<UnitId>(id)),
  }))
}

export function loadSituationIndex(logger: Logger, path: string = DEFAULT_SITUATIONS_PATH): SituationIndex {
  try {
    const situations = parseSituations(JSON.parse(readFileSync(path, 'utf8')))
    if (situations.length === 0) logger.warn('sim: situations.json has no usable situations')
    return createSituationIndex(situations)
  } catch {
    logger.warn('sim: situations.json could not be read')
    return createSituationIndex([])
  }
}
