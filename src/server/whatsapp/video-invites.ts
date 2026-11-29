import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { CaseId, GuestId, ReservationId, UnitId } from '@core/contracts'
import { PrivateSqliteDatabase } from '../../shared/private-sqlite-file'
import { guestCodeSpool } from './guest-code-spool'

export interface VideoInviteBinding {
  outboxRef: string
  caseId: CaseId
  reservationId: ReservationId
  guestId: GuestId
  unitId: UnitId
  phoneHash: string
}
type Issue = Omit<VideoInviteBinding, 'phoneHash'> & ({ phone: string } | { guestLinkHash: string })
type Validator = (binding: VideoInviteBinding) => boolean
type Session = { sessionId: string; sessionToken: string }
export type VideoInviteClaim =
  | { kind: 'start'; binding: VideoInviteBinding }
  | { kind: 'replay'; binding: VideoInviteBinding; session: Session }
  | { kind: 'pending' }
  | { kind: 'denied' }
type Row = VideoInviteBinding & {
  nonce: string
  expires: number
  state: 'ready' | 'starting' | 'started' | 'failed' | 'expired'
  attempt: string | null
  sessionId: string | null
  sealedToken: string | null
}
const lifetime = 15 * 60_000
const handoffLifetime = 2 * 60 * 60_000
const tokenFormat = /^[A-Za-z0-9_-]{43}$/
const attemptFormat = /^[A-Za-z0-9_-]{16,128}$/
const fields = ['caseId', 'reservationId', 'guestId', 'unitId', 'phoneHash'] as const

function bindingOf(row: Row): VideoInviteBinding {
  const { outboxRef, caseId, reservationId, guestId, unitId, phoneHash } = row
  return { outboxRef, caseId, reservationId, guestId, unitId, phoneHash }
}

