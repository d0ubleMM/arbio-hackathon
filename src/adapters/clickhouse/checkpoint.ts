import { createHash } from 'node:crypto'
import { PrivateSqliteDatabase } from '@shared/private-sqlite-file'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'

interface FingerprintRow { seq: number; id: string; payload_enc: string }
type Operation = 'append' | 'reset' | 'idle'
interface State { stream: string; ack: number; op: Operation }

const streamKey = /^[a-f0-9]{64}$/

/** Cache the identity of the legacy checkpoint separately, so the primary and demo services
 * can start independently even while the original writer holds its lifetime lock. */
export function checkpointPathForStream(directory: string, stream: string): string {
  if (!streamKey.test(stream)) throw Error('Invalid ClickHouse stream key')
  const scoped = join(directory, `clickhouse-checkpoint-${stream}.sqlite`)
  const legacy = join(directory, 'clickhouse-checkpoint.sqlite')
  const routingPath = join(directory, 'clickhouse-checkpoint-routing.sqlite')
  const file = lstatSync(legacy, { bigint: true, throwIfNoEntry: false })
  if (!file && !lstatSync(routingPath, { throwIfNoEntry: false })) return scoped
  if (file && (!file.isFile() || file.nlink !== 1n)) throw Error('Invalid legacy checkpoint file')
  const routing = new PrivateSqliteDatabase(routingPath, { timeout: 2500 })
  try {
    routing.exec('CREATE TABLE IF NOT EXISTS legacy_owner (id INTEGER PRIMARY KEY CHECK(id=1), file TEXT NOT NULL, stream TEXT NOT NULL); BEGIN IMMEDIATE')
    const saved = routing.prepare('SELECT file,stream FROM legacy_owner WHERE id=1').get()
    if (saved && (typeof saved.stream !== 'string' || !streamKey.test(saved.stream))) throw Error('Invalid legacy checkpoint owner')
    if (!file) {
      if (saved?.stream === stream) throw Error('The registered legacy ClickHouse checkpoint is missing')
      return scoped
    }
    const identity = `${file.dev}:${file.ino}`
    let owner = saved?.stream
    if (!saved || saved.file !== identity || owner === stream) {
      const db = new PrivateSqliteDatabase(legacy, { readOnly: true })
      try {
        const hasState = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='state'").get()
        const row = hasState ? db.prepare('SELECT stream FROM state WHERE id=1').get() : undefined
        if (!row && !saved) return scoped // No acknowledged legacy baseline exists.
        if (!row || typeof row.stream !== 'string' || !streamKey.test(row.stream)) throw Error('Invalid legacy checkpoint owner')
        if (saved && row.stream !== owner) throw Error('Legacy checkpoint changed streams')
        owner = row.stream
      } finally { db.close() }
      if (!saved || saved.file !== identity) routing.prepare('INSERT OR REPLACE INTO legacy_owner VALUES (1,?,?)').run(identity, owner)
    }
    if (owner === stream && lstatSync(scoped, { throwIfNoEntry: false })) throw Error('Conflicting ClickHouse checkpoints require reconciliation')
    routing.exec('COMMIT')
    return owner === stream ? legacy : scoped
  } finally { routing.close() }
}

/** The trusted local copy contains only row fingerprints and the acknowledged write position. */
export function openCheckpoint(path: string, stream: string) {
  const db = new PrivateSqliteDatabase(path, {}, true)
  try {
    // One writer owns this checkpoint for its lifetime, including while a remote write is in flight.
    db.exec(`PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), stream TEXT NOT NULL, ack INTEGER NOT NULL, op TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS fingerprints (seq INTEGER PRIMARY KEY, digest BLOB NOT NULL);
      BEGIN EXCLUSIVE; COMMIT;`)
    const select = db.prepare('SELECT stream, ack, op FROM state WHERE id=1')
    const save = db.prepare('INSERT OR REPLACE INTO state VALUES (1,?,?,?)')
    const add = db.prepare('INSERT INTO fingerprints VALUES (?,?)')
    const match = db.prepare('SELECT 1 FROM fingerprints WHERE seq=? AND digest=?')
    function state(): State | undefined {
      const row = select.get() as unknown as State | undefined
      if (row && row.stream !== stream) throw Error('ClickHouse checkpoint belongs to a different database')
      return row
    }
    state()
    function digest(row: FingerprintRow) {
      return createHash('sha256').update(JSON.stringify([row.id, row.payload_enc])).digest()
    }
    function transaction(task: () => void) {
      db.exec('BEGIN IMMEDIATE')
      try { task(); db.exec('COMMIT') }
      catch (error) { db.exec('ROLLBACK'); throw error }
    }
    return {
      state,
      matches(row: FingerprintRow) { return !!match.get(row.seq, digest(row)) },
      end() { return Number(db.prepare('SELECT coalesce(max(seq),0) AS n FROM fingerprints').get()?.n) },
      bootstrapPage(rows: FingerprintRow[]) {
        transaction(() => { for (const row of rows) add.run(row.seq, digest(row)) })
      },
      discardBootstrap() { db.exec('DELETE FROM fingerprints') },
      stage(ack: number, rows: FingerprintRow[]) {
        transaction(() => {
          for (const row of rows) add.run(row.seq, digest(row))
          save.run(stream, ack, 'append')
        })
      },
      startReset(ack: number) { save.run(stream, ack, 'reset') },
      settle(ack: number) {
        transaction(() => {
          db.prepare('DELETE FROM fingerprints WHERE seq>?').run(ack)
          save.run(stream, ack, 'idle')
        })
      },
      close() { if (db.isOpen) db.close() },
    }
  } catch (error) { db.close(); throw error }
}
