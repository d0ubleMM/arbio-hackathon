import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { afterEach, expect, test } from 'vitest'
import type { EventPayload, NewEvent } from '../../core/contracts/events'
import { asId, isoTime, type BuildingId, type ContractorId, type ReservationId, type StaffId, type UnitId } from '../../core/contracts/ids'
import { stateApi } from '../../core/state'
import { openPilotStore, type PilotStore } from './store'

const run = promisify(execFile)
const booking = { reservationId: asId<ReservationId>('booking-a'), unitId: asId<UnitId>('unit-a'), buildingId: asId<BuildingId>('building-a'), language: 'de' }
const staffId = asId<StaffId>('operator')
const contractorId = asId<ContractorId>('plumber')
const event = (payload: EventPayload): NewEvent => ({ actor: { kind: 'system', component: 'test' }, payload })
const closed: (() => void)[] = []
function file() {
  const dir = mkdtempSync(join(tmpdir(), 'arbio-pilot-test-'))
  closed.push(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'db', 'cases.sqlite')
}
function connect(path: string, time?: () => Date) {
  const store = openPilotStore(path, time ? { clock: { now: time } } : {})
  closed.push(store.close)
  return store
}
afterEach(() => { while (closed.length) closed.pop()!() })

test('real cases start empty, rebuild their ticket, question and chronology after restart', async () => {
  const path = file()
  const s = connect(path)
  expect(s.engine.world().cases).toEqual({})
  const c = await s.openCase(booking)
  const other = await s.openCase({ ...booking, reservationId: asId('other-booking') })
  const ticketId = s.ids.next('ticket'), questionId = s.ids.next('question')
  const { unitId, buildingId } = booking
  const scope = { level: 'unit' as const, unitId, buildingId }
  const team = { team: 'maintenance' as const, urgency: 'now' as const }
  await s.engine.submit([
    event({ type: 'guest.message_received', caseId: c, messageId: s.ids.next('message'), text: 'It is still dripping.', via: 'chat', mediaIds: [] }),
    event({ type: 'ticket.created', ticketId, caseIds: [c], scope, category: 'tap', team: 'maintenance',
      title: 'Inspect tap', guestLabel: 'Tap repair', priority: 'normal', needsAccess: true, brief: {
        problem: ['Drip'], tried: [], equipment: [], missingEquipment: [], evidence: [], access: { mode: 'unknown' }, likelyParts: [],
      }, derivedFrom: { playbookId: 'tap', playbookVersion: 1, workRuleId: 'repair' }, dedupeKey: 'unit-a/tap' }),
    event({ type: 'question.asked', questionId, caseIds: [c], ticketId, kind: 'knowledge', subject: { kind: 'free' },
      ...team, text: 'Which fixture is installed?', why: 'Part selection', bundleKey: 'fixture', scopeHint: scope }),
    event({ type: 'ticket.accepted', ticketId, contractorId }),
    event({ type: 'question.answered', questionId, staffId, via: 'text', answerText: 'Type A', understoodAs: 'Type A', store: { as: 'none', scope: { level: 'case' } } }),
    event({ type: 'ticket.closed', ticketId, reason: 'guest_confirmed' }),
  ])
  const original = s.engine.world()
  const timeline = s.engine.eventsOfCase(c)
  expect(timeline.map(e => e.seq)).toEqual([1, 3, 4, 5, 6, 7, 8])
  expect(s.engine.eventsOfCase(other).map(e => e.seq)).toEqual([2])
  expect(original.tickets[ticketId]).toMatchObject({ status: 'closed', contractorId, closedReason: 'guest_confirmed' })
  expect(original.questions[questionId]).toMatchObject({ status: 'answered', answer: { answerText: 'Type A' } })
  expect(original).toEqual(stateApi.replay([...timeline, ...s.engine.eventsOfCase(other)].sort((a,b) => a.seq - b.seq)))
  s.close()
  const restarted = connect(path)
  expect(restarted.engine.world()).toEqual(original)
  expect(restarted.engine.eventsOfCase(c)).toEqual(timeline)
  restarted.engine.eventsOfCase(c)[0].seq = 200
  delete restarted.engine.world().cases[c]
  expect(restarted.engine.world().cases[c].id).toBe(c)
  expect(restarted.engine.eventsOfCase(c)[0].seq).toBe(1)
})

