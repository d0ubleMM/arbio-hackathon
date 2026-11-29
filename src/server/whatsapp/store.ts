import type { CallbackNotice } from '../phone-handoff'
import { createHash, randomBytes } from 'node:crypto'
import { crewChatState,type CrewScope } from './crew-state'
import { DatabaseSync } from 'node:sqlite'
import { PrivateSqliteDatabase } from '../../shared/private-sqlite-file'
import type { AgentMessageSent, CaseId, ReservationId } from '@core/contracts'

export const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex')
export type Peer = { phone: string; stay: ReservationId; guest: string; seen: number }
type Row = {
  ref: string
  phone: string
  stay: string
  body: string
  caseId: CaseId | null
  attempt: number
  claim: string | null
  arrival: string | null
  confirmationRequest: string | null
  pinRequest: string | null
  askKey: string | null
  answerStep: string | null
  reason: string | null
  crewScope: string | null
  crewExpires: number | null
  emergencyUntil: number | null
}
export function callbackNotice(row: { pinRequest?: unknown; confirmationRequest?: unknown }): CallbackNotice | undefined {
  if (typeof row.confirmationRequest === 'string') return { kind: 'confirmation', requestId: row.confirmationRequest }
  if (typeof row.pinRequest === 'string') return { kind: 'invitation', requestId: row.pinRequest }
}
export function openWhatsAppStore(path: string) {
  const db = path === ':memory:' ? new DatabaseSync(path) : new PrivateSqliteDatabase(path)
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS invites(hash TEXT PRIMARY KEY,stay TEXT NOT NULL,guest TEXT NOT NULL,expires INTEGER NOT NULL,used TEXT);
    CREATE TABLE IF NOT EXISTS peers(phone TEXT PRIMARY KEY,stay TEXT UNIQUE NOT NULL,guest TEXT NOT NULL,seen INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY,phone TEXT NOT NULL,stay TEXT NOT NULL,startSeq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS outbound(ref TEXT PRIMARY KEY,phone TEXT NOT NULL,stay TEXT NOT NULL,body TEXT NOT NULL,caseId TEXT,
      state TEXT NOT NULL DEFAULT 'queued',provider TEXT,attempt INTEGER NOT NULL DEFAULT 0,retryAt INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS outbound_state ON outbound(state,retryAt);
    CREATE UNIQUE INDEX IF NOT EXISTS provider_idx ON outbound(provider) WHERE provider IS NOT NULL;
    CREATE TABLE IF NOT EXISTS inbound(ref TEXT PRIMARY KEY,body TEXT NOT NULL,received INTEGER NOT NULL,
      processed INTEGER NOT NULL DEFAULT 0,attempt INTEGER NOT NULL DEFAULT 0,retryAt INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS inbound_ready ON inbound(processed,retryAt);
    CREATE TABLE IF NOT EXISTS cursor(seq INTEGER NOT NULL);
    INSERT INTO cursor SELECT 0 WHERE NOT EXISTS(SELECT 1 FROM cursor);`)
  if (
    !db
      .prepare('PRAGMA table_info(outbound)')
      .all()
      .some((column) => column.name === 'claim')
  )
    db.exec('ALTER TABLE outbound ADD COLUMN claim TEXT')
  if (
    !db
      .prepare('PRAGMA table_info(outbound)')
      .all()
      .some((column) => column.name === 'reason')
  )
    db.exec('ALTER TABLE outbound ADD COLUMN reason TEXT')
  db.exec("UPDATE outbound SET state='uncertain' WHERE state='sending'")
  if (
    !db
      .prepare('PRAGMA table_info(chats)')
      .all()
      .some((column) => column.name === 'guest')
  ) {
    db.exec('ALTER TABLE chats ADD COLUMN guest TEXT')
    db.exec('UPDATE chats SET guest=(SELECT guest FROM peers WHERE peers.stay=chats.stay AND peers.phone=chats.phone)')
  }
  if (!db.prepare('PRAGMA table_info(outbound)').all().some(c => c.name === 'arrival'))
    db.exec('ALTER TABLE outbound ADD COLUMN arrival TEXT')
  if (!db.prepare('PRAGMA table_info(outbound)').all().some(c => c.name === 'submittedAt'))
    db.exec('ALTER TABLE outbound ADD COLUMN submittedAt INTEGER')
  if (!db.prepare('PRAGMA table_info(outbound)').all().some(c => c.name === 'reviewed'))
    db.exec('ALTER TABLE outbound ADD COLUMN reviewed INTEGER NOT NULL DEFAULT 0')
  if (!db.prepare('PRAGMA table_info(outbound)').all().some(c => c.name === 'askKey'))
    db.exec('ALTER TABLE outbound ADD COLUMN askKey TEXT')
  db.exec("UPDATE outbound SET state='held' WHERE state='cancelled' AND reason='handset_changed'")
  for(const [column,type] of [['crewScope','TEXT'],['crewExpires','INTEGER'],['pinRequest','TEXT'],['confirmationRequest','TEXT'],['answerStep','TEXT'],['deliveredAt','INTEGER'],['emergencyUntil','INTEGER']]) {
    if(!db.prepare('PRAGMA table_info(outbound)').all().some(c=>c.name===column)) db.exec('ALTER TABLE outbound ADD COLUMN '+column+' '+type)
  }
  if (!db.prepare('PRAGMA table_info(inbound)').all().some(c => c.name === 'verificationAttempted'))
    db.exec('ALTER TABLE inbound ADD COLUMN verificationAttempted INTEGER NOT NULL DEFAULT 0')
  if (!db.prepare('PRAGMA table_info(invites)').all().some(c => c.name === 'selfService'))
    db.exec('ALTER TABLE invites ADD COLUMN selfService INTEGER NOT NULL DEFAULT 0')
  const pairedStay = (stay: ReservationId, guest: string) =>
    db.prepare('SELECT phone FROM peers WHERE stay=? AND guest=?').get(stay,guest)?.phone as string | undefined
  const peer = (phone: string) => db.prepare('SELECT * FROM peers WHERE phone=?').get(phone) as Peer | undefined
  return {
    peer,
    pairedStay,
    crew:crewChatState(db),
    enqueueCrew(key:string,phone:string,body:string,scope:CrewScope,expires:number){
      db.prepare("INSERT OR IGNORE INTO outbound(ref,phone,stay,body,crewScope,crewExpires) VALUES(?,?,'',?,?,?)").run(fingerprint(key),phone,body,JSON.stringify(scope),expires)
    },
    accept(key: string, body: string, now: number, emergency?: { key: string; phone: string; text: string; until: number }) {
      db.prepare('DELETE FROM inbound WHERE processed=1 AND received < ?').run(now - 2 * 86_400_000)
      const insert = db.prepare('INSERT OR IGNORE INTO inbound(ref,body,received) VALUES(?,?,?)')
      if (!emergency) { insert.run(key, body, now); return }
      // The signed inbound and its reply survive a crash together. A replay cannot change the reply.
      db.exec('BEGIN IMMEDIATE')
      try {
        if (insert.run(key, body, now).changes === 1) {
          db.prepare("INSERT OR IGNORE INTO outbound(ref,phone,stay,body,emergencyUntil) VALUES(?,?,'',?,?)")
            .run(fingerprint(emergency.key), emergency.phone, emergency.text, emergency.until)
        }
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    readyEmergencies(now: number) {
      return db.prepare(`SELECT o.* FROM outbound o WHERE o.emergencyUntil IS NOT NULL AND o.state='queued'
        AND o.retryAt<=? AND NOT EXISTS (SELECT 1 FROM outbound prior WHERE prior.phone=o.phone
        AND prior.emergencyUntil IS NOT NULL AND prior.rowid<o.rowid AND prior.state IN ('queued','sending'))
        ORDER BY o.rowid LIMIT 16`).all(now) as Row[]
    },
    inbox(now: number) {
      return db
        .prepare(
          'SELECT ref,body,attempt,received FROM inbound WHERE processed=0 AND retryAt<=? ORDER BY rowid LIMIT 16',
        )
        .all(now) as { ref: string; body: string; attempt: number; received: number }[]
    },
    beginVerificationAttempt(ref: string) {
      return db.prepare('UPDATE inbound SET verificationAttempted=1 WHERE ref=? AND processed=0 AND verificationAttempted=0').run(ref).changes === 1
    },
    received(ref: string) {
      db.prepare("UPDATE inbound SET processed=1,body='' WHERE ref=?").run(ref)
    },
    defer(ref: string, at: number) {
      db.prepare('UPDATE inbound SET attempt=attempt+1,retryAt=? WHERE ref=?').run(at, ref)
    },
    invite(stay: ReservationId, guest: string, now: number, selfService = false) {
      db.prepare('DELETE FROM invites WHERE expires<=?').run(now)
      const code = randomBytes(18).toString('base64url')
      db.prepare('INSERT INTO invites(hash,stay,guest,expires,selfService) VALUES(?,?,?,?,?)').run(
        fingerprint(code),
        stay,
        guest,
        now + 86_400_000,
        Number(selfService),
      )
      return code
    },
    bind(
      code: string,
      phone: string,
      now: number,
      valid: (stay: ReservationId, guest: string) => boolean,
      seq: number,
      lastMessageAt = now,
    ) {
      const h = fingerprint(code)
      db.exec('BEGIN IMMEDIATE')
      try {
        const r = db.prepare('SELECT * FROM invites WHERE hash=? AND expires>?').get(h, now)
        const ok =
          !!r &&
          (!r.used || r.used === phone) &&
          (!r.selfService || !db.prepare('SELECT 1 FROM peers WHERE stay=? AND guest=? AND phone<>?').get(r.stay,r.guest,phone)) &&
          valid(r.stay as ReservationId, String(r.guest)) &&
          (!r.used || (peer(phone)?.stay === r.stay && peer(phone)?.guest === r.guest))
        if (ok) {
          // A handset paired again later must receive a fresh question before it can authorize anything.
          db.prepare(`UPDATE outbound SET askKey=NULL,answerStep=NULL WHERE askKey IS NOT NULL
            AND state IN ('submitted','delivered','read','sending','uncertain') AND EXISTS (
            SELECT 1 FROM peers p WHERE p.phone=outbound.phone AND p.stay=outbound.stay AND
            (p.phone=? OR p.stay=?) AND NOT (p.phone=? AND p.stay=? AND p.guest=?))`).run(phone,r.stay,phone,r.stay,r.guest)
          db.prepare(
            `UPDATE outbound SET state='held',reason='handset_changed'
            WHERE (state='queued' OR (state='held' AND reason='window')) AND stay<>'' AND EXISTS (
            SELECT 1 FROM peers p WHERE p.phone=outbound.phone AND p.stay=outbound.stay
            AND (p.phone=? OR p.stay=?) AND NOT (p.phone=? AND p.stay=? AND p.guest=?))`,
          ).run(phone, r.stay, phone, r.stay, r.guest)
          db.prepare('UPDATE chats SET phone=?,startSeq=? WHERE stay=? AND guest=? AND phone<>?').run(
            phone,
            seq,
            r.stay,
            r.guest,
            phone,
          )
          db.prepare('DELETE FROM peers WHERE (phone=? OR stay=?) AND NOT (phone=? AND stay=?)').run(
            phone,
            r.stay,
            phone,
            r.stay,
          )
          db.prepare(
            'INSERT INTO peers VALUES(?,?,?,?) ON CONFLICT(phone) DO UPDATE SET guest=excluded.guest,seen=excluded.seen',
          ).run(phone, r.stay, r.guest, lastMessageAt)
          db.prepare('UPDATE invites SET used=? WHERE hash=?').run(phone, h)
          db.prepare('DELETE FROM invites WHERE stay=? AND hash<>?').run(r.stay, h)
        }
        db.exec('COMMIT')
        return ok
      } catch (e) {
        db.exec('ROLLBACK')
        throw e
      }
    },
    touch(phone: string, at: number) {
      db.prepare('UPDATE peers SET seen=max(?,seen) WHERE phone=?').run(at, phone)
    },
    chat(id: CaseId, p: Peer, seq: number) {
      db.prepare('INSERT OR IGNORE INTO chats(id,phone,stay,startSeq,guest) VALUES(?,?,?,?,?)').run(
        id,
        p.phone,
        p.stay,
        seq,
        p.guest,
      )
    },
    destination(id: CaseId, seq: number) {
      return db
        .prepare(
          'SELECT p.* FROM chats c JOIN peers p ON p.phone=c.phone AND p.stay=c.stay AND p.guest=c.guest WHERE c.id=? AND c.startSeq<?',
        )
        .get(id, seq) as Peer | undefined
    },
    useGuestCamera(ref: string, askKey: string) {
      db.prepare("UPDATE outbound SET askKey='live',body='' WHERE ref=? AND askKey=? AND state='queued'").run(ref, askKey)
    },
    hasReply(key: string) {
      return !!db.prepare('SELECT 1 FROM outbound WHERE ref=?').get(fingerprint(key))
    },
    associateEmergency(key: string, caseId: CaseId) {
      db.prepare('UPDATE outbound SET caseId=? WHERE ref=? AND emergencyUntil IS NOT NULL AND caseId IS NULL')
        .run(caseId, fingerprint(key))
    },
    cameraOffers(phone: string, stay: ReservationId, at: number, provider?: string): CaseId[] {
      // A lost delivery can be re-requested. Exclude offers submitted after this inbound message.
      const rows = db.prepare(`SELECT caseId FROM outbound WHERE phone=? AND stay=? AND askKey='live'
        AND caseId IS NOT NULL AND submittedAt<=? AND state<>'cancelled'
        AND (reason IS NULL OR reason<>'handset_changed') AND (? IS NULL OR provider=?)
        GROUP BY caseId ORDER BY MAX(submittedAt) DESC, MAX(rowid) DESC`).all(phone, stay, at, provider ?? null, provider ?? null)
      return rows.map(row => String(row.caseId) as CaseId)
    },
    // A numbered choice is meaningful only inside a menu actually submitted to this handset.
    cameraSelection(phone: string, stay: ReservationId, at: number, number: number, quote?: string): {caseId?:CaseId} | undefined {
      const available = `FROM outbound WHERE phone=? AND stay=? AND submittedAt<=?
        AND state IN ('submitted','delivered','read')`
      const menu = quote
        ? db.prepare('SELECT askKey,body '+available+' AND provider=?').get(phone,stay,at,quote)
        : db.prepare('SELECT askKey,body '+available+' ORDER BY submittedAt DESC,rowid DESC LIMIT 1').get(phone,stay,at)
      if (!menu || typeof menu.askKey !== 'string') return
      const group = /^live-choice\/([a-f0-9]+)\/[0-9]+$/u.exec(menu.askKey)?.[1]
      if (!group && menu.askKey !== 'live-choice') return
      const index = number - 1
      const offset = Math.floor(index / 8) * 8
      // Include the page in a quoted choice. Unquoted responses may select any submitted page in the latest menu.
      const pageKey = group ? 'live-choice/'+group+'/'+offset : 'live-choice'
      if (quote && pageKey !== menu.askKey) return {}
      const page = menu.askKey === pageKey ? menu
        : db.prepare('SELECT body '+available+' AND askKey=?').get(phone,stay,at,pageKey)
      const ids: CaseId[] = page && typeof page.body === 'string' ? JSON.parse(page.body) : []
      return { caseId: ids[group ? index-offset : index] }
    },
    callbackInvitation(phone: string, stay: ReservationId, caseId: CaseId, at: number): CallbackNotice | undefined {
      const sent = db.prepare(`SELECT pinRequest FROM outbound WHERE phone=? AND stay=? AND caseId=? AND pinRequest IS NOT NULL
        AND state IN ('submitted','delivered','read') AND submittedAt<=? AND submittedAt>? ORDER BY rowid DESC LIMIT 1`)
        .get(phone, stay, caseId, at, at-30*60_000)
      return sent && callbackNotice(sent)
    },
    prompt(phone: string, stay: string, at:number, provider?: string) {
      const base = "SELECT ref,caseId,arrival,askKey,answerStep,pinRequest,confirmationRequest,state,deliveredAt FROM outbound WHERE phone=? AND stay=? AND state IN ('submitted','delivered','read','sending','uncertain')"
      const row = provider ? db.prepare(base+' AND provider=? AND submittedAt<=?').get(phone,stay,provider,at) :
        db.prepare(base+' AND submittedAt<=? ORDER BY rowid DESC LIMIT 1').get(phone,stay,at)
      if (!row?.caseId) return undefined
      return {
        ref: String(row.ref),
        // A signed reply quoting this provider message proves the guest received it even if
        // the provider's asynchronous delivery receipt has not arrived yet.
        delivered: !!provider || (typeof row.deliveredAt === 'number' && row.deliveredAt <= at),
        answerStep: typeof row.answerStep === 'string' ? row.answerStep : null,
        callbackNotice: callbackNotice(row),
        ambiguous: row.state === 'sending' || row.state === 'uncertain',
        caseId: String(row.caseId) as CaseId,
        askKey: row.askKey ? String(row.askKey) : undefined,
        tag: row.arrival ? JSON.parse(String(row.arrival)) as AgentMessageSent['arrivalNotice'] : undefined,
      }
    },
    isAnswerPrompt(ref: string, phone: string, stay: string, caseId: CaseId, key: string) {
      return !!db.prepare("SELECT 1 FROM outbound WHERE ref=? AND phone=? AND stay=? AND caseId=? AND askKey=? AND state IN ('submitted','delivered','read')").get(ref,phone,stay,caseId,key)
    },
    latestAnswerStep(phone: string, stay: string, caseId: CaseId, askKey: string): string | null {
      const row = db.prepare(`SELECT answerStep FROM outbound WHERE phone=? AND stay=? AND caseId=? AND askKey=?
        AND state <> 'cancelled' AND (reason IS NULL OR reason <> 'handset_changed') ORDER BY rowid DESC LIMIT 1`).get(phone,stay,caseId,askKey)
      return typeof row?.answerStep === 'string' ? row.answerStep : null
    },
    enqueue(
      key: string,
      phone: string,
      stay: string,
      body: string,
      caseId: CaseId | null = null,
      claim: string | null = null,
      arrival?: AgentMessageSent['arrivalNotice'],
      askKey?:string,
      notice?: CallbackNotice,
      answerStep?: string | null,
    ) {
      db.prepare('INSERT OR IGNORE INTO outbound(ref,phone,stay,body,caseId,claim,arrival,askKey,pinRequest,confirmationRequest,answerStep) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
        fingerprint(key),
        phone,
        stay,
        body.slice(0, 3990),
        caseId,
        claim,
        arrival ? JSON.stringify(arrival) : null,
        askKey ?? null,
        notice?.kind === 'invitation' ? notice.requestId : null,
        notice?.kind === 'confirmation' ? notice.requestId : null,
        answerStep ?? null,
      )
    },
    cursor: () => Number(db.prepare('SELECT seq FROM cursor').get()!.seq),
    advance: (seq: number) => db.prepare('UPDATE cursor SET seq=max(seq,?)').run(seq),
    reopenWindows(cutoff: number) {
      db.prepare(`UPDATE outbound SET state='queued'
        WHERE state='held' AND reason='window' AND EXISTS (
          SELECT 1 FROM peers p WHERE p.phone=outbound.phone AND p.stay=outbound.stay AND p.seen>?
        )`).run(cutoff)
    },
    ready(now: number) {
      return db
        .prepare(
          `SELECT o.* FROM outbound o WHERE o.emergencyUntil IS NULL AND o.state='queued' AND o.retryAt<=? AND NOT EXISTS
       (SELECT 1 FROM outbound prior WHERE prior.phone=o.phone AND (prior.rowid<o.rowid OR prior.emergencyUntil IS NOT NULL) AND prior.state IN ('queued','sending'))
       ORDER BY o.rowid LIMIT 32`,
        )
        .all(now) as Row[]
    },
    sending(ref: string, at:number) {
      return db.prepare("UPDATE outbound SET state='sending',attempt=attempt+1,submittedAt=? WHERE ref=? AND state='queued'").run(at,ref).changes===1
    },
    retry(ref: string, when: number) {
      db.prepare("UPDATE outbound SET state='queued',retryAt=? WHERE ref=? AND state='sending'").run(when, ref)
    },
    uncertain(ref: string) {
      db.prepare("UPDATE outbound SET state='uncertain' WHERE ref=? AND state='sending'").run(ref)
    },
    cancel(ref: string) {
      db.prepare("UPDATE outbound SET state='cancelled' WHERE ref=?").run(ref)
    },
    hold(ref: string, reason = 'provider') {
      db.prepare("UPDATE outbound SET state='held',reason=? WHERE ref=?").run(reason, ref)
    },
    failedVisits() {
      return db.prepare(`SELECT ref,caseId,arrival FROM outbound WHERE reviewed=0 AND arrival IS NOT NULL
        AND state IN ('held','failed','uncertain')
        ORDER BY rowid LIMIT 32`).all() as {ref:string;caseId:CaseId;arrival:string}[]
    },
    reviewed(ref:string) { db.prepare('UPDATE outbound SET reviewed=1 WHERE ref=?').run(ref) },
    recoveredVisits() {
      return db.prepare("SELECT ref FROM outbound WHERE reviewed=1 AND state IN ('delivered','read') ORDER BY rowid LIMIT 32").all() as {ref:string}[]
    },
    reconciled(ref:string) {db.prepare('UPDATE outbound SET reviewed=2 WHERE ref=?').run(ref)},
    issues() {
      return db
        .prepare(
          `SELECT rowid AS id,caseId,state,reason,emergencyUntil IS NOT NULL AS emergency FROM outbound
           WHERE state IN ('held','failed','uncertain') ORDER BY emergency DESC,rowid DESC LIMIT 20`,
        )
        .all()
    },
    sent(ref: string, id: string, at:number) {
      db.prepare(
        "UPDATE outbound SET provider=?,submittedAt=COALESCE(submittedAt,?),state=CASE WHEN state IN ('delivered','read','failed') THEN state ELSE 'submitted' END WHERE ref=?",
      ).run(id, at, ref)
    },
    receipt(id: string, ref: string | undefined, phone: string, status: string, at:number) {
      const row = db
        .prepare(
          'SELECT ref,state,provider FROM outbound WHERE phone=? AND (provider=? OR (ref=? AND (provider IS NULL OR provider=?)))',
        )
        .get(phone, id, ref ?? '', id)
      if (!row || row.state === 'read' || (row.state === 'delivered' && status !== 'read')) return
      const state = ['read', 'delivered'].includes(status)
        ? status
        : ['rejected', 'undeliverable', 'failed'].includes(status)
          ? 'failed'
          : 'submitted'
      if (row.state === 'failed' && state === 'submitted') return
      db.prepare(`UPDATE outbound SET provider=?,state=?,submittedAt=COALESCE(submittedAt,?),
        deliveredAt=CASE WHEN ? IN ('delivered','read') THEN COALESCE(deliveredAt,?) ELSE deliveredAt END WHERE ref=?`).run(id, state, at, state, at, row.ref)
    },
    status() {
      return db
        .prepare('SELECT state,COUNT(*) AS count FROM outbound GROUP BY state')
        .all()
        .map((r) => ({ state: String(r.state), count: Number(r.count) }))
    },
    close: () => db.close(),
  }
}
export type WhatsAppStore = ReturnType<typeof openWhatsAppStore>