/** An independent SQLite file. Reopening it never resets pending claims or opens the WhatsApp outbox. */
export function openVideoInvites(path: string, appSecret: string, now: () => number = Date.now, audience: 'whatsapp' | 'browser' = 'whatsapp') {
  if (!appSecret) throw new Error('Video invitations require the application secret')
  const db = path === ':memory:' ? new DatabaseSync(path) : new PrivateSqliteDatabase(path, { timeout: 3000 })
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS video_invites(
      outboxRef TEXT PRIMARY KEY, lookupHash TEXT UNIQUE NOT NULL, nonce TEXT NOT NULL,
      caseId TEXT NOT NULL, reservationId TEXT NOT NULL, guestId TEXT NOT NULL, unitId TEXT NOT NULL,
      phoneHash TEXT NOT NULL, expires INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'ready',
      attempt TEXT, sessionId TEXT, sealedToken TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS starting_video_per_case ON video_invites(caseId) WHERE state='starting';
    CREATE INDEX IF NOT EXISTS video_invite_expiry ON video_invites(expires) WHERE state<>'expired';
    CREATE TABLE IF NOT EXISTS video_audio_handoffs(
      lookupHash TEXT PRIMARY KEY, attempt TEXT NOT NULL, sessionId TEXT NOT NULL, ref TEXT UNIQUE NOT NULL,
      binding TEXT NOT NULL, expires INTEGER NOT NULL);`)
  const mac = (purpose: string, input: string) =>
    createHmac('sha256', appSecret)
      .update('arbio/' + audience + '/video-invite/v1/' + purpose + '\0' + input)
      .digest('base64url')
  const spool = guestCodeSpool(mac('key', 'replay'))
  const byRef = db.prepare('SELECT * FROM video_invites WHERE outboxRef=?')
  const byHash = db.prepare('SELECT * FROM video_invites WHERE lookupHash=?')
  const expire = db.prepare(`UPDATE video_invites SET state='expired', nonce='', caseId='', reservationId='',
    guestId='', unitId='', phoneHash='', attempt=NULL, sessionId=NULL, sealedToken=NULL
    WHERE state<>'expired' AND expires<=?`)
  if (!db.prepare('PRAGMA table_info(video_audio_handoffs)').all().some(column => column.name === 'audioSelection'))
    db.exec('ALTER TABLE video_audio_handoffs ADD COLUMN audioSelection TEXT')
  const saveHandoff = db.prepare(`INSERT OR IGNORE INTO video_audio_handoffs
    (lookupHash,attempt,sessionId,ref,binding,expires,audioSelection) VALUES(?,?,?,?,?,?,?)`)
  const pruneHandoffs = db.prepare('DELETE FROM video_audio_handoffs WHERE expires<=?')
  // Calls already started before this upgrade can outlive the original invitation.
  for (const row of db
    .prepare("SELECT * FROM video_invites WHERE state='started' AND expires+?>?")
    .all(handoffLifetime, now()) as unknown as (Row & { lookupHash: string })[]) {
    if (row.attempt && row.sessionId)
      saveHandoff.run(
        row.lookupHash,
        row.attempt,
        row.sessionId,
        randomUUID(),
        JSON.stringify(bindingOf(row)),
        row.expires + handoffLifetime,
        null,
      )
  }
  expire.run(now())
  pruneHandoffs.run(now())
  const mask = (outboxRef: string, phone: string | undefined) => {
    if (audience === 'browser') return phone && /^[a-f0-9]{64}$/.test(phone) ? mac('guest-link', outboxRef + '\0' + phone) : undefined
    const digits = phone?.replace(/^\+/, '')
    return digits && /^[1-9]\d{6,14}$/.test(digits) ? mac('peer', outboxRef + '\0' + digits) : undefined
  }
  const lookup = (token: string) =>
    db.isOpen && tokenFormat.test(token) ? (byHash.get(mac('lookup', token)) as Row | undefined) : undefined
  function transaction<T>(action: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = action()
      db.exec('COMMIT')
      return result
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
  function live(token: string, valid: Validator) {
    const row = lookup(token)
    if (!row || row.state === 'failed' || row.state === 'expired' || row.expires <= now()) return
    return valid(bindingOf(row)) && row.expires > now() ? row : undefined
  }
  function issue(input: Issue): string | undefined {
    const { outboxRef, caseId, reservationId, guestId, unitId } = input
    const ids = { outboxRef, caseId, reservationId, guestId, unitId }
    const phoneHash = mask(outboxRef, 'phone' in input ? input.phone : input.guestLinkHash)
    if (!phoneHash || Object.values(ids).some((id) => typeof id !== 'string' || !id || id.length > 256))
      return
    const binding = { ...ids, phoneHash }
    return transaction(() => {
      const at = now()
      // Keep a minimal tombstone. A delayed outbox retry must never mint a fresh invitation.
      expire.run(at)
      pruneHandoffs.run(at)
      const row = byRef.get(ids.outboxRef) as Row | undefined
      if (row) {
        if (row.expires > at && row.state !== 'failed' && fields.every((k) => row[k] === binding[k]))
          return mac('token', row.nonce)
        return
      }
      const nonce = randomBytes(32).toString('base64url')
      const token = mac('token', nonce)
      db.prepare(
        `INSERT INTO video_invites(outboxRef,lookupHash,nonce,caseId,reservationId,guestId,unitId,phoneHash,expires)
        VALUES(?,?,?,?,?,?,?,?,?)`,
      ).run(
        ids.outboxRef,
        mac('lookup', token),
        nonce,
        ids.caseId,
        ids.reservationId,
        ids.guestId,
        ids.unitId,
        phoneHash,
        at + lifetime,
      )
      return token
    })
  }
  function claim(token: string, browserAttempt: string, valid: Validator): VideoInviteClaim {
    if (!attemptFormat.test(browserAttempt)) return { kind: 'denied' }
    return transaction(() => {
      const row = live(token, valid)
      if (!row) return { kind: 'denied' }
      const attempt = mac('attempt', browserAttempt)
      if (row.attempt && row.attempt !== attempt) return { kind: 'denied' }
      const binding = bindingOf(row)
      if (row.state === 'started') {
        const sessionToken =
          row.sealedToken && spool.open(row.sealedToken, mac('replay', token + ':' + attempt))
        return row.sessionId && sessionToken
          ? { kind: 'replay', binding, session: { sessionId: row.sessionId, sessionToken } }
          : { kind: 'denied' }
      }
      // The engine may have started before a worker crashed. Never lease or reissue that start.
      if (row.state === 'starting') return { kind: 'pending' }
      db.prepare(
        "UPDATE video_invites SET state='failed' WHERE caseId=? AND state='starting' AND expires<=?",
      ).run(row.caseId, now())
      if (db.prepare("SELECT 1 FROM video_invites WHERE caseId=? AND state='starting'").get(row.caseId))
        return { kind: 'denied' }
      db.prepare("UPDATE video_invites SET state='starting',attempt=? WHERE outboxRef=?").run(
        attempt,
        row.outboxRef,
      )
      return { kind: 'start', binding }
    })
  }
  function settle(token: string, browserAttempt: string, session: Session, audioSelection?: string | null) {
    if (
      !tokenFormat.test(token) ||
      !attemptFormat.test(browserAttempt) ||
      !session.sessionId ||
      !session.sessionToken
    )
      return false
    const attempt = mac('attempt', browserAttempt),
      hash = mac('lookup', token),
      aad = mac('replay', token + ':' + attempt)
    return transaction(() => {
      const row = byHash.get(hash) as Row | undefined
      if (!row || row.expires <= now() || row.attempt !== attempt) return false
      if (row.state === 'started')
        return (
          row.sessionId === session.sessionId &&
          !!row.sealedToken &&
          spool.open(row.sealedToken, aad) === session.sessionToken
        )
      if (row.state !== 'starting') return false
      db.prepare("UPDATE video_invites SET state='started',sessionId=?,sealedToken=? WHERE lookupHash=?").run(
        session.sessionId,
        spool.seal(session.sessionToken, aad),
        hash,
      )
      saveHandoff.run(hash, attempt, session.sessionId, randomUUID(), JSON.stringify(bindingOf(row)), now() + handoffLifetime,
        audioSelection === undefined ? null : JSON.stringify(audioSelection))
      return true
    })
  }
  return {
    issue,
    claim,
    settle,
    matchesPhone: (binding: VideoInviteBinding, phone: string | undefined) =>
      binding.phoneHash === mask(binding.outboxRef, phone),
    inspect(token: string, valid: Validator) {
      const row = live(token, valid)
      return row && bindingOf(row)
    },
    handoff(token: string, attempt: string, valid: Validator) {
      if (!db.isOpen || !tokenFormat.test(token) || !attemptFormat.test(attempt)) return
      const row = db
        .prepare(
          'SELECT binding,sessionId,ref,audioSelection FROM video_audio_handoffs WHERE lookupHash=? AND attempt=? AND expires>?',
        )
        .get(mac('lookup', token), mac('attempt', attempt), now())
      if (!row) return
      const binding = JSON.parse(String(row.binding)) as VideoInviteBinding
      if (valid(binding)) return {
        binding, sessionId: String(row.sessionId), ref: String(row.ref),
        audioSelection: typeof row.audioSelection === 'string' ? JSON.parse(row.audioSelection) as string | null : undefined,
      }
    },
    fail(token: string, browserAttempt: string) {
      if (!db.isOpen || !tokenFormat.test(token) || !attemptFormat.test(browserAttempt)) return
      db.prepare(
        "UPDATE video_invites SET state='failed' WHERE lookupHash=? AND state='starting' AND attempt=?",
      ).run(mac('lookup', token), mac('attempt', browserAttempt))
    },
    close: () => {
      if (db.isOpen) db.close()
    },
  }
}
export type VideoInvites = ReturnType<typeof openVideoInvites>