test('rejects a failed batch atomically and safely retries once across connections', async () => {
  const path = file()
  const a = connect(path), b = connect(path)
  const request = { ...booking, requestId: 'case-request' }
  const c = await a.openCase(request)
  expect(await b.openCase(request)).toBe(c)
  await expect(b.openCase({ ...request, language: 'en' })).rejects.toThrow('another request')
  const result = event({ type: 'human.requested', caseId: c })
  const fault = new DatabaseSync(path)
  try {
    fault.exec("CREATE TRIGGER pilot_fault BEFORE INSERT ON events WHEN new.seq = 3 BEGIN SELECT RAISE(ABORT, 'test fault'); END")
    await expect(a.transact(() => [result, result], 'batch-id')).rejects.toThrow('test fault')
    expect(a.engine.world().seq).toBe(1)
    expect(b.engine.eventsOfCase(c)).toHaveLength(1)
    fault.exec('DROP TRIGGER pilot_fault')
  } finally { fault.close() }
  const appended = await b.transact(world => world.cases[c].wantsHuman ? [] : [result, result], 'batch-id')
  expect(appended.map(e => e.seq)).toEqual([2,3])
  expect(await a.transact(() => { throw new Error('must not run') }, 'batch-id')).toEqual(appended)
  expect(await a.transact(w => w.cases[c].wantsHuman ? [] : [result], 'empty-result')).toEqual([])
  expect(await b.transact(() => [result], 'empty-result')).toEqual([])
  expect(a.engine.world()).toEqual(b.engine.world())
})

test('independent processes writing the same SQLite file see committed state and a single replay receipt', async () => {
  const path = file()
  const main = connect(path)
  const make = `
    import { openPilotStore } from './src/server/pilot/store.ts'
    const db = openPilotStore(process.argv[1])
    const stay = { reservationId:'stay',unitId:'unit',buildingId:'building',language:'en' }
    const common = await db.openCase({...stay,requestId:'shared'})
    for(let i=0;i<3;i++) await db.openCase(stay)
    db.close()
    console.log(common)
  `
  const workers = await Promise.all([0,1].map(() => run(process.execPath, ['--import','tsx','--input-type=module','-e',make,path])))
  expect(workers[0].stdout.trim()).toBe(workers[1].stdout.trim())
  expect(main.engine.world().seq).toBe(7)
  expect(Object.keys(main.engine.world().cases)).toHaveLength(7)
})

test('grants survive restart, expire and revoke only within their own audience', async () => {
  const path = file()
  let now = new Date('2026-11-28T12:00:00.000Z')
  let s: PilotStore = connect(path, () => now)
  const ends = isoTime(new Date(now.valueOf() + 60_000))
  const g = s.tokens.issueGuestToken(booking.reservationId, ends)
  const st = s.tokens.issueStaffSession(staffId, ends)
  s.close()
  expect(statSync(path).mode & 0o777).toBe(0o600)
  const contents = readFileSync(path)
  for (const plaintext of [g.token, st.sessionId]) expect(contents.includes(plaintext)).toBe(false)
  s = connect(path, () => now)
  expect(s.tokens.verifyGuestToken(g.token)).toEqual({ reservationId: booking.reservationId, expiresAt: ends })
  expect(s.tokens.verifyStaffSession(st.sessionId)).toEqual({ staffId, expiresAt:st.expiresAt })
  expect(s.tokens.verifyStaffSession(g.token)).toBeUndefined()
  expect(s.tokens.verifyGuestToken(st.sessionId)).toBeUndefined()
  s.tokens.revokeStaffSession(g.token)
  expect(s.tokens.verifyGuestToken(g.token)?.reservationId).toBe(booking.reservationId)
  const revoked = s.tokens.issueStaffSession(staffId)
  s.tokens.revokeStaffSession(revoked.sessionId)
  expect(s.tokens.verifyStaffSession(revoked.sessionId)).toBeUndefined()
  s.tokens.revokeGuestToken(g.token)
  expect(s.tokens.verifyGuestToken(g.token)).toBeUndefined()
  const nextGuest = s.tokens.issueGuestToken(booking.reservationId, ends)
  now = new Date(ends)
  expect(s.tokens.verifyGuestToken(nextGuest.token)).toBeUndefined()
  expect(s.tokens.verifyStaffSession(st.sessionId)).toBeUndefined()
  expect(() => s.tokens.issueGuestToken(booking.reservationId, ends)).toThrow('expiration')
  expect(s.engine.world().seq).toBe(0)
})

