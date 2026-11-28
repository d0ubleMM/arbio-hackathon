import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { EventPayload } from '../../core/contracts/events'
import { asId, isoTime, type BuildingId, type ContractorId, type ReservationId, type StaffId, type TicketId, type UnitId } from '../../core/contracts/ids'
import { createGuestProgress } from './guest-progress'
import { openPilotStore } from './store'

const start = Date.parse('2026-11-28T08:00:00Z')
const minute = 60_000
const hour = 60 * minute
const system = 'pilot-external'
const actor = { kind: 'system', component: system } as const
const dispose: (() => void)[] = []
afterEach(() => { while (dispose.length) dispose.pop()!() })

async function fixture(language = 'en', durable = false) {
  let elapsed = 0
  const unitId = asId<UnitId>('unit')
  const buildingId = asId<BuildingId>('building')
  const dir = durable ? mkdtempSync(join(tmpdir(), 'arbio-progress-')) : undefined
  if (dir) dispose.push(() => rmSync(dir, { recursive: true, force: true }))
  const open = () => {
    const store = openPilotStore(dir ? join(dir, 'case.sqlite') : ':memory:', { clock: { now: () => new Date(start + elapsed) } })
    dispose.push(store.close)
    return store
  }
  const store = open()
  const publish = createGuestProgress(store, system)
  const caseId = await store.openCase({ reservationId: asId<ReservationId>('stay'), unitId, buildingId, language })
  const submit = (...payloads: EventPayload[]) => store.engine.submit(payloads.map(payload => ({ actor, payload })))
  const ticket = async (team: 'cleaning' | 'maintenance' = 'maintenance', target: string | null = system) => {
    const id = store.ids.next('ticket')
    await submit({ type: 'ticket.created', ticketId: id, caseIds: [caseId], scope: { level: 'unit', unitId, buildingId },
      team, title: 'INTERNAL', guestLabel: 'INTERNAL', category: 'test', dedupeKey: id,
      priority: 'normal', needsAccess: false, brief: { problem: [], tried: [], equipment: [], missingEquipment: [], evidence: [],
        access: { mode: 'unknown' }, likelyParts: [] }, derivedFrom: { playbookId: 'test', playbookVersion: 1, workRuleId: 'test' } })
    if (target) await submit({ type: 'ticket.external_synced', ticketId: id, operation: 'create', system: target, externalId: id })
    return id
  }
  const periodic = () => store.engine.eventsOfCase(caseId)
    .flatMap(e => e.actor.kind === 'system' && e.actor.component === 'pilot-guest-progress' &&
      e.payload.type === 'agent.message_sent' ? [e.payload.text] : [])
  const report = (ticketId: TicketId, outcome: 'done' | 'needs_part' | 'no_access') =>
    submit({ type: 'ticket.work_reported', ticketId, outcome, contractorId: asId<ContractorId>('queue'),
      details: {}, sourceMessageId: store.ids.next('message'), confidence: 1 })
  return { store, open, publish, caseId, submit, ticket, periodic, report, at: (time: number) => { elapsed = time } }
}

it('publishes just one case update for multiple jobs at the two-hour boundary and renews its deadline', async () => {
  const f = await fixture()
  await f.ticket('cleaning')
  await f.ticket('maintenance')
  const reads = vi.spyOn(f.store.engine, 'eventsOfCase')
  await f.publish()
  const initialReads = reads.mock.calls.length
  f.at(2 * hour - 1)
  await f.publish()
  expect(reads).toHaveBeenCalledTimes(initialReads)
  expect(f.periodic()).toHaveLength(0)
  f.at(2 * hour)
  await Promise.all([f.publish(), f.publish()])
  expect(f.periodic()).toHaveLength(1)
  expect(f.periodic()[0]).toMatch(/Housekeeping.*Maintenance/s)
  expect(f.periodic()[0]).not.toContain('INTERNAL')
  f.at(4 * hour)
  await f.publish()
  expect(f.periodic()).toHaveLength(2)
})

