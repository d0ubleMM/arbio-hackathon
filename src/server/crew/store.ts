import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createCrewPush } from './push'
import { asId, type ContractorId } from '@core/contracts'

const digest = (token: string) => createHash('sha256').update(token).digest('hex')
export const SESSION_SECONDS = 12 * 3600

export function crewStore(dataDir: string, subject = 'https://github.com/d0ubleMM/arbio-hackathon') {
  const privateDir = join(dataDir, 'crew')
  mkdirSync(privateDir, { recursive: true, mode: 0o700 })
  const path = join(privateDir, 'access.sqlite')
  const db = new DatabaseSync(path,{timeout:2500})
  chmodSync(path, 0o600)
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS invitations(hash TEXT PRIMARY KEY, partner TEXT NOT NULL, expiry INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, partner TEXT NOT NULL, expiry INTEGER NOT NULL);
  `)
  const push = createCrewPush(db,subject)
  return {
    publicKey:push.publicKey,
    flushPush:push.flush,
    hasPushDevices:push.hasDevices,
    notify:push.notify,
    invite(partner: ContractorId) {
      const token = randomBytes(18).toString('base64url')
      db.prepare('DELETE FROM invitations WHERE partner=? OR expiry<=?').run(partner, Date.now())
      db.prepare('INSERT INTO invitations VALUES(?,?,?)').run(digest(token),partner,Date.now()+15*60_000)
      return token
    },
    login(code: string, eligible: (id: ContractorId) => boolean) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const row = db.prepare('SELECT partner FROM invitations WHERE hash=? AND expiry>?').get(digest(code), Date.now())
        const partner = row && asId<ContractorId>(String(row.partner))
        if (!partner || !eligible(partner)) { db.exec('ROLLBACK'); return }
        const token=randomBytes(32).toString('base64url')
        db.prepare('DELETE FROM invitations WHERE hash=?').run(digest(code))
        db.prepare('DELETE FROM sessions WHERE expiry<=?').run(Date.now())
        db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(digest(token),partner,Date.now()+1000*SESSION_SECONDS)
        db.exec('COMMIT')
        return token
      } catch (err) { db.exec('ROLLBACK'); throw err }
    },
    identity(token: string) {
      const row=db.prepare('SELECT partner FROM sessions WHERE hash=? AND expiry>?').get(digest(token),Date.now())
      return row && asId<ContractorId>(String(row.partner))
    },
    logout(token: string) { db.prepare('DELETE FROM sessions WHERE hash=?').run(digest(token)) },
    subscribe(token: string, sub: unknown) { return push.subscribe(digest(token),sub) },
    pushEnabled(token: string, endpoint: string) { return push.enabled(digest(token),endpoint) },
    unsubscribe(token: string, endpoint: string) { push.unsubscribe(digest(token),endpoint) },
  }
}
