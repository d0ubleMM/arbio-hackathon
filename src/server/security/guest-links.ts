import { createHash, createHmac, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { GuestId, ReservationId } from '@core/contracts'
import { PrivateSqliteDatabase } from '../../shared/private-sqlite-file'

/** Only the server key and a per-stay nonce together can reconstruct a guest's link. */
export function openGuestLinks(path: string, secret: string) {
  const db = path === ':memory:' ? new DatabaseSync(path) : new PrivateSqliteDatabase(path)
  db.exec('CREATE TABLE IF NOT EXISTS links(stay TEXT PRIMARY KEY, nonce TEXT NOT NULL, digest TEXT UNIQUE NOT NULL)')
  if (
    !db
      .prepare('PRAGMA table_info(links)')
      .all()
      .some((column) => column.name === 'guest')
  )
    db.exec('ALTER TABLE links ADD COLUMN guest TEXT')
  const key = createHmac('sha256', secret).update('guest-link:v1').digest()
  const sign = (id: string, nonce: string) =>
    createHmac('sha256', key)
      .update(JSON.stringify([id, nonce]))
      .digest('base64url')
  const digest = (token: string) => createHash('sha256').update(token).digest('hex')
  return {
    issue(id: ReservationId, guest: GuestId) {
      const row = db.prepare('SELECT nonce,digest,guest FROM links WHERE stay=?').get(id)
      if (row?.guest === guest) {
        const token = sign(id, String(row.nonce))
        if (digest(token) === row.digest) return token
      }
      const nonce = randomBytes(32).toString('hex')
      const token = sign(id, nonce)
      db.prepare(
        'INSERT INTO links(stay,nonce,digest,guest) VALUES(?,?,?,?) ON CONFLICT(stay) DO UPDATE SET nonce=excluded.nonce,digest=excluded.digest,guest=excluded.guest',
      ).run(id, nonce, digest(token), guest)
      return token
    },
    find(hash: string): { reservationId: ReservationId; guestId: GuestId } | undefined {
      const row = db.prepare('SELECT stay,nonce,guest FROM links WHERE digest=?').get(hash)
      if (row?.guest && digest(sign(String(row.stay), String(row.nonce))) === hash)
        return { reservationId: row.stay as ReservationId, guestId: row.guest as GuestId }
    },
    forget(hash: string) {
      db.prepare('DELETE FROM links WHERE digest=?').run(hash)
    },
    close() {
      db.close()
    },
  }
}
