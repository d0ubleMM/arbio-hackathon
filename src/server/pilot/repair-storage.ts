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
export class RecordingAlreadyUsed extends Error {}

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
  const reviewedScope = db.prepare(
    'SELECT caseId,ticketId,contractorId,groupKey FROM pilot_repair_uploads WHERE mediaId=? AND ticketId=? AND contractorId=? AND reviewed=1',
  )
  const sameUpload = db.prepare('SELECT * FROM pilot_repair_uploads WHERE ' + scopeMatch + ' AND sha=?')
  // Older apartment rows contain the bare content digest. Group rows prefix it with the audience digest.
  const contentDigest = (field: string) => `substr(${field}, instr(${field}, '/') + 1)`
  db.exec(`CREATE INDEX IF NOT EXISTS pilot_repair_confirmed_content
    ON pilot_repair_uploads(ticketId,contractorId,${contentDigest('sha')}) WHERE reviewed=1`)
  // Ticket aliases widen the duplicate check only. Playback and report lookup still require the recorded audience.
  const earlierReview = `SELECT 1 FROM pilot_repair_uploads WHERE reviewed=1
    AND ticketId IN (SELECT value FROM json_each(?)) AND contractorId=? AND ${contentDigest('sha')}=?
    AND (ticketId<>? OR caseId<>? OR groupKey<>?)`
  const matchingReview = `SELECT 1 FROM pilot_repair_uploads AS accepted WHERE accepted.reviewed=1
    AND accepted.ticketId IN (SELECT value FROM json_each(?)) AND accepted.contractorId=pending.contractorId
    AND ${contentDigest('accepted.sha')}=${contentDigest('pending.sha')}`
  const findUpload = db.prepare(`SELECT * FROM pilot_repair_uploads WHERE ${scopeMatch} AND mediaId=?`)
  const conflictingUpload = db.prepare(`SELECT 1 FROM pilot_repair_uploads AS pending WHERE ${scopeMatch} AND mediaId=?
    AND reviewed=0 AND expires>? AND EXISTS (${matchingReview})`)
  const reviewedElsewhere = db.prepare(earlierReview)
  const latest = db.prepare(
    `SELECT * FROM pilot_repair_uploads AS pending WHERE ${scopeMatch} AND reviewed=0 AND expires>?
     AND NOT EXISTS (${matchingReview}) ORDER BY rowid DESC LIMIT 1`,
  )
  const count = db.prepare(
    'SELECT COUNT(*) AS n FROM pilot_repair_uploads WHERE ' + scopeMatch + ' AND (reviewed=1 OR expires>?)',
  )
  const add = db.prepare(
    `INSERT INTO pilot_repair_uploads(caseId,ticketId,contractorId,groupKey,sha,analysis,mediaId,expires,reviewed)
     SELECT ?,?,?,?,?,?,?,?,0 WHERE NOT EXISTS (${earlierReview})
     ON CONFLICT(caseId,ticketId,contractorId,sha) DO NOTHING`,
  )
  const mark = db.prepare(
    `UPDATE pilot_repair_uploads AS pending SET reviewed=1 WHERE ${scopeMatch} AND mediaId=? AND reviewed=0 AND expires>?
     AND NOT EXISTS (${matchingReview})`,
  )
  const expired = db.prepare(
    'SELECT mediaId FROM pilot_repair_uploads WHERE reviewed=0 AND expires<=? LIMIT 32',
  )
  const forget = db.prepare('DELETE FROM pilot_repair_uploads WHERE mediaId=? AND reviewed=0 AND expires<=?')
  const args = (s: RepairScope) => [s.caseId, s.ticketId, s.contractorId, s.groupKey ?? ''] as const
  // Pending drafts and same-audience retries stay isolated under the legacy unique constraint.
  const scopedSha = (s: RepairScope, sha: string) =>
    s.groupKey ? digest(s.groupKey).toString('hex') + '/' + sha : sha
  const now = () => clock.now().valueOf()
  const lineage = (s: RepairScope, aliases: readonly TicketId[]) => JSON.stringify([s.ticketId, ...aliases])
  const earlierArgs = (s: RepairScope, sha: string, aliases: readonly TicketId[]) =>
    [lineage(s, aliases), s.contractorId, sha, s.ticketId, s.caseId, s.groupKey ?? ''] as const
  function unpack(row: unknown) {
    if (!row) return
    const r = row as UploadRow
    if (!r.reviewed && r.expires <= now()) return
    return { mediaId: r.mediaId, ...(JSON.parse(r.analysis) as Analysis), reviewed: Boolean(r.reviewed) }
  }
  function byHash(s: RepairScope, sha: string, aliases: readonly TicketId[] = []) {
    const existing = unpack(sameUpload.get(...args(s), scopedSha(s, sha)))
    if (reviewedElsewhere.get(...earlierArgs(s, sha, aliases))) throw new RecordingAlreadyUsed()
    return existing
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
    recordingAlreadyUsed(s: RepairScope, mediaId: MediaId, aliases: readonly TicketId[]) {
      return Boolean(conflictingUpload.get(...args(s), mediaId, now(), lineage(s, aliases)))
    },
    reviewedScope(ticketId: TicketId, contractorId: ContractorId, mediaId: MediaId) {
      return reviewedScope.get(mediaId, ticketId, contractorId) as unknown as RepairScope | undefined
    },
    byHash,
    pending(s: RepairScope, aliases: readonly TicketId[] = []) {
      return unpack(latest.get(...args(s), now(), lineage(s, aliases)))
    },
    count(s: RepairScope) {
      return Number(count.get(...args(s), now())?.n ?? 0)
    },
    stage(s: RepairScope, sha: string, mediaId: MediaId, analysis: Analysis, aliases: readonly TicketId[] = []) {
      add.run(...args(s), scopedSha(s, sha), JSON.stringify(analysis), mediaId, now() + day, ...earlierArgs(s, sha, aliases))
      return byHash(s, sha, aliases)
    },
    // Called inside the event store transaction. A rollback restores the pending upload.
    confirm(s: RepairScope, mediaId: MediaId, aliases: readonly TicketId[] = []) {
      return mark.run(...args(s), mediaId, now(), lineage(s, aliases)).changes === 1
    },
    expired() {
      return expired.all(now()).map((row) => row.mediaId as MediaId)
    },
    forgetExpired(id: MediaId) {
      forget.run(id, now())
    },
  }
}
