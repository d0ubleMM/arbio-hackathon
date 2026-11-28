import { lstatSync } from 'node:fs'
import { preparePrivateSqliteFile } from '@shared/private-sqlite-file'
import { DatabaseSync } from 'node:sqlite'

/** A reset that spans independent stores is retried before accepting new work. */
export function demoResetJournal(path: string, target: string) {
  function withDb<T>(fn: (db: DatabaseSync) => T) {
    preparePrivateSqliteFile(path)
    const db = new DatabaseSync(path)
    try {
      db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS pending(id INTEGER PRIMARY KEY CHECK(id=1), target TEXT NOT NULL, at TEXT NOT NULL)')
      return fn(db)
    } finally { db.close() }
  }
  function pending(): Date | undefined {
    if (!lstatSync(path, { throwIfNoEntry: false })) return
    const row = withDb(db => db.prepare('SELECT target, at FROM pending WHERE id=1').get())
    if (!row) return
    const at = new Date(String(row.at))
    if (row.target !== target || !Number.isFinite(+at)) throw Error('Pending demo reset belongs to a different storage configuration or is unreadable')
    return at
  }
  return {
    pending,
    begin(time: Date) {
      const existing = pending()
      if (existing) return existing
      withDb(db => db.prepare('INSERT INTO pending VALUES (1,?,?)').run(target, time.toISOString()))
      return time
    },
    finish() { withDb(db => db.prepare('DELETE FROM pending WHERE id=1 AND target=?').run(target)) },
  }
}
