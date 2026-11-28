import type { SimApi } from '../src/api.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { createMockSimServer } from '../src/mock-server.ts'
import { httpSimApi } from '../src/api.ts'
import { ReplayEngine } from '../src/engine.ts'
import { loadTimeline } from '../src/timeline.ts'

async function start() {
  const { server } = createMockSimServer()
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { server, base, api: httpSimApi(base) }
}

test('mock endpoints: reset, clock never backwards, idempotent events, observe', async (t) => {
  const { server, api, base } = await start()
  t.after(() => server.close())
  const r = await api.reset({})
  assert.equal(r.now, '2026-11-28T10:00:00+01:00')
  assert.equal((await api.clock({ now: '2026-11-28T10:20:00+01:00' })).ok, true)
  await assert.rejects(() => api.clock({ now: '2026-11-28T10:00:00+01:00' }), /409/)
  const ev = { id: 'S01#0', situationId: 'S01', at: '2026-11-28T10:20:00+01:00', kind: 'guest_message' as const, by: 'guest', text: 'Any news?', refs: { reservationResourceId: 'rsv-3eeb36b503f1' } }
  const a = await api.event(ev)
  const b = await api.event(ev)
  assert.deepEqual(a.caseIds, ['C-S01'])
  assert.equal(b.reason, 'already delivered')
  const obs = await api.observe()
  assert.equal(obs.guestMessages.filter((m) => m.text === 'Any news?').length, 1)
  assert.ok(obs.contacted.some((c) => /Kowalczyk/.test(c.party)))
  const bad = await fetch(base + '/api/dev/sim/event', { method: 'POST', body: JSON.stringify({ id: '../../etc', situationId: 'S01' }) })
  assert.equal(bad.status, 400)
})

/** Plays the whole day and returns each event's end state plus the events the operator had to decide. */
async function playDay(api: SimApi) {
  const engine = new ReplayEngine({ timeline: await loadTimeline(), api })
  await engine.reset()
  const asked: string[] = []
  for (let i = 0; i < 200; i++) {
    const s = engine.snapshot()
    const asking = s.events.find((e) => e.status === 'asking')
    if (asking) {
      asked.push(asking.event.id)
      await engine.decide(asking.event.id, 'skip')
      continue
    }
    if (!s.events.some((e) => e.status === 'pending')) break
    await engine.next()
  }
  await engine.setSpeed(24 * 60)
  await engine.advance(5000)
  return { st: Object.fromEntries(engine.snapshot().events.map((e) => [e.event.id, e.status])), asked }
}

test('the real server may leave out partyRole, partyId, kind and offer: the same decisions by words', async (t) => {
  const { server, api } = await start()
  t.after(() => server.close())
  const full = await playDay(api)
  // The same mock, but every optional field the server fills "where the data allows" removed.
  const bare: SimApi = {
    ...api,
    async observe() {
      const o = await api.observe()
      return {
        ...o,
        contacted: o.contacted.map(({ partyRole: _r, partyId: _i, ...c }) => c),
        tickets: o.tickets.map(({ kind: _k, ...tk }) => tk),
        guestMessages: o.guestMessages.map(({ offer: _o, ...m }) => m),
      }
    },
  }
  const stripped = await playDay(bare)
  assert.deepEqual(stripped.st, full.st)
  assert.deepEqual(stripped.asked, full.asked)
})

test('a whole day against the mock: every event ends delivered or skipped', async (t) => {
  const { server, api } = await start()
  t.after(() => server.close())
  const engine = new ReplayEngine({ timeline: await loadTimeline(), api })
  await engine.reset()
  const asked: string[] = []
  for (let i = 0; i < 200; i++) {
    const s = engine.snapshot()
    const asking = s.events.find((e) => e.status === 'asking')
    if (asking) {
      asked.push(asking.event.id)
      await engine.decide(asking.event.id, 'skip')
      continue
    }
    if (!s.events.some((e) => e.status === 'pending')) break
    await engine.next()
  }
  // Waiting ones run out at their deadlines when time passes the end of the pack.
  await engine.setSpeed(24 * 60)
  await engine.advance(5000)
  const st = Object.fromEntries(engine.snapshot().events.map((e) => [e.event.id, e.status]))
  const open = Object.entries(st).filter(([, s]) => !['delivered', 'skipped'].includes(s))
  assert.deepEqual(open, [])
  // The mock's reactions drive the conditions:
  assert.equal(st['S01#1'], 'delivered') // Kowalczyk was called
  assert.equal(st['S01#2'], 'skipped') // owner only written to about the mould
  assert.equal(st['S03#1'], 'delivered') // owner written to about the mould
  assert.equal(st['S04#1'], 'delivered') // Sophie dispatched
  assert.equal(st['S04#3'], 'delivered') // building management phoned
  assert.equal(st['S05#9'], 'delivered') // nobody told them about the code
  assert.equal(st['S06#4'], 'skipped') // late check-out granted
  assert.equal(st['S06#5'], 'skipped') // smoke detector handled
  assert.equal(st['S07#2'], 'delivered') // another apartment offered
  assert.equal(st['S08#4'], 'skipped') // double booking ticket
  assert.equal(st['S10#2'], 'skipped') // told about the noise
  assert.equal(st['S11#4'], 'delivered') // pest control called
  assert.equal(st['S12#1'], 'delivered') // 25 % offered
  assert.equal(st['S12#2'], 'skipped') // answered
  assert.equal(st['S13#1'], 'skipped') // no dogs
  assert.deepEqual(asked, ['S03#3'], 'only the half-arranged move needs the operator')
  const s = engine.snapshot()
  assert.ok(s.observation!.tickets.some((tk) => tk.scopeLevel === 'building'), 'a ticket grew to building scope')
})
