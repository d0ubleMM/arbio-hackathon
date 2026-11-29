import { DatabaseSync } from 'node:sqlite'
import { PrivateSqliteDatabase } from '../../shared/private-sqlite-file'
import type { ContactCallReview, ContactCallView, QuestionId, StaffId, TicketId } from '@core/contracts'

type Call = NonNullable<ContactCallView['call']>
export type CallRow = {
  id: string
  q: QuestionId
  ticket: TicketId
  party: string | null
  target: string | null
  owner: string
  approver: StaffId | null
  line: string | null
  application: string | null
  mode: Call['mode']
  state: Call['state']
  lang: 'de' | 'en'
  spoken: 'de' | 'en'
  retries: number
  retry_at: number
  created: number
  updated: number
  leg: string | null
  convo: string | null
  desk: string | null
  consent: number | null
  prompted: number
  attempts: number
  capture: number
  joined: number
  ended: number
  recording: string | null
  file: string | null
  review: string | null
}
export const liveStates = new Set<Call['state']>(['dialing', 'ringing', 'connected', 'listening', 'processing'])
export function callStore(path: string) {
  const db = path === ':memory:' ? new DatabaseSync(path) : new PrivateSqliteDatabase(path)
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA secure_delete=ON; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY, q TEXT NOT NULL,ticket TEXT NOT NULL,party TEXT,target TEXT,
      owner TEXT NOT NULL,approver TEXT,line TEXT,application TEXT,mode TEXT NOT NULL,state TEXT NOT NULL,lang TEXT NOT NULL,spoken TEXT NOT NULL,retries INTEGER NOT NULL DEFAULT 0,retry_at INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL,updated INTEGER NOT NULL,
      leg TEXT UNIQUE,convo TEXT UNIQUE,desk TEXT UNIQUE,consent INTEGER,prompted INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,capture INTEGER NOT NULL DEFAULT 0,joined INTEGER NOT NULL DEFAULT 0,ended INTEGER NOT NULL DEFAULT 0,
      recording TEXT UNIQUE,file TEXT,review TEXT);
    CREATE INDEX IF NOT EXISTS calls_q ON calls(q,created);
    CREATE UNIQUE INDEX IF NOT EXISTS calls_active_q ON calls(q) WHERE state IN ('dialing','ringing','connected','listening','processing','review');
    CREATE TABLE IF NOT EXISTS segments(call_id TEXT REFERENCES calls(id) ON DELETE CASCADE,seq INTEGER,text TEXT NOT NULL,PRIMARY KEY(call_id,seq));
    CREATE TABLE IF NOT EXISTS permissions(target TEXT PRIMARY KEY, request TEXT,expires INTEGER NOT NULL DEFAULT 0,asked INTEGER NOT NULL,seen INTEGER NOT NULL DEFAULT 0);`)
  // Preserve calls started by the earlier ticket-desk preview as its capture metadata gains fields.
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(calls)')
      .all()
      .map((c) => c.name),
  )
  for (const [field, definition] of Object.entries({
    approver: 'TEXT',
    line: 'TEXT',
    application: 'TEXT',
    prompted: 'INTEGER NOT NULL DEFAULT 0',
    attempts: 'INTEGER NOT NULL DEFAULT 0',
    capture: 'INTEGER NOT NULL DEFAULT 0',
    spoken: "TEXT NOT NULL DEFAULT 'de'",
    retries: 'INTEGER NOT NULL DEFAULT 0',
    retry_at: 'INTEGER NOT NULL DEFAULT 0',
  })) {
    if (!columns.has(field)) db.exec('ALTER TABLE calls ADD COLUMN ' + field + ' ' + definition)
  }
  if (!columns.has('spoken')) db.exec('UPDATE calls SET spoken=lang')
  const row = (id: string) => db.prepare('SELECT * FROM calls WHERE id=?').get(id) as CallRow | undefined
  const latest = (q: string) =>
    db.prepare('SELECT * FROM calls WHERE q=? ORDER BY rowid DESC LIMIT 1').get(q) as CallRow | undefined
  const segments = (id: string) =>
    db
      .prepare('SELECT text FROM segments WHERE call_id=? ORDER BY seq')
      .all(id)
      .map((r) => String(r.text))
  const clear = (id: string) => db.prepare('DELETE FROM segments WHERE call_id=?').run(id)
  function finish(id: string, state: Call['state'], time: number, review?: ContactCallReview) {
    db.prepare('UPDATE calls SET state=?,updated=?,file=NULL,review=? WHERE id=?').run(
      state,
      time,
      review ? JSON.stringify(review) : null,
      id,
    )
    clear(id)
  }
  function prune(time: number) {
    // A lost browser or provider callback cannot hold a question forever. Reviews survive reloads and restarts.
    db.prepare(
      "UPDATE calls SET state='failed',file=NULL WHERE state IN ('dialing','ringing','connected','listening','processing') AND updated<?",
    ).run(time - 2 * 3600_000)
    db.prepare("UPDATE calls SET state='failed' WHERE state='dialing' AND leg IS NULL AND updated<?").run(time - 90_000)
    db.exec(
      "DELETE FROM segments WHERE call_id IN (SELECT id FROM calls WHERE state NOT IN ('listening','processing'))",
    )
    db.prepare('DELETE FROM calls WHERE updated<?').run(time - 7 * 86400_000)
    db.prepare('DELETE FROM permissions WHERE asked<? AND expires<?').run(time - 7 * 86400_000, time)
  }
  return { db, row, latest, segments, clear, finish, prune }
}
export type CallStore = ReturnType<typeof callStore>
