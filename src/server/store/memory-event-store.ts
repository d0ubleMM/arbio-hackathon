import type { EventEnvelope, EventStore, IdGenerator, IsoTime, NewEvent } from '@core/contracts'
import { decodeRow, duplicateEventId, encodeBatch, normaliseRange, toRows } from './event-codec'
import type { EventRow } from './event-codec'

function assertUnusedIds(batch: readonly EventRow[], stored: ReadonlySet<string>): void {
  const inBatch = new Set<string>()
  for (const row of batch) {
    if (stored.has(row.id) || inBatch.has(row.id)) throw duplicateEventId(row.id)
    inBatch.add(row.id)
  }
}

/**
 * The event store for tests. It keeps the same rows as the SQLite store (see event-codec) in an array, so
 * that a test against it sees what production sees: the same batches are rejected as a whole, payloads
 * come back as JSON leaves them, and no caller can reach into the log through an object it holds.
 */
export function createMemoryEventStore(options: { ids: IdGenerator }): EventStore {
  // Gapless from 1, so the row with seq n sits at index n - 1 and the last seq is the length.
  const rows: EventRow[] = []
  const storedIds = new Set<string>()

  return {
    async append(events: NewEvent[], at: IsoTime): Promise<EventEnvelope[]> {
      const pending = encodeBatch(events, at)
      if (pending.length === 0) return []
      const batch = toRows(pending, options.ids, rows.length)
      assertUnusedIds(batch, storedIds)
      const envelopes = batch.map(decodeRow)
      for (const row of batch) {
        rows.push(row)
        storedIds.add(row.id)
      }
      return envelopes
    },

    async readFrom(afterSeq: number, limit?: number): Promise<EventEnvelope[]> {
      const range = normaliseRange(afterSeq, limit)
      const start = Math.min(range.afterSeq, rows.length)
      const end = range.limit === undefined ? rows.length : Math.min(start + range.limit, rows.length)
      return rows.slice(start, end).map(decodeRow)
    },

    async lastSeq(): Promise<number> {
      return rows.length
    },

    async clear(): Promise<void> {
      rows.length = 0
      storedIds.clear()
    },
  }
}
