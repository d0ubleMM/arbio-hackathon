import { PrivateSqliteDatabase } from '@shared/private-sqlite-file'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SQLOutputValue } from 'node:sqlite'
import { asId, type GuestId } from '@core/contracts'
import type { EventEnvelope, EventStore, IdGenerator, IsoTime, NewEvent } from '@core/contracts'
import { decodeRow, duplicateEventId, encodeBatch, normaliseRange, toRows } from './event-codec'
import type { EventRow } from './event-codec'

/** The SQLite store additionally lets go of its file handle, for a clean shutdown and for tests. */
export interface SqliteEventStore extends EventStore {
  /**
   * Closes the database. Idempotent; every later call of the other methods rejects. The handle is released
   * before the promise is returned, so a caller that cannot wait (a synchronous shutdown hook) loses nothing.
   */
  close(): Promise<void>
}

const IN_MEMORY = ':memory:'
/** Only matters if a second process holds the file; the one writer of the contract never waits. */
const BUSY_TIMEOUT_MS = 2_000
const NO_LIMIT = -1

/**
 * WAL with synchronous FULL: every batch is synced to disk before append resolves, so it survives a crash of
 * the process (and a loss of power as far as the platform's fsync goes). secure_delete only matters for
 * clear (see there); nothing else ever deletes.
 */
const SETUP = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA secure_delete = ON;
  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY,
    id TEXT UNIQUE NOT NULL,
    at TEXT NOT NULL,
    type TEXT NOT NULL,
    actor TEXT NOT NULL,
    caused_by TEXT,
    payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS events_type ON events (type);
  CREATE TABLE IF NOT EXISTS legacy_case_guests (open_event TEXT PRIMARY KEY, guest TEXT NOT NULL) WITHOUT ROWID;
`

function openDatabase(path: string): DatabaseSync {
  const location = path === IN_MEMORY ? IN_MEMORY : resolve(path)
  const db = location === IN_MEMORY ? new DatabaseSync(location, { timeout: BUSY_TIMEOUT_MS }) : new PrivateSqliteDatabase(location, { timeout: BUSY_TIMEOUT_MS })
  try {
    db.exec(SETUP)
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

function rollBack(db: DatabaseSync): void {
  try {
    if (db.isTransaction) db.exec('ROLLBACK')
  } catch {
    // The caller rethrows the error that made the transaction fail; that one is worth reporting.
  }
}

function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  // IMMEDIATE takes the write lock before the last seq is read, so two handles on one file cannot both
  // assign the same seq.
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    rollBack(db)
    throw error
  }
}

/**
 * Moves the write-ahead log into the main file and cuts it to zero length. Without waiting: only a reader on
 * another handle can be in the way, and then the log is merely emptied later instead of now.
 */
function emptyWriteAheadLog(db: DatabaseSync): void {
  db.exec('PRAGMA busy_timeout = 0')
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
  }
}

function toEventRow(record: Record<string, SQLOutputValue>): EventRow {
  const { seq, id, at, type, actor, causedBy, payload } = record
  if (
    typeof seq !== 'number' ||
    typeof id !== 'string' ||
    typeof at !== 'string' ||
    typeof type !== 'string' ||
    typeof actor !== 'string' ||
    typeof payload !== 'string' ||
    (causedBy !== null && typeof causedBy !== 'string')
  ) {
    throw new Error('the events table holds a row that the event store did not write')
  }
  return { seq, id, at, type, actor, causedBy, payload }
}

/**
 * The event log in one SQLite file: the default system of record. Every call does its work synchronously on
 * one connection before it returns its promise, so calls take effect in the order in which they are made.
 * A batch is one transaction, and the last seq is read inside it under the write lock: the sequence stays
 * gapless across restarts and even if a second handle writes to the same file.
 */
export function createSqliteEventStore(options: { path: string; ids: IdGenerator }): SqliteEventStore {
  const db = openDatabase(options.path)
  const insert = db.prepare('INSERT INTO events (seq, id, at, type, actor, caused_by, payload) VALUES (?, ?, ?, ?, ?, ?, ?)')
  const selectAfter = db.prepare(
    'SELECT seq, id, at, type, actor, caused_by AS causedBy, payload FROM events WHERE seq > ? ORDER BY seq LIMIT ?',
  )
  const selectLast = db.prepare('SELECT COALESCE(MAX(seq), 0) AS last FROM events')
  const selectById = db.prepare('SELECT 1 AS found FROM events WHERE id = ?')
  const deleteAll = db.prepare('DELETE FROM events')
  const caseGuest = db.prepare('SELECT guest FROM legacy_case_guests WHERE open_event=?')
  const pinGuest = db.prepare('INSERT OR IGNORE INTO legacy_case_guests(open_event,guest) VALUES(?,?)')

  function readLastSeq(): number {
    const last = selectLast.get()?.last
    if (typeof last !== 'number') throw new Error('the events table could not be read')
    return last
  }

  function insertRow(row: EventRow): EventEnvelope {
    if (selectById.get(row.id) !== undefined) throw duplicateEventId(row.id)
    insert.run(row.seq, row.id, row.at, row.type, row.actor, row.causedBy, row.payload)
    return decodeRow(row)
  }

  return {
    legacyCaseGuest(openEvent, evidence) {
      const existing = caseGuest.get(openEvent)?.guest
      // Empty permanently marks an unproved owner. A later export cannot assign its current guest to old personal data.
      if (typeof existing === 'string') return existing ? asId<GuestId>(existing) : undefined
      pinGuest.run(openEvent,evidence ?? '')
      const stored = caseGuest.get(openEvent)?.guest
      return typeof stored === 'string' && stored ? asId<GuestId>(stored) : undefined
    },
    async append(events: NewEvent[], at: IsoTime): Promise<EventEnvelope[]> {
      const pending = encodeBatch(events, at)
      if (pending.length === 0) return []
      return inTransaction(db, () => toRows(pending, options.ids, readLastSeq()).map(insertRow))
    },

    async readFrom(afterSeq: number, limit?: number): Promise<EventEnvelope[]> {
      const range = normaliseRange(afterSeq, limit)
      if (range.limit === 0) return []
      return selectAfter.all(range.afterSeq, range.limit ?? NO_LIMIT).map(record => decodeRow(toEventRow(record)))
    },

    async lastSeq(): Promise<number> {
      return readLastSeq()
    },

    async clear(): Promise<void> {
      // seq is always the highest stored seq plus one, so an empty table starts again at 1.
      inTransaction(db, () => { deleteAll.run(); db.exec('DELETE FROM legacy_case_guests') })
      // The log holds what guests wrote. secure_delete has overwritten the freed pages; emptying the
      // write-ahead log as well means that a reset leaves none of it in any of the files.
      emptyWriteAheadLog(db)
    },

    async close(): Promise<void> {
      if (db.isOpen) db.close()
    },
  }
}
