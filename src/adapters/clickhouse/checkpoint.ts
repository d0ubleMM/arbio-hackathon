import { createHash } from 'node:crypto'
import { preparePrivateSqliteFile } from '@shared/private-sqlite-file'
import { DatabaseSync } from 'node:sqlite'

interface FingerprintRow { seq: number; id: string; payload_enc: string }
type Operation = 'append' | 'reset' | 'idle'
interface State { stream: string; ack: number; op: Operation }

/** The trusted local copy contains only row fingerprints and the acknowledged write position. */
export function openCheckpoint(path: string, stream: string) {
  preparePrivateSqliteFile(path)
  const db = new DatabaseSync(path)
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
