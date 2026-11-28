import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import {
  isoTime,
  type CaseId,
  type Clock,
  type ContractorId,
  type MediaId,
  type TicketId,
} from '../../core/contracts/ids'
import type { processRepairVideo } from './repair-video'

export interface RepairScope {
  caseId: CaseId
  ticketId: TicketId
  contractorId: ContractorId
  groupKey?: string
}
export const repairGroupKey = (caseIds: readonly CaseId[]) => JSON.stringify([...caseIds].sort())
type Analysis = Awaited<ReturnType<typeof processRepairVideo>>
export type RepairUpload = Analysis & { mediaId: MediaId }
type UploadRow = { mediaId: MediaId; analysis: string; reviewed: number; expires: number }
const day = 86_400_000
const digest = (token: string) => createHash('sha256').update(token).digest()

// Access grants and pending uploads are operational state. The accepted work report lives in the event log.
export function createRepairStorage(db: DatabaseSync, clock: Clock) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pilot_repair_grants (
      hash BLOB PRIMARY KEY, caseId TEXT NOT NULL, ticketId TEXT NOT NULL, contractorId TEXT NOT NULL,
      expires INTEGER NOT NULL, groupKey TEXT NOT NULL DEFAULT ''
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS pilot_repair_uploads (
      mediaId TEXT PRIMARY KEY, caseId TEXT NOT NULL, ticketId TEXT NOT NULL, contractorId TEXT NOT NULL,
      sha TEXT NOT NULL, analysis TEXT NOT NULL, expires INTEGER NOT NULL, reviewed INTEGER NOT NULL DEFAULT 0, groupKey TEXT NOT NULL DEFAULT '',
      UNIQUE(caseId,ticketId,contractorId,sha)
    );
    CREATE INDEX IF NOT EXISTS pilot_repair_expiry ON pilot_repair_uploads(reviewed,expires);
  `)
  // A blank group keeps all existing apartment grants and uploads restricted to that apartment.
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const table of ['pilot_repair_grants', 'pilot_repair_uploads']) {
      if (
        !db
          .prepare('PRAGMA table_info(' + table + ')')
          .all()
          .some((c) => c.name === 'groupKey')
      )
        db.exec('ALTER TABLE ' + table + " ADD COLUMN groupKey TEXT NOT NULL DEFAULT ''")
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  const scopeMatch = 'caseId=? AND ticketId=? AND contractorId=? AND groupKey=?'
  const insertGrant = db.prepare(
    'INSERT INTO pilot_repair_grants(hash,caseId,ticketId,contractorId,groupKey,expires) VALUES (?,?,?,?,?,?)',
  )
  const findGrant = db.prepare(
    'SELECT caseId,ticketId,contractorId,groupKey FROM pilot_repair_grants WHERE hash=? AND expires>?',
  )
  const pruneGrants = db.prepare('DELETE FROM pilot_repair_grants WHERE expires<=?')
  const findUpload = db.prepare('SELECT * FROM pilot_repair_uploads WHERE ' + scopeMatch + ' AND mediaId=?')
  const reviewedScope = db.prepare(
    'SELECT caseId,ticketId,contractorId,groupKey FROM pilot_repair_uploads WHERE mediaId=? AND ticketId=? AND contractorId=? AND reviewed=1',
  )
  const sameUpload = db.prepare('SELECT * FROM pilot_repair_uploads WHERE ' + scopeMatch + ' AND sha=?')
  const latest = db.prepare(
    'SELECT * FROM pilot_repair_uploads WHERE ' +
      scopeMatch +
      ' AND reviewed=0 AND expires>? ORDER BY rowid DESC LIMIT 1',
  )
  const count = db.prepare(
    'SELECT COUNT(*) AS n FROM pilot_repair_uploads WHERE ' + scopeMatch + ' AND (reviewed=1 OR expires>?)',
  )
  const add = db.prepare(
    'INSERT INTO pilot_repair_uploads(caseId,ticketId,contractorId,groupKey,sha,analysis,mediaId,expires) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(caseId,ticketId,contractorId,sha) DO NOTHING',
  )
  const mark = db.prepare(
    'UPDATE pilot_repair_uploads SET reviewed=1 WHERE mediaId=? AND reviewed=0 AND expires>?',
  )
  const expired = db.prepare(
    'SELECT mediaId FROM pilot_repair_uploads WHERE reviewed=0 AND expires<=? LIMIT 32',
  )
  const forget = db.prepare('DELETE FROM pilot_repair_uploads WHERE mediaId=? AND reviewed=0 AND expires<=?')
  const args = (s: RepairScope) => [s.caseId, s.ticketId, s.contractorId, s.groupKey ?? ''] as const
  // Keep the legacy unique constraint while allowing the same clip to be reviewed again in a new audience.
  const scopedSha = (s: RepairScope, sha: string) =>
    s.groupKey ? digest(s.groupKey).toString('hex') + '/' + sha : sha
  const now = () => clock.now().valueOf()
  function unpack(row: unknown) {
    if (!row) return
    const r = row as UploadRow
    if (!r.reviewed && r.expires <= now()) return
    return { mediaId: r.mediaId, ...(JSON.parse(r.analysis) as Analysis), reviewed: Boolean(r.reviewed) }
  }
  return {
    issue(s: RepairScope) {
      const token = randomBytes(32).toString('base64url'),
        expires = now() + day
      pruneGrants.run(now())
      insertGrant.run(digest(token), ...args(s), expires)
      return { token, expiresAt: isoTime(new Date(expires)) }
    },
    verify(token: string) {
      return /^[A-Za-z0-9_-]{43}$/.test(token)
        ? (findGrant.get(digest(token), now()) as unknown as RepairScope | undefined)
        : undefined
    },
    get(s: RepairScope, mediaId: MediaId) {
      return unpack(findUpload.get(...args(s), mediaId))
    },
    reviewedScope(ticketId: TicketId, contractorId: ContractorId, mediaId: MediaId) {
      return reviewedScope.get(mediaId, ticketId, contractorId) as unknown as RepairScope | undefined
    },
    byHash(s: RepairScope, sha: string) {
      return unpack(sameUpload.get(...args(s), scopedSha(s, sha)))
    },
    pending(s: RepairScope) {
      return unpack(latest.get(...args(s), now()))
    },
    count(s: RepairScope) {
      return Number(count.get(...args(s), now())?.n ?? 0)
    },
    stage(s: RepairScope, sha: string, mediaId: MediaId, analysis: Analysis) {
      sha = scopedSha(s, sha)
      add.run(...args(s), sha, JSON.stringify(analysis), mediaId, now() + day)
      return unpack(sameUpload.get(...args(s), sha))
    },
    // Called inside the event store transaction. A rollback restores the pending upload.
    confirm(mediaId: MediaId) {
      return mark.run(mediaId, now()).changes === 1
    },
    expired() {
      return expired.all(now()).map((row) => row.mediaId as MediaId)
    },
    forgetExpired(id: MediaId) {
      forget.run(id, now())
    },
  }
}
