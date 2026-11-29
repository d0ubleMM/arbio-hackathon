import { guardIssueOffers } from '../../core/service-recovery/guest-offers'
import { dueServiceWork, type ServiceDeps } from '../../core/service-recovery/service'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { PrivateSqliteDatabase } from '@shared/private-sqlite-file'
import { resolve } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import type { Engine } from '../../core/contracts/api'
import type { CaseOpened, EventEnvelope, NewEvent } from '../../core/contracts/events'
import { asId, isoTime, type CaseId, type Clock, type EffectId, type IdGenerator, type IdKinds, type IsoTime,
  type GuestId, type ReservationId, type StaffId, } from '../../core/contracts/ids'
import { guestOwnsCase } from '../../core/guest-access'
import type { Directory } from '../../core/contracts/reference'
import type { CaseState, WorldState } from '../../core/contracts/state'
import { stateApi } from '../../core/state'
import { mainCaseFact, mainCaseFor, MainOwnershipError, pilotTicketActor } from './main-ownership'
import { createWorkloadJournal } from './workload-operations'
import { createCallPresence } from './call-presence'
import { createRepairStorage } from './repair-storage'
import { decodeRow, encodeBatch, toRows } from '../store/event-codec'

type OpenCase = Pick<CaseOpened, 'reservationId' | 'unitId' | 'buildingId' | 'language'> & {
  channel?: 'web' | 'voice' | 'whatsapp'
  requestId?: string
}
type GrantRole = 'guest' | 'staff'
const hour = 3_600_000
const hash = (value: string) => createHash('sha256').update(value).digest()
const tokenShape = /^[A-Za-z0-9_-]{43}$/