test('keeps case owners and guest grants separated across an amended PMS import and field-database restart', async () => {
  const {seedReference} = await import('@data/seed')
  const {createDirectory} = await import('../directory')
  const filePath = file()
  const now = () => new Date(Date.parse(seedReference.snapshotAt) + 60_000)
  const initial = createDirectory(seedReference)
  const stay = initial.listReservations()[0], other = initial.listReservations().find(r => r.guestId !== stay.guestId)!
  const unit = initial.getUnit(stay.unitId)!
  const ref = {reservationId:stay.id,unitId:unit.id,buildingId:unit.buildingId,language:'de'}
  let s = connect(filePath,now)
  // The old format had no guest on either the persisted case or personal link.
  const history = await s.openCase(ref)
  const oldFormat = s.tokens.issueGuestToken(stay.id)
  s.bindGuestDirectory(initial)
  const revision = s.revision()
  await expect(s.openCase({...ref, reservationId: asId('missing-stay')})).rejects.toMatchObject({status:409})
  expect(s.revision()).toBe(revision)
  expect(s.tokens.verifyGuestToken(oldFormat.token)).toBeUndefined()
  expect(s.guestCanAccessCase(s.engine.world().cases[history],stay.id)).toBe(true)
  const appended = s.ids.next('case')
  await s.engine.submit([event({type:'case.opened',...ref,caseId:appended,channel:'web'})])
  const olderWorker = connect(filePath,now)
  const elsewhere = await olderWorker.openCase(ref)
  expect(s.engine.world().cases[appended]?.guestId).toBe(stay.guestId)
  expect(s.engine.world().cases[elsewhere]?.guestId).toBe(stay.guestId)
  olderWorker.close()
  const first = await s.openCase({...ref, requestId:'original-request'})
  const originalLink = s.tokens.issueGuestToken(stay.id)
  expect(s.tokens.verifyGuestToken(originalLink.token)?.reservationId).toBe(stay.id)
  expect(s.engine.eventsOfCase(first)[0].payload).toMatchObject({guestId:stay.guestId})
  s.close()
  const corrected = createDirectory({...seedReference,reservations:seedReference.reservations.map(r =>
    r.id === stay.id ? {...r,guestId:other.guestId} : r)})
  s = connect(filePath,now)
  s.bindGuestDirectory(corrected)
  expect(s.tokens.verifyGuestToken(originalLink.token)).toBeUndefined()
  const currentLink = s.tokens.issueGuestToken(stay.id)
  expect(s.tokens.verifyGuestToken(currentLink.token)?.reservationId).toBe(stay.id)
  for (const id of [history,appended,elsewhere,first]) {
    const previous = s.engine.world().cases[id]
    expect(previous?.guestId).toBe(stay.guestId)
    expect(s.guestCanAccessCase(previous,stay.id)).toBe(false)
  }
  await expect(s.openCase({...ref,requestId:'original-request'})).rejects.toMatchObject({status:409})
  const fresh = await s.openCase(ref)
  expect(s.guestCanAccessCase(s.engine.world().cases[fresh],stay.id)).toBe(true)
})
