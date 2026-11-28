import { asId } from '@core/contracts'
import type { Actor, EventEnvelope, EventId, EventPayload, IdGenerator, IsoTime, NewEvent } from '@core/contracts'

/**
 * One event in stored form: actor and payload as JSON text. Both event stores keep exactly this and decode
 * it on every read. That is what makes the memory store behave like the SQLite store: the same batches are
 * rejected, and callers always get fresh copies that equal what a replay of the log yields (a property
 * that is undefined when the event is built is simply absent, as it will be after a restart).
 */
export interface EventRow {
  seq: number
  id: string
  at: string
  type: string
  actor: string
  causedBy: string | null
  payload: string
}

/** A validated event that still lacks the id and seq the store assigns. */
export type PendingRow = Omit<EventRow, 'seq' | 'id'>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The store does not interpret events, it only keeps them: of the stored shape it checks the discriminants
 * and nothing else. Everything beyond that was type-checked where the event was created, and the fold
 * ignores event types it does not know.
 */
function isStoredActor(value: unknown): value is Actor {
  return isRecord(value) && typeof value.kind === 'string' && value.kind !== ''
}

function isStoredPayload(value: unknown): value is EventPayload {
  return isRecord(value) && typeof value.type === 'string' && value.type !== ''
}

function toJson(value: unknown, what: string): string {
  let json: unknown
  try {
    json = JSON.stringify(value)
  } catch (cause) {
    throw new TypeError(`${what} cannot be stored as JSON`, { cause })
  }
  if (typeof json !== 'string') throw new TypeError(`${what} cannot be stored as JSON`)
  return json
}

function encodeEvent(event: NewEvent, at: IsoTime, label: string): PendingRow {
  if (!isRecord(event)) throw new TypeError(`${label} is not an event`)
  const actor = toJson(event.actor, `the actor of ${label}`)
  const payload = toJson(event.payload, `the payload of ${label}`)
  // The checks run on what will be stored, not on what was passed in, so that the type column can never
  // disagree with the payload next to it.
  const stored: unknown = JSON.parse(payload)
  if (!isStoredActor(JSON.parse(actor))) throw new TypeError(`the actor of ${label} has no kind`)
  if (!isStoredPayload(stored)) throw new TypeError(`the payload of ${label} has no type`)
  const causedBy: unknown = event.causedBy ?? null
  if (causedBy !== null && (typeof causedBy !== 'string' || causedBy === '')) {
    throw new TypeError(`causedBy of ${label} is not an event id`)
  }
  return { at, type: stored.type, actor, causedBy, payload }
}

/**
 * Validates and serialises a whole batch before any id is minted and before anything is written, so that
 * one unusable event rejects the batch as a whole. Messages name the position, never the content.
 */
export function encodeBatch(events: readonly NewEvent[], at: IsoTime): PendingRow[] {
  if (!Array.isArray(events)) throw new TypeError('append expects an array of events')
  if (typeof at !== 'string' || at === '') throw new TypeError('append expects the time of the batch as an ISO string')
  return events.map((event, index) => encodeEvent(event, at, `event ${index + 1} of ${events.length}`))
}

function mintEventId(ids: IdGenerator): EventId {
  const id: unknown = ids.next('event')
  if (typeof id !== 'string' || id === '') throw new TypeError('the IdGenerator returned an unusable event id')
  return asId<EventId>(id)
}

/** Gives a validated batch its ids (in the order of the batch) and its seqs, starting after lastSeq. */
export function toRows(pending: readonly PendingRow[], ids: IdGenerator, lastSeq: number): EventRow[] {
  return pending.map((event, index) => ({ ...event, id: mintEventId(ids), seq: lastSeq + index + 1 }))
}

export function duplicateEventId(id: string): Error {
  return new Error(`event id ${id} already exists in the log`)
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // The parser's message quotes the text it could not read; that must not reach an error message or a log.
    return undefined
  }
}

/** Throws if the row is not something an event store wrote: a damaged log must not be folded silently. */
export function decodeRow(row: EventRow): EventEnvelope {
  const actor = parseJson(row.actor)
  const payload = parseJson(row.payload)
  if (!isStoredActor(actor) || !isStoredPayload(payload) || payload.type !== row.type) {
    throw new Error(`event ${row.seq} in the log is damaged`)
  }
  return {
    id: asId<EventId>(row.id),
    seq: row.seq,
    at: asId<IsoTime>(row.at),
    actor,
    ...(row.causedBy === null ? {} : { causedBy: asId<EventId>(row.causedBy) }),
    payload,
  }
}

export interface ReadRange {
  /** Whole number, 0 or greater. */
  afterSeq: number
  /** Whole number, 0 or greater. undefined: no limit. */
  limit: number | undefined
}

const clampToCount = (value: number): number => Math.min(Math.max(Math.floor(value), 0), Number.MAX_SAFE_INTEGER)

/**
 * Gives every argument of readFrom its natural meaning (a negative afterSeq reads from the start, a
 * fractional limit is rounded down, an infinite limit is no limit). Only NaN has none and is rejected.
 */
export function normaliseRange(afterSeq: number, limit: number | undefined): ReadRange {
  if (typeof afterSeq !== 'number' || Number.isNaN(afterSeq)) throw new RangeError('afterSeq must be a number')
  if (limit !== undefined && (typeof limit !== 'number' || Number.isNaN(limit))) {
    throw new RangeError('limit must be a number')
  }
  return {
    afterSeq: clampToCount(afterSeq),
    limit: limit === undefined || limit === Number.POSITIVE_INFINITY ? undefined : clampToCount(limit),
  }
}