// Identical event representation to the existing SQLite event store. A command holds the same database
// transaction for the current state, its events and its retry receipt (the async EventStore port has no CAS).
const tables = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA secure_delete = ON;
  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, at TEXT NOT NULL, type TEXT NOT NULL,
    actor TEXT NOT NULL, caused_by TEXT, payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS events_type ON events(type);
  CREATE TABLE IF NOT EXISTS pilot_commands (
    key BLOB PRIMARY KEY, first_seq INTEGER NOT NULL, last_seq INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS pilot_grants (
    role TEXT NOT NULL CHECK(role IN ('guest','staff')), hash BLOB NOT NULL, subject TEXT NOT NULL,
    expires INTEGER NOT NULL, guest TEXT, PRIMARY KEY(role, hash)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS pilot_rejected_voucher_sms (
    effect_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS pilot_legacy_case_guests (
    open_event TEXT PRIMARY KEY, guest TEXT NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS pilot_grants_expiry ON pilot_grants(expires);
  CREATE INDEX IF NOT EXISTS pilot_staff_sessions ON pilot_grants(subject,expires) WHERE role='staff';
`

function openDatabase(path: string) {
  const file = path === ':memory:' ? path : resolve(path)
  const db = file === ':memory:' ? new DatabaseSync(file, { timeout: 5000 }) : new PrivateSqliteDatabase(file, { timeout: 5000 })
  try {
    db.exec(tables)
    db.exec('BEGIN IMMEDIATE')
    if (!db.prepare('PRAGMA table_info(pilot_grants)').all().some(column => column.name === 'guest')) {
      db.exec('ALTER TABLE pilot_grants ADD COLUMN guest TEXT')
    }
    db.exec('COMMIT')
    return db
  } catch (error) { db.close(); throw error }
}

function fromDatabase(row: Record<string, SQLOutputValue>): EventEnvelope {
  const { seq, id, at, type, actor, causedBy, payload } = row
  if (typeof seq !== 'number' || typeof id !== 'string' || typeof at !== 'string' || typeof type !== 'string' ||
      typeof actor !== 'string' || typeof payload !== 'string' || (causedBy !== null && typeof causedBy !== 'string')) {
    throw new Error('Unreadable case ledger row')
  }
  return decodeRow({ seq, id, at, type, actor, causedBy, payload })
}

export function openPilotStore(path: string, options: { clock?: Clock } = {}) {
  const clock: Clock = options.clock ?? { now: () => new Date() }
  const ids: IdGenerator = { next<K extends keyof IdKinds>(kind: K) { return asId<IdKinds[K]>(kind + '_' + randomUUID()) } }
  const db = openDatabase(path)
  const callPresence = createCallPresence(db, clock)
  const repairs = createRepairStorage(db, clock)
  const workloadJournal = createWorkloadJournal(db)
  const rows = db.prepare('SELECT seq,id,at,type,actor,caused_by AS causedBy,payload FROM events WHERE seq > ? AND seq <= ? ORDER BY seq')
  const lastSeq = db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events')
  const insert = db.prepare('INSERT INTO events(seq,id,at,type,actor,caused_by,payload) VALUES (?,?,?,?,?,?,?)')
  const receipt = db.prepare('SELECT first_seq,last_seq FROM pilot_commands WHERE key = ?')
  const remember = db.prepare('INSERT INTO pilot_commands(key,first_seq,last_seq) VALUES(?,?,?)')
  const legacyOwner = db.prepare('SELECT guest FROM pilot_legacy_case_guests WHERE open_event=?')
  const recordLegacyOwner = db.prepare('INSERT OR IGNORE INTO pilot_legacy_case_guests(open_event,guest) VALUES(?,?)')
  let guestDirectory: Pick<Directory, 'getReservation' | 'snapshotGuestAt'> | undefined
  const addGrant = db.prepare('INSERT INTO pilot_grants(role,hash,subject,expires,guest) VALUES(?,?,?,?,?)')
  const lookup = db.prepare('SELECT subject,expires,guest FROM pilot_grants WHERE role=? AND hash=? AND expires>?')
  const remove = db.prepare('DELETE FROM pilot_grants WHERE role=? AND hash=?')
  const prune = db.prepare('DELETE FROM pilot_grants WHERE expires <= ?')

  let serviceDeps: ServiceDeps | undefined
  let projection = stateApi.empty()
  const caseLedger = new Map<CaseId, EventEnvelope[]>()
  function apply(entry: EventEnvelope) {
    if (entry.seq !== projection.seq + 1) throw new Error('Gap in the case event ledger')
    const p = entry.payload
    if (p.type === 'case.opened' && p.guestId === undefined && guestDirectory) {
      let owner = legacyOwner.get(entry.id)?.guest
      if (typeof owner !== 'string') {
        recordLegacyOwner.run(entry.id,guestDirectory.snapshotGuestAt?.(p.reservationId,entry.at) ?? '')
        owner = legacyOwner.get(entry.id)?.guest
      }
      const guestId = typeof owner === 'string' && owner ? asId<GuestId>(owner) : null
      projection = stateApi.apply(projection,{...entry,payload:{...p,guestId}})
    } else projection = stateApi.apply(projection, entry)
    for (const caseId of stateApi.refsOf(entry.payload, projection).caseIds) {
      const list = caseLedger.get(caseId)
      if (list) list.push(entry)
      else caseLedger.set(caseId, [entry])
    }
  }
  function refresh() {
    // Read one immutable prefix. Materialize each page before a legacy fold may write its original owner.
    const end = Number(lastSeq.get()?.seq)
    while (projection.seq < end) {
      const page = rows.all(projection.seq, Math.min(end,projection.seq + 256))
      if (!page.length) throw new Error('Gap in the case event ledger')
      for (const row of page) apply(fromDatabase(row))
    }
  }

  function bindGuestDirectory(directory: Pick<Directory, 'getReservation' | 'snapshotGuestAt'>) {
    guestDirectory = directory
    write(() => {
      projection = stateApi.empty()
      caseLedger.clear()
      refresh()
    })
  }
  function guestCanAccessCase(cs: CaseState | undefined, reservationId: ReservationId): cs is CaseState {
    return !!cs && (guestDirectory ? guestOwnsCase(cs,guestDirectory.getReservation(reservationId)) : cs.reservationId === reservationId)
  }

  function write<T>(fn: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  // Recheck at commit, including work started before another request transferred the case.
  function afterTransfers(events: NewEvent[]): NewEvent[] {
    const transferring = new Set<CaseId>()
    const yielded = (id: CaseId) => transferring.has(id) || Boolean(mainCaseFor(projection.cases[id]))
    return events.filter(({ actor, payload }) => {
      if (payload.type === 'facts.asserted' && payload.assertions.some(f => f.key === mainCaseFact)) {
        if (actor.kind !== 'system' || actor.component !== pilotTicketActor.component || payload.source !== 'lookup' ||
            payload.assertions.length !== 1 || payload.assertions[0].provenance !== 'system' ||
            typeof payload.assertions[0].value !== 'string' || !payload.assertions[0].value || yielded(payload.caseId))
          throw new MainOwnershipError(409)
        transferring.add(payload.caseId)
      }
      if (payload.type === 'question.answered') {
        const question = projection.questions[payload.questionId]
        if (question?.bundleKey.startsWith('service/voucher/') && question.caseIds.some(yielded)) throw new MainOwnershipError(409)
      }
      if (payload.type === 'ticket.created' && payload.caseIds.some(yielded)) throw new MainOwnershipError(409)
      if ('caseId' in payload && payload.caseId && yielded(payload.caseId)) {
        if (actor.kind === 'guest' || actor.kind === 'staff') throw new MainOwnershipError(409)
        if (payload.type === 'agent.message_sent' || payload.type === 'staff.message_sent') return false
      }
      if (payload.type === 'outbound.requested' && payload.to.kind === 'guest') {
        const stay = payload.to.reservationId
        if (payload.relatesTo.caseId) return !yielded(payload.relatesTo.caseId)
        return !Object.values(projection.cases).some(c => c.reservationId === stay && yielded(c.id))
      }
      return true
    })
  }

  function append(make: () => NewEvent[], requestId?: string): EventEnvelope[] {
    if (requestId !== undefined && (!requestId.trim() || requestId.length > 2048)) throw new Error('Invalid operation ID')
    const key = requestId === undefined ? undefined : hash(requestId)
    let fresh = false
    const batch = write(() => {
      refresh()
      if (key) {
        const prior = receipt.get(key)
        if (prior) {
          if (typeof prior.first_seq !== 'number' || typeof prior.last_seq !== 'number') throw new Error('Invalid operation receipt')
          return rows.all(prior.first_seq - 1, prior.last_seq).map(fromDatabase)
        }
      }
      const pending = guardIssueOffers(projection, afterTransfers(make()))
      const at = isoTime(clock.now())
      const rowsToEvents = (events: NewEvent[], seq: number) => toRows(encodeBatch(events, at), ids, seq).map(row => {
        insert.run(row.seq, row.id, row.at, row.type, row.actor, row.causedBy, row.payload)
        return decodeRow(row)
      })
      const appended = rowsToEvents(pending, projection.seq)
      if (serviceDeps && appended.length) {
        // Project within this SQLite transaction. Receipt, guest input and the derived service work
        // commit together. A retry or another pilot process sees the previous grant and callback.
        let current = projection
        const touched = new Set<CaseId>()
        for (const event of appended) {
          current = stateApi.apply(current, event)
          for (const id of stateApi.refsOf(event.payload, current).caseIds) touched.add(id)
        }
        for (let step = 0; step < 12; step++) {
          const next = dueServiceWork(current, serviceDeps, c => touched.has(c.id) && !mainCaseFor(c))
          if (!next.length) break
          const derived = rowsToEvents(next, current.seq)
          appended.push(...derived)
          for (const event of derived) current = stateApi.apply(current, event)
        }
      }
      if (key) remember.run(key, projection.seq + 1, projection.seq + appended.length)
      fresh = true
      return appended
    })
    if (fresh) for (const event of batch) apply(event)
    return structuredClone(batch)
  }

  /** The builder sees the latest committed state under the exclusive writer lock. No async work inside it.
   * Scope requestId to the operation, audience and resource. A retry returns its original event envelopes. */
  async function transact(build: (current: WorldState) => NewEvent[], requestId?: string) {
    return append(() => build(structuredClone(projection)), requestId)
  }
  const engine: Pick<Engine, 'world' | 'eventsOfCase' | 'submit'> = {
    world() { refresh(); return structuredClone(projection) },
    eventsOfCase(caseId) { refresh(); return structuredClone(caseLedger.get(caseId) ?? []) },
    async submit(events, when) { return append(() => when && !when(structuredClone(projection)) ? [] : events) },
  }
  async function openCase(input: OpenCase, beforeCreate?: () => void): Promise<CaseId> {
    const channel = input.channel ?? 'voice'
    const guestId = guestDirectory?.getReservation(input.reservationId)?.guestId
    if (guestDirectory && !guestId) throw new MainOwnershipError(409)
    const requestId = input.requestId && JSON.stringify(['openCase', input.reservationId, input.requestId])
    const batch = append(() => {
      beforeCreate?.()
      return [{
        actor: { kind: 'guest', reservationId: input.reservationId },
        payload: { type: 'case.opened', caseId: ids.next('case'), reservationId: input.reservationId,
          unitId: input.unitId, buildingId: input.buildingId, language: input.language, channel, ...(guestDirectory && {guestId:guestId ?? null}) },
      }]
    }, requestId)
    const event = batch[0]?.payload
    if (event?.type !== 'case.opened' || event.reservationId !== input.reservationId || event.unitId !== input.unitId ||
        event.buildingId !== input.buildingId || event.channel !== channel || event.language !== input.language) {
      throw new Error('Case operation ID was already used for another request')
    }
    if (guestDirectory && !guestCanAccessCase(projection.cases[event.caseId],input.reservationId)) throw new MainOwnershipError(409)
    return event.caseId
  }

  function issue(role: GrantRole, subject: string, expiresAt?: IsoTime) {
    const now = clock.now().getTime()
    const expires = expiresAt === undefined ? now + (role === 'staff' ? 8 : 24) * hour : Date.parse(expiresAt)
    if (!subject.trim() || !Number.isFinite(expires) || expires <= now) throw new Error('Invalid grant or expiration')
    const guest = role === 'guest' && guestDirectory ? guestDirectory.getReservation(asId<ReservationId>(subject))?.guestId : undefined
    if (role === 'guest' && guestDirectory && !guest) throw new Error('Unknown booking guest')
    const token = randomBytes(32).toString('base64url')
    write(() => {
      prune.run(now)
      if (role === 'staff') callPresence.prune()
      addGrant.run(role, hash(token), subject, expires, guest ?? null)
    })
    return { token, expiresAt: isoTime(new Date(expires)) }
  }
  function verify(role: GrantRole, token: string) {
    if (typeof token !== 'string' || !tokenShape.test(token)) return
    const row = lookup.get(role, hash(token), clock.now().getTime())
    if (!row || typeof row.subject !== 'string' || typeof row.expires !== 'number') return
    if (role === 'guest' && guestDirectory && (!row.guest || row.guest !== guestDirectory.getReservation(asId<ReservationId>(row.subject))?.guestId)) return
    return { subject: row.subject, expiresAt: isoTime(new Date(row.expires)) }
  }
  function revoke(role: GrantRole, token: string) {
    if (typeof token === 'string' && tokenShape.test(token)) remove.run(role, hash(token))
  }
  const tokens = {
    issueGuestToken: (reservationId: ReservationId, expiresAt?: IsoTime) => issue('guest', reservationId, expiresAt),
    verifyGuestToken(token: string) {
      const grant = verify('guest', token)
      return grant && { reservationId: asId<ReservationId>(grant.subject), expiresAt: grant.expiresAt }
    },
    revokeGuestToken: (token: string) => revoke('guest', token),
    issueStaffSession(staffId: StaffId, expiresAt?: IsoTime) {
      const grant = issue('staff', staffId, expiresAt)
      return { sessionId: grant.token, expiresAt: grant.expiresAt }
    },
    verifyStaffSession(token: string) {
      const grant = verify('staff', token)
      return grant && { staffId: asId<StaffId>(grant.subject), expiresAt: grant.expiresAt }
    },
    revokeStaffSubject(staffId: StaffId) {
      db.prepare("DELETE FROM pilot_grants WHERE role='staff' AND subject=?").run(staffId)
    },
    hasActiveStaffSession(staffId: StaffId) {
      return Boolean(db.prepare("SELECT 1 FROM pilot_grants WHERE role='staff' AND subject=? AND expires>? LIMIT 1").get(staffId, clock.now().getTime()))
    },
    revokeStaffSession: (token: string) => revoke('staff', token),
  }
  try { refresh() } catch (error) { db.close(); throw error }
  function configureServiceRecovery(deps: Omit<ServiceDeps, 'ids' | 'clock'>) {
    serviceDeps = { ...deps, ids, clock }
  }
  async function tickServiceRecovery() {
    const deps = serviceDeps
    if (deps) await transact(world => dueServiceWork(world, deps, c => !mainCaseFor(c)))
  }
  // Only a definite rejection can release the SMS cooldown. Keep the reservation in the hourly send budget.
  const rejectedVoucherSms = {
    record(effectId: EffectId) {
      const time = clock.now().getTime()
      db.prepare('DELETE FROM pilot_rejected_voucher_sms WHERE expires_at <= ?').run(time)
      db.prepare('INSERT OR IGNORE INTO pilot_rejected_voucher_sms VALUES (?, ?)').run(effectId, time + 3_600_000)
    },
    has(effectId: EffectId) {
      return Boolean(db.prepare('SELECT 1 FROM pilot_rejected_voucher_sms WHERE effect_id = ? AND expires_at > ?')
        .get(effectId, clock.now().getTime()))
    },
  }
  return { configureServiceRecovery, tickServiceRecovery, rejectedVoucherSms, engine, ids, clock, tokens, bindGuestDirectory, guestCanAccessCase, callPresence, repairs, workloadJournal, openCase, transact, revision() { refresh(); return projection.seq }, close() { if (db.isOpen) db.close() } }
}

export type PilotStore = ReturnType<typeof openPilotStore>
