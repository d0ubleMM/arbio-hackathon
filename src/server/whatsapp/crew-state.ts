import type { DatabaseSync } from 'node:sqlite'
import type { ContractorId, TicketId } from '@core/contracts'
import type { PrivateSqliteDatabase } from '../../shared/private-sqlite-file'

export type CrewScope = {
  member: ContractorId
  ticket?: TicketId
  assignment?: string
  visit?: string
  revision?: string | null
  predatesRevision?: boolean
  caseIds?: string[]
  jobCard?: true
  draftToken?: string
  listed?: string[]
  evidenceSelected?: true
  evidenceVisitId?: string
  beforePhotoId?: import('@core/contracts').MediaId
  voicePhoto?: string
}
export function sameCrewJob(s: CrewScope, other: CrewScope) {
  return (
    !!s.ticket &&
    s.ticket === other.ticket &&
    s.member === other.member &&
    !!s.assignment &&
    s.assignment === other.assignment &&
    s.visit === other.visit &&
    s.revision === other.revision &&
    JSON.stringify(s.caseIds) === JSON.stringify(other.caseIds)
  )
}
export type PendingVisitPhoto = {
  url: string
  phase: 'before' | 'progress' | 'after'
  subject: string
  beforeMediaId?: import('@core/contracts').MediaId
}

type ReportPart =
  | { kind: 'report'; outcome: import('@core/contracts').ContractorOutcome; note: string }
  | { kind: 'video'; messageId: string; url: string }
const reportLifetime = 30 * 60_000

