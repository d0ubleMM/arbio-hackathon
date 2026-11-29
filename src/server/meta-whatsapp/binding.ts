import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { asId, type CaseId, type HttpDeps, type ReservationId } from '@core/contracts'
import { PrivateSqliteDatabase } from '../../shared/private-sqlite-file'
import { guestOwnsCase } from '@core/guest-access'
import { incomingGuestCase } from '../whatsapp/caller-binding'
import type { WhatsAppStore } from '../whatsapp/store'
import type { MetaConfig } from './graph'

/** Keep an old tester's queued work and delayed callbacks away from a newly assigned stay. */
export function enrollment(directory: string, cfg: MetaConfig, now: number) {
  const provider = createHash('sha256')
    .update(cfg.accountId + '/' + cfg.phoneId)
    .digest('hex')
    .slice(0, 20)
  const base = join(directory, 'meta-whatsapp-' + provider)
  const identity = createHash('sha256')
    .update(JSON.stringify([cfg.testPhone, cfg.testStay]))
    .digest('hex')
  const state = new PrivateSqliteDatabase(base + '-enrollment.sqlite', { timeout: 3000 })
  try {
    state.exec(
      'CREATE TABLE IF NOT EXISTS enrollment (id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL, generation INTEGER NOT NULL, since INTEGER NOT NULL)',
    )
    state.exec('BEGIN IMMEDIATE')
    const row = state.prepare('SELECT identity,generation,since FROM enrollment WHERE id=1').get()
    const changed = row?.identity !== identity
    const generation = changed ? Number(row?.generation ?? 0) + 1 : Number(row.generation)
    // Provider timestamps have second precision. Quarantine the cutover second on reassignment.
    const since = changed ? (row ? 1000 * (1 + Math.floor(now / 1000)) : 0) : Number(row.since)
    if (changed)
      state.prepare('INSERT OR REPLACE INTO enrollment VALUES(1,?,?,?)').run(identity, generation, since)
    state.exec('COMMIT')
    return { chatFile: base + '-chat-' + generation + '.sqlite', callsFile: base + '-calls.sqlite', since }
  } finally {
    state.close()
  }
}

export function callBinding(deps: HttpDeps, db: WhatsAppStore, cfg: MetaConfig, closing: () => boolean) {
  function stay(phone: string) {
    if (closing() || phone !== cfg.testPhone) return
    const s = deps.directory.getReservation(asId<ReservationId>(cfg.testStay))
    if (s && ['upcoming', 'in_house'].includes(s.status) && Date.parse(s.checkOut) > +deps.clock.now())
      return s
  }
  function resolve(phone: string, id?: CaseId) {
    const s = stay(phone)
    if (!s || db.peer(phone)?.stay !== s.id) return
    if (!id) return incomingGuestCase(deps, db, phone)
    const cs = deps.engine.world().cases[id]
    if (
      cs?.channel === 'whatsapp' &&
      cs.status !== 'resolved' &&
      cs.unitId === s.unitId &&
      guestOwnsCase(cs, s) &&
      db.destination(cs.id, Number.MAX_SAFE_INTEGER)?.phone === phone
    )
      return cs
  }
  async function open(phone: string, callId: string, active: () => boolean) {
    const s = stay(phone)
    if (!s || !active()) return
    const existing = resolve(phone)
    if (existing) return existing
    // With no unique existing issue, open the caller's own fresh case after voice consent.
    // Its real speech can then supply the issue without selecting another conversation.
    const unit = deps.directory.getUnit(s.unitId)
    if (!unit) return
    const now = +deps.clock.now()
    if (!db.peer(phone))
      db.bind(
        db.invite(s.id, s.guestId, now),
        phone,
        now,
        (id, guest) => id === s.id && guest === s.guestId,
        deps.engine.world().seq,
        0,
      )
    const peer = db.peer(phone)
    if (!peer || peer.stay !== s.id || peer.guest !== s.guestId) return
    const ref = createHash('sha256')
      .update(JSON.stringify([cfg.accountId, cfg.phoneId, s.id, callId]))
      .digest('hex')
      .slice(0, 30)
    const caseId = asId<CaseId>('case-wa-call-' + ref)
    db.chat(caseId, peer, deps.engine.world().seq)
    await deps.engine.submit(
      [
        {
          actor: { kind: 'guest', reservationId: s.id },
          payload: {
            type: 'case.opened',
            caseId,
            reservationId: s.id,
            unitId: s.unitId,
            buildingId: unit.buildingId,
            guestId: s.guestId,
            channel: 'whatsapp',
            language: cfg.language,
            source: 'guest',
          },
        },
      ],
      (world) => active() && !!stay(phone) && !world.cases[caseId],
      { atomic: true },
    )
    return resolve(phone, caseId)
  }
  return { eligible: (phone: string) => !!stay(phone), resolve, open }
}
