import type { DatabaseSync } from 'node:sqlite'
import type { CaseId, Clock, StaffId } from '../../core/contracts/ids'

/** A live call or pending review is reclaimable three minutes after its operator stops checking it. */
export function createCallPresence(db: DatabaseSync, clock: Clock) {
  const lease = 3 * 60_000
  db.exec(`CREATE TABLE IF NOT EXISTS pilot_call_presence (
    case_id TEXT NOT NULL, call_id TEXT NOT NULL, actor TEXT NOT NULL, seen INTEGER NOT NULL,
    PRIMARY KEY(case_id,call_id,actor)
  ) WITHOUT ROWID`)
  const lookup = db.prepare('SELECT seen FROM pilot_call_presence WHERE case_id=? AND call_id=? AND actor=?')
  const initial = db.prepare('INSERT OR IGNORE INTO pilot_call_presence VALUES (?,?,?,?)')
  const renew = db.prepare(`INSERT INTO pilot_call_presence VALUES (?,?,?,?) ON CONFLICT(case_id,call_id,actor)
    DO UPDATE SET seen=excluded.seen WHERE seen < excluded.seen-15000`)
  const prune = db.prepare('DELETE FROM pilot_call_presence WHERE seen < ?')
  return {
    present(id: CaseId, callId: string, staff: StaffId) {
      const now = clock.now().valueOf()
      const seen = lookup.get(id, callId, staff)?.seen
      if (typeof seen === 'number') return seen + lease > now
      // A call from an older deployment gets one initial grace period, even after a restart.
      initial.run(id, callId, staff, now)
      return true
    },
    heartbeat(id: CaseId, callId: string, staff: StaffId) {
      renew.run(id, callId, staff, clock.now().valueOf())
    },
    prune() { prune.run(clock.now().valueOf() - 24 * 3_600_000) },
  }
}
