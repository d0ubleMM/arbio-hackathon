import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ReplayEngine, toIso } from '../src/engine.ts'
import { loadTimeline } from '../src/timeline.ts'
import type { ConditionRule } from '../src/types.ts'
import { memoryApi } from './helpers.ts'

test('toIso keeps the +01:00 offset of the pack', () => {
  assert.equal(toIso(Date.parse('2026-11-28T10:20:00+01:00')), '2026-11-28T10:20:00+01:00')
})

test('the server clock moves to each event before it is delivered; delivery is idempotent', async () => {
  const api = memoryApi()
  const engine = new ReplayEngine({ timeline: await loadTimeline(), api })
  await engine.reset()
  engine.select(['S01'])
  await engine.next() // S01#0 at 10:20
  const i = api.calls.indexOf('event S01#0')
  assert.ok(i > 0)
  assert.equal(api.calls[i - 1], 'clock 2026-11-28T10:20:00+01:00')
  await engine.deliverNow('S01#0')
  await engine.deliverNow('S01#0')
  assert.equal(api.calls.filter((c) => c === 'event S01#0').length, 1)
  const v = engine.snapshot().events.find((e) => e.event.id === 'S01#0')!
  assert.equal(v.status, 'delivered')
  assert.ok(v.changes.some((c) => c.kind === 'contacted' && /Kowalczyk/.test(c.summary)), 'the change list shows the call to Kowalczyk')
})

test('time advances at the chosen speed and delivers due events in order', async () => {
  const api = memoryApi()
  const engine = new ReplayEngine({ timeline: await loadTimeline(), api, speed: 60 })
  await engine.reset()
  engine.select(['S01'])
  await engine.advance(2000) // 2 s * 60 min/s = 2 h -> 12:00
  const s = engine.snapshot()
  assert.equal(s.now, '2026-11-28T12:00:00+01:00')
  const status = Object.fromEntries(s.events.filter((e) => e.event.situationId === 'S01').map((e) => [e.event.id, e.status]))
  assert.equal(status['S01#0'], 'delivered')
  assert.equal(status['S01#1'], 'delivered', 'Kowalczyk was called at 10:20, so his answer at 11:40 happens')
  assert.equal(status['S01#2'], 'pending')
  assert.deepEqual(api.calls.filter((c) => c.startsWith('event')), ['event S01#0', 'event S01#1'])
})

test('a condition that cannot be decided pauses the replay until the operator decides', async () => {
  const api = memoryApi()
  const ask: ConditionRule = { eventId: 'S01#1', sentence: '', explains: '', decide: () => ({ verdict: 'ask', reason: 'unclear' }) }
  const engine = new ReplayEngine({ timeline: await loadTimeline(), api, rules: [ask] })
  await engine.reset()
  engine.select(['S01'])
  await engine.next()
  await engine.next()
  let v = engine.snapshot().events.find((e) => e.event.id === 'S01#1')!
  assert.equal(v.status, 'asking')
  assert.equal(engine.snapshot().running, false)
  await engine.decide('S01#1', 'fire')
  v = engine.snapshot().events.find((e) => e.event.id === 'S01#1')!
  assert.equal(v.status, 'delivered')
  assert.equal(v.decision?.reason, 'Decided by the operator.')
})

test('a waiting condition fires later when the observation changes, or is skipped after its deadline', async () => {
  const api = memoryApi()
  let open = false
  const rule: ConditionRule = { eventId: 'S01#1', sentence: '', explains: '', deadline: '2026-11-28T13:00:00+01:00', decide: () => (open ? { verdict: 'fire', reason: 'now' } : { verdict: 'wait', reason: 'not yet' }) }
  const tl = await loadTimeline()
  const skipOwner: ConditionRule = { eventId: 'S01#2', sentence: '', explains: '', decide: () => ({ verdict: 'skip', reason: 'test' }) }
  const engine = new ReplayEngine({ timeline: tl, api, rules: [rule, skipOwner], speed: 10 })
  await engine.reset()
  engine.select(['S01'])
  await engine.advance(10_000) // -> 11:40
  assert.equal(engine.snapshot().events.find((e) => e.event.id === 'S01#1')!.status, 'waiting')
  open = true
  await engine.advance(6_000) // -> 12:40
  const v = engine.snapshot().events.find((e) => e.event.id === 'S01#1')!
  assert.equal(v.status, 'delivered')
  assert.equal(v.deliveredAt, '2026-11-28T12:10:00+01:00', 'rechecked before the next event at 12:10')

  const api2 = memoryApi()
  const never: ConditionRule = { ...rule, decide: () => ({ verdict: 'wait', reason: 'not yet' }) }
  const e2 = new ReplayEngine({ timeline: tl, api: api2, rules: [never, skipOwner], speed: 60 })
  await e2.reset()
  e2.select(['S01'])
  await e2.advance(4000) // -> 14:00, past the 13:00 deadline
  const w = e2.snapshot().events.find((e) => e.event.id === 'S01#1')!
  assert.equal(w.status, 'skipped')
  assert.match(w.decision!.reason, /Deadline/)
})

test('operator skip on a future event is applied when it comes due', async () => {
  const api = memoryApi()
  const engine = new ReplayEngine({ timeline: await loadTimeline(), api })
  await engine.reset()
  engine.select(['S12'])
  await engine.decide('S12#2', 'skip')
  for (let i = 0; i < 5; i++) await engine.next()
  assert.equal(engine.snapshot().events.find((e) => e.event.id === 'S12#2')!.status, 'skipped')
  assert.ok(!api.calls.includes('event S12#2'))
})

test('only selected situations are played', async () => {
  const api = memoryApi()
  const engine = new ReplayEngine({ timeline: await loadTimeline(), api, speed: 600 })
  await engine.reset()
  engine.select(['S09'])
  await engine.advance(1000) // 10 h
  const delivered = engine.snapshot().events.filter((e) => e.status === 'delivered').map((e) => e.event.situationId)
  assert.ok(delivered.length >= 4)
  assert.ok(delivered.every((s) => s === 'S09'))
})