it('resets the case timer on an immediate update about a now-finished ticket', async () => {
  const f = await fixture()
  const first = await f.ticket()
  await f.ticket('cleaning')
  f.at(hour + 59 * minute)
  await f.report(first, 'done')
  await f.submit({ type: 'agent.message_sent', caseId: f.caseId, kind: 'check', relatesTo: { ticketId: first },
    messageId: f.store.ids.next('message'), text: 'Has the repair worked?' })
  f.at(2 * hour)
  await f.publish()
  expect(f.periodic()).toHaveLength(0)
  f.at(4 * hour - minute)
  await f.publish()
  expect(f.periodic()).toHaveLength(1)
  expect(f.periodic()[0]).toContain('Housekeeping')
  expect(f.periodic()[0]).not.toContain('Maintenance')
})

it('sends one catch-up after downtime and serializes simultaneous workers with stale snapshots', async () => {
  const f = await fixture('en', true)
  await f.ticket()
  const other = f.open()
  const stale = other.engine.world()
  f.at(23 * hour)
  await Promise.all([f.publish(stale), createGuestProgress(other, system)(stale)])
  expect(f.periodic()).toHaveLength(1)
  f.store.close()
  const restarted = f.open()
  f.at(25 * hour - 1)
  await createGuestProgress(restarted, system)()
  const count = () => restarted.engine.eventsOfCase(f.caseId).filter(e => e.actor.kind === 'system' && e.actor.component === 'pilot-guest-progress').length
  expect(count()).toBe(1)
  f.at(25 * hour)
  await createGuestProgress(restarted, system)()
  expect(count()).toBe(2)
})

it('only reports persisted dispatches in the selected system and stops when finished or resolved', async () => {
  const f = await fixture('de')
  await f.ticket('cleaning', null)
  await f.ticket('cleaning', 'pilot-simulated')
  const t = await f.ticket()
  f.at(2 * hour)
  await f.report(t, 'done')
  await f.publish()
  expect(f.periodic()).toHaveLength(0)
  await f.ticket()
  f.at(4 * hour)
  await f.submit({ type: 'case.resolved', caseId: f.caseId, confirmedBy: 'guest' })
  await f.publish()
  expect(f.periodic()).toHaveLength(0)
})

it('explains documented blockers and only pauses while the operator is on the call', async () => {
  const f = await fixture('de')
  const cleaning = await f.ticket('cleaning')
  const maintenance = await f.ticket()
  await f.report(cleaning, 'no_access')
  await f.report(maintenance, 'needs_part')
  const staffId = asId<StaffId>('operator')
  await f.submit({ type: 'case.handed_over', caseId: f.caseId, reason: 'guest_requested', summary: [] })
  f.at(2 * hour)
  await f.publish()
  expect(f.periodic()[0]).toMatch(/Reinigungsteam hatte keinen Zugang.*Haustechnik benötigt ein Ersatzteil/s)
  f.at(4 * hour)
  const stale = f.store.engine.world()
  await f.submit({ type: 'case.taken_over', caseId: f.caseId, staffId })
  await f.publish(stale)
  expect(f.periodic()).toHaveLength(1)
  await f.submit({ type: 'case.returned_to_agent', caseId: f.caseId, staffId })
  await f.publish()
  expect(f.periodic()).toHaveLength(2)
})

it('distinguishes an upcoming visit from an expired appointment and labels a simulation', async () => {
  const f = await fixture()
  const ticketId = await f.ticket('maintenance', 'pilot-simulated')
  const publish = createGuestProgress(f.store, 'pilot-simulated')
  await f.submit({ type: 'ticket.scheduled', ticketId, source: 'contractor', window: {
    from: isoTime(new Date(start + 3 * hour)), to: isoTime(new Date(start + 3 * hour + 30 * minute)) } })
  f.at(2 * hour)
  await publish()
  expect(f.periodic()[0]).toMatch(/simulated.*Maintenance has a visit scheduled.*UTC/s)
  f.at(4 * hour)
  await publish()
  expect(f.periodic()[1]).toContain('window which has now passed')
})

it('supports a shortened simulation clock and rejects invalid intervals', async () => {
  const f = await fixture()
  await f.ticket()
  expect(() => createGuestProgress(f.store, system, 999)).toThrow(RangeError)
  expect(() => createGuestProgress(f.store, system, Infinity)).toThrow(RangeError)
  const publish = createGuestProgress(f.store, system, 3000)
  f.at(2999)
  await publish()
  expect(f.periodic()).toHaveLength(0)
  f.at(3000)
  await publish()
  expect(f.periodic()).toHaveLength(1)
})
