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
  listed?: string[]
}
export function crewChatState(db: DatabaseSync | PrivateSqliteDatabase) {
  db.exec(`CREATE TABLE IF NOT EXISTS crew_chat_selected(phone TEXT PRIMARY KEY,member TEXT NOT NULL,ticket TEXT NOT NULL,assignment TEXT NOT NULL,selectedAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS crew_chat_questions(bundle TEXT PRIMARY KEY,phone TEXT NOT NULL,scope TEXT NOT NULL,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS crew_chat_drafts(phone TEXT PRIMARY KEY, token TEXT NOT NULL, scope TEXT NOT NULL, command TEXT NOT NULL, expires INTEGER NOT NULL);`)
  return {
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
        .prepare('SELECT ticket,assignment,selectedAt FROM crew_chat_selected WHERE phone=? AND member=?')
        .get(phone, member) as { ticket: TicketId; assignment: string; selectedAt: number } | undefined
    },
    select(phone: string, member: ContractorId, ticket: TicketId, assignment: string, at: number) {
      db.prepare(
        'INSERT INTO crew_chat_selected VALUES(?,?,?,?,?) ON CONFLICT(phone) DO UPDATE SET member=excluded.member,ticket=excluded.ticket,assignment=excluded.assignment,selectedAt=excluded.selectedAt WHERE crew_chat_selected.selectedAt<=excluded.selectedAt',
      ).run(phone, member, ticket, assignment, at)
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
