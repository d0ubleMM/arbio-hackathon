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
    CREATE TABLE IF NOT EXISTS pilot_repair_legacy_digests (
      mediaId TEXT NOT NULL, sha TEXT NOT NULL, PRIMARY KEY(mediaId,sha)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS pilot_repair_legacy_sha ON pilot_repair_legacy_digests(sha);
    CREATE TABLE IF NOT EXISTS pilot_guest_media_prepared (mediaId TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS pilot_guest_upload_selections (
      command TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, mediaId TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS pilot_guest_selection_media ON pilot_guest_upload_selections(mediaId);
    CREATE TABLE IF NOT EXISTS pilot_media_retired (
      mediaId TEXT PRIMARY KEY, unlinked INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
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
    if (!db.prepare('PRAGMA table_info(pilot_repair_uploads)').all().some(c => c.name === 'canonicalSha'))
      db.exec('ALTER TABLE pilot_repair_uploads ADD COLUMN canonicalSha TEXT')
    // Unreviewed raw legacy files cannot become new proof. Release their keys for a sanitized re-upload,
    // retaining a durable unlink request even when the process stops during the upgrade.
    db.exec(`INSERT OR IGNORE INTO pilot_media_retired(mediaId)
      SELECT mediaId FROM pilot_repair_uploads WHERE reviewed=0 AND canonicalSha IS NULL;
      DELETE FROM pilot_repair_uploads WHERE reviewed=0 AND canonicalSha IS NULL`)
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
  const revokeTicketGrants = db.prepare('DELETE FROM pilot_repair_grants WHERE ticketId=?')
  const pruneGrants = db.prepare('DELETE FROM pilot_repair_grants WHERE expires<=?')
  const reviewedScope = db.prepare(
    'SELECT caseId,ticketId,contractorId,groupKey FROM pilot_repair_uploads WHERE mediaId=? AND ticketId=? AND contractorId=? AND reviewed=1',
  )
  // Legacy apartment rows contain a bare digest, group rows prefix it with the audience digest.
  // Retain the original and the sanitized byte identities: either can be presented again by a client.
  const contentDigest = (field: string) => `substr(${field}, instr(${field}, '/') + 1)`
  db.exec(`CREATE INDEX IF NOT EXISTS pilot_repair_global_original
    ON pilot_repair_uploads(${contentDigest('sha')}) WHERE reviewed=1;
    CREATE INDEX IF NOT EXISTS pilot_repair_global_clean ON pilot_repair_uploads(canonicalSha) WHERE reviewed=1`)
  // Original releases stored raw files. Each clean representation actually served for an old report
  // becomes another identity for that accepted evidence, including across encoder upgrades.
  const rememberLegacy = db.prepare(`INSERT OR IGNORE INTO pilot_repair_legacy_digests(mediaId,sha)
    SELECT mediaId,? FROM pilot_repair_uploads WHERE mediaId=? AND reviewed=1 AND canonicalSha IS NULL`)
  const servedDigest = (row: string, match: string) =>
    `EXISTS (SELECT 1 FROM pilot_repair_legacy_digests d WHERE d.mediaId=${row}.mediaId AND d.sha IN (${match}))`
  const sameUpload = db.prepare(`SELECT * FROM pilot_repair_uploads AS u WHERE ${scopeMatch}
    AND (${contentDigest('sha')}=? OR canonicalSha=? OR ${servedDigest('u', '?')}) ORDER BY reviewed DESC, rowid LIMIT 1`)
  const earlierReview = `SELECT 1 FROM pilot_repair_uploads AS u WHERE reviewed=1
    AND (${contentDigest('sha')} IN (?,?) OR canonicalSha IN (?,?) OR ${servedDigest('u', '?,?')})
    AND NOT (caseId=? AND ticketId=? AND contractorId=? AND groupKey=?)`
  const matchingReview = `SELECT 1 FROM pilot_repair_uploads AS accepted WHERE accepted.reviewed=1 AND (
    ${contentDigest('accepted.sha')} IN (${contentDigest('pending.sha')}, pending.canonicalSha)
    OR accepted.canonicalSha IN (${contentDigest('pending.sha')}, pending.canonicalSha)
    OR ${servedDigest('accepted', contentDigest('pending.sha') + ', pending.canonicalSha')})`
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
    `INSERT INTO pilot_repair_uploads(caseId,ticketId,contractorId,groupKey,sha,canonicalSha,analysis,mediaId,expires,reviewed)
     SELECT ?,?,?,?,?,?,?,?,?,0 WHERE NOT EXISTS (${earlierReview})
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
  const guestSelection = db.prepare('SELECT fingerprint,mediaId FROM pilot_guest_upload_selections WHERE command=?')
  const forgetSelection = db.prepare('DELETE FROM pilot_guest_upload_selections WHERE mediaId=?')
  const insertSelection = db.prepare('INSERT INTO pilot_guest_upload_selections(command,fingerprint,mediaId) VALUES(?,?,?)')
  const rememberGuestPreparation = db.prepare('INSERT OR IGNORE INTO pilot_guest_media_prepared(mediaId) VALUES(?)')
  const prepared = db.prepare(`SELECT 1 FROM pilot_guest_media_prepared WHERE mediaId=?
    UNION ALL SELECT 1 FROM pilot_repair_uploads WHERE mediaId=? AND canonicalSha IS NOT NULL LIMIT 1`)
  const scopes = db.prepare(`SELECT u.caseId,u.groupKey,u.mediaId FROM pilot_repair_uploads u
    WHERE u.reviewed=1 AND NOT EXISTS (SELECT 1 FROM pilot_media_retired r WHERE r.mediaId=u.mediaId)`)
  const retire = db.prepare('INSERT OR IGNORE INTO pilot_media_retired(mediaId) VALUES(?)')
  const retired = db.prepare('SELECT 1 FROM pilot_media_retired WHERE mediaId=?')
  const unlinkQueue = db.prepare('SELECT mediaId FROM pilot_media_retired WHERE unlinked=0')
  const finish = db.prepare('UPDATE pilot_media_retired SET unlinked=1 WHERE mediaId=?')
  const args = (s: RepairScope) => [s.caseId, s.ticketId, s.contractorId, s.groupKey ?? ''] as const
  // Pending drafts and same-audience retries stay isolated under the legacy unique constraint.
  const scopedSha = (s: RepairScope, sha: string) =>
    s.groupKey ? digest(s.groupKey).toString('hex') + '/' + sha : sha
  const now = () => clock.now().valueOf()
  const earlierArgs = (s: RepairScope, sha: string, canonical: string) => [sha, canonical, sha, canonical, sha, canonical, ...args(s)] as const
  function unpack(row: unknown) {
    if (!row) return
    const r = row as UploadRow
    if (!r.reviewed && r.expires <= now()) return
    return { mediaId: r.mediaId, ...(JSON.parse(r.analysis) as Analysis), reviewed: Boolean(r.reviewed) }
  }
  function byHash(s: RepairScope, sha: string) {
    const existing = unpack(sameUpload.get(...args(s), sha, sha, sha))
    if (!existing?.reviewed && (reviewedElsewhere.get(...earlierArgs(s, sha, sha)) ||
        (existing && conflictingUpload.get(...args(s), existing.mediaId, now())))) throw new RecordingAlreadyUsed()
    return existing
  }
  return {
    rememberLegacyDigest(id: MediaId, sha: string) { rememberLegacy.run(sha, id) },
    guestSelection(command: string) {
      return guestSelection.get(command) as {fingerprint: string; mediaId: MediaId} | undefined
    },
    rememberGuestSelection(command: string, fingerprint: string, mediaId: MediaId) {
      insertSelection.run(command, fingerprint, mediaId)
    },
    markGuestPrepared(id: MediaId) { rememberGuestPreparation.run(id) },
    isPrepared(id: MediaId) { return Boolean(prepared.get(id, id)) },
    retentionScopes() { return scopes.all() as unknown as { caseId: CaseId; groupKey: string; mediaId: MediaId }[] },
    retireMedia(id: MediaId) { retire.run(id); forgetSelection.run(id) },
    isRetired(id: MediaId) { return Boolean(retired.get(id)) },
    unlinkedPending() { return unlinkQueue.all().map(row => row.mediaId as MediaId) },
    markUnlinked(id: MediaId) { finish.run(id) },
    issue(s: RepairScope, channel: 'invitation' | 'crew' = 'invitation') {
      const token = randomBytes(32).toString('base64url'),
        expires = now() + (channel === 'crew' ? 15 * 60_000 : day)
      db.exec('SAVEPOINT rotate_repair_grant')
      try {
        pruneGrants.run(now())
        if (channel === 'invitation') revokeTicketGrants.run(s.ticketId)
        insertGrant.run(digest(token), ...args(s), expires)
        db.exec('RELEASE rotate_repair_grant')
      } catch (error) {
        db.exec('ROLLBACK TO rotate_repair_grant; RELEASE rotate_repair_grant')
        throw error
      }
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
    recordingAlreadyUsed(s: RepairScope, mediaId: MediaId) {
      return Boolean(conflictingUpload.get(...args(s), mediaId, now()))
    },
    reviewedScope(ticketId: TicketId, contractorId: ContractorId, mediaId: MediaId) {
      return reviewedScope.get(mediaId, ticketId, contractorId) as unknown as RepairScope | undefined
    },
    byHash,
    pending(s: RepairScope) {
      return unpack(latest.get(...args(s), now()))
    },
    count(s: RepairScope) {
      return Number(count.get(...args(s), now())?.n ?? 0)
    },
    stage(s: RepairScope, sha: string, mediaId: MediaId, analysis: Analysis, canonicalSha = sha) {
      const existing = byHash(s, sha) ?? byHash(s, canonicalSha)
      if (existing) return existing
      add.run(...args(s), scopedSha(s, sha), canonicalSha, JSON.stringify(analysis), mediaId, now() + day, ...earlierArgs(s, sha, canonicalSha))
      return byHash(s, sha)
    },
    // Called inside the event store transaction. A rollback restores the pending upload.
    confirm(s: RepairScope, mediaId: MediaId) {
      return mark.run(...args(s), mediaId, now()).changes === 1
    },
    expired() {
      return expired.all(now()).map((row) => row.mediaId as MediaId)
    },
    forgetExpired(id: MediaId) {
      forget.run(id, now())
    },
  }
}