export function crewChatState(db: DatabaseSync | PrivateSqliteDatabase) {
  db.exec(`CREATE TABLE IF NOT EXISTS crew_chat_selected(phone TEXT PRIMARY KEY,member TEXT NOT NULL,ticket TEXT NOT NULL,assignment TEXT NOT NULL,selectedAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS crew_chat_questions(bundle TEXT PRIMARY KEY,phone TEXT NOT NULL,scope TEXT NOT NULL,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS crew_chat_report_parts(phone TEXT NOT NULL,ticket TEXT NOT NULL,scope TEXT NOT NULL,part TEXT NOT NULL,at INTEGER NOT NULL,expires INTEGER NOT NULL, PRIMARY KEY(phone,ticket));
    CREATE TABLE IF NOT EXISTS crew_chat_visit_photos(phone TEXT NOT NULL,photo TEXT NOT NULL,scope TEXT NOT NULL,details TEXT NOT NULL,expires INTEGER NOT NULL,PRIMARY KEY(phone,photo));
    CREATE TABLE IF NOT EXISTS crew_chat_drafts(phone TEXT PRIMARY KEY, token TEXT NOT NULL, scope TEXT NOT NULL, command TEXT NOT NULL, expires INTEGER NOT NULL);`)
  if (
    !db
      .prepare('PRAGMA table_info(crew_chat_selected)')
      .all()
      .some((c) => c.name === 'roster')
  )
    db.exec('ALTER TABLE crew_chat_selected ADD COLUMN roster TEXT')
  return {
    rememberVisitPhoto(phone: string, photo: string, scope: CrewScope, details: PendingVisitPhoto, now: number) {
      db.prepare('DELETE FROM crew_chat_visit_photos WHERE expires<=?').run(now)
      db.prepare('INSERT OR IGNORE INTO crew_chat_visit_photos VALUES(?,?,?,?,?)')
        .run(phone, photo, JSON.stringify(scope), JSON.stringify(details), now + reportLifetime)
    },
    visitPhoto(phone: string, photo: string, scope: CrewScope, now: number) {
      db.prepare('DELETE FROM crew_chat_visit_photos WHERE expires<=?').run(now)
      const row = db.prepare('SELECT scope,details FROM crew_chat_visit_photos WHERE phone=? AND photo=?').get(phone, photo)
      if (!row) return
      const stored = JSON.parse(String(row.scope)) as CrewScope
      if (sameCrewJob(scope, stored) && stored.evidenceVisitId === scope.evidenceVisitId)
        return JSON.parse(String(row.details)) as PendingVisitPhoto
    },
    reportPart(phone: string, scope: CrewScope, now: number) {
      db.prepare('DELETE FROM crew_chat_report_parts WHERE expires<=?').run(now)
      if (!scope.ticket) return
      const row = db
        .prepare('SELECT scope,part,at FROM crew_chat_report_parts WHERE phone=? AND ticket=?')
        .get(phone, scope.ticket)
      if (row && sameCrewJob(JSON.parse(String(row.scope)) as CrewScope, scope))
        return { part: JSON.parse(String(row.part)) as ReportPart, at: Number(row.at) }
    },
    stageReportPart(phone: string, scope: CrewScope, part: ReportPart, at: number) {
      if (!scope.ticket) return
      db.prepare('DELETE FROM crew_chat_report_parts WHERE expires<=?').run(at)
      db.prepare(
        'INSERT INTO crew_chat_report_parts VALUES(?,?,?,?,?,?) ON CONFLICT(phone,ticket) DO UPDATE SET scope=excluded.scope,part=excluded.part,at=excluded.at,expires=excluded.expires WHERE crew_chat_report_parts.at<=excluded.at',
      ).run(phone, scope.ticket, JSON.stringify(scope), JSON.stringify(part), at, at + reportLifetime)
    },
    clearReportPart(phone: string, scope: CrewScope, through: number) {
      if (scope.ticket)
        db.prepare('DELETE FROM crew_chat_report_parts WHERE phone=? AND ticket=? AND at<=?').run(
          phone,
          scope.ticket,
          through,
        )
    },
    recentVoicePrompt(phone: string, at: number) {
      const last = db
        .prepare(
          'SELECT crewScope,state FROM outbound WHERE phone=? AND submittedAt BETWEEN ? AND ? ORDER BY rowid DESC LIMIT 1',
        )
        .get(phone, at - 300_000, at)
      if (!last?.crewScope || !['submitted', 'delivered', 'read'].includes(String(last.state))) return
      const latest = JSON.parse(String(last.crewScope)) as CrewScope
      if (!latest?.draftToken) return
      const prompts = db
        .prepare(
          "SELECT count(*) AS n FROM outbound WHERE phone=? AND submittedAt BETWEEN ? AND ? AND json_extract(crewScope,'$.draftToken') IS NOT NULL AND state IN ('submitted','delivered','read')",
        )
        .get(phone, at - 300_000, at)
      return prompts?.n === 1 ? latest : undefined
    },
    quoted(phone: string, providerId: string) {
      const row = db
        .prepare(
          "SELECT crewScope FROM outbound WHERE phone=? AND provider=? AND state IN ('submitted','delivered','read')",
        )
        .get(phone, providerId)
      return row?.crewScope ? (JSON.parse(String(row.crewScope)) as CrewScope) : undefined
    },
    rememberQuestion(bundle: string, phone: string, scope: CrewScope, expires: number) {
      db.prepare('DELETE FROM crew_chat_questions WHERE expires<=?').run(expires - 86_400_000)
      db.prepare('INSERT OR IGNORE INTO crew_chat_questions VALUES(?,?,?,?)').run(
        bundle,
        phone,
        JSON.stringify(scope),
        expires,
      )
    },
    question(bundle: string) {
      const r = db.prepare('SELECT phone,scope,expires FROM crew_chat_questions WHERE bundle=?').get(bundle)
      return r
        ? { phone: String(r.phone), scope: JSON.parse(String(r.scope)) as CrewScope, expires: Number(r.expires) }
        : undefined
    },
    selected(phone: string, member: ContractorId) {
      return db
        .prepare('SELECT ticket,assignment,selectedAt,roster FROM crew_chat_selected WHERE phone=? AND member=?')
        .get(phone, member) as
        | { ticket: TicketId; assignment: string; selectedAt: number; roster: string | null }
        | undefined
    },
    select(phone: string, member: ContractorId, ticket: TicketId, assignment: string, at: number, roster: string) {
      db.prepare(
        'INSERT INTO crew_chat_selected(phone,member,ticket,assignment,selectedAt,roster) VALUES(?,?,?,?,?,?) ON CONFLICT(phone) DO UPDATE SET member=excluded.member,ticket=excluded.ticket,assignment=excluded.assignment,selectedAt=excluded.selectedAt,roster=excluded.roster WHERE crew_chat_selected.selectedAt<=excluded.selectedAt',
      ).run(phone, member, ticket, assignment, at, roster)
    },
    draft(phone: string, token: string, scope: CrewScope, command: string, expires: number) {
      db.prepare('DELETE FROM crew_chat_drafts WHERE expires<=?').run(expires - 300_000)
      db.prepare('INSERT OR REPLACE INTO crew_chat_drafts VALUES(?,?,?,?,?)').run(
        phone,
        token,
        JSON.stringify(scope),
        command,
        expires,
      )
    },
    readDraft(phone: string, token: string, now: number) {
      const row = db
        .prepare('SELECT scope,command FROM crew_chat_drafts WHERE phone=? AND token=? AND expires>?')
        .get(phone, token, now)
      return row ? { scope: JSON.parse(String(row.scope)) as CrewScope, command: String(row.command) } : undefined
    },
    clearDraft(phone: string, token: string) {
      db.prepare('DELETE FROM crew_chat_drafts WHERE phone=? AND token=?').run(phone, token)
    },
  }
}
