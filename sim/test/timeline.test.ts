import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildTimeline, loadTimeline, splitCondition } from '../src/timeline.ts'
import { RULES } from '../src/rules.ts'

test('the pack loads into 14 situations and 73 events, 21 of them conditional', async () => {
  const tl = await loadTimeline()
  assert.equal(tl.situations.length, 14)
  assert.equal(tl.events.length, 73)
  assert.equal(tl.events.filter((e) => e.condition).length, 21)
  assert.equal(new Set(tl.events.map((e) => e.id)).size, 73)
  for (const e of tl.events) assert.match(e.id, /^S\d{2}#\d+$/)
  for (let i = 1; i < tl.events.length; i++) assert.ok(Date.parse(tl.events[i - 1]!.at) <= Date.parse(tl.events[i]!.at), 'sorted by time')
})

test('events are sorted and grouped', async () => {
  const tl = await loadTimeline()
  assert.equal(tl.events[0]!.at, '2026-11-28T10:15:00+01:00')
  const s01 = tl.situations.find((s) => s.id === 'S01')!
  assert.deepEqual(s01.events.map((e) => e.id), ['S01#0', 'S01#1', 'S01#2', 'S01#3', 'S01#4', 'S01#5', 'S01#6'])
  assert.ok(tl.clusters.some((c) => c.id === 'heating' && c.situationIds.join() === 'S01,S02,S04,S12'))
})

test('the "If ...:" clause is split off', async () => {
  const tl = await loadTimeline()
  const e = tl.events.find((x) => x.id === 'S01#1')!
  assert.equal(e.condition, 'someone calls Haustechnik Kowalczyk')
  assert.ok(e.text.startsWith('they can come today at 16:00'))
  assert.ok(e.original.startsWith('If someone calls Haustechnik Kowalczyk:'))
  assert.deepEqual(splitCondition('Any news?'), { condition: null, text: 'Any news?' })
  assert.deepEqual(splitCondition("If he got in: it is cold: really."), { condition: 'he got in', text: 'it is cold: really.' })
})

test('every conditional event has exactly one rule, with the original sentence next to it', async () => {
  const tl = await loadTimeline()
  const conditional = tl.events.filter((e) => e.condition)
  assert.deepEqual(RULES.map((r) => r.eventId).sort(), conditional.map((e) => e.id).sort())
  for (const r of RULES) assert.equal(r.sentence, tl.events.find((e) => e.id === r.eventId)!.original, r.eventId)
})

test('a malformed pack is rejected', () => {
  assert.throws(() => buildTimeline([{ id: 'S01', title: 'x', whatIsGoingOn: '', refs: {}, whatCanStillHappen: [{ at: 'tomorrow', kind: 'guest_message', by: 'guest', text: 'hi' }] }]))
  assert.throws(() => buildTimeline([{ id: 'S01', title: 'x', whatIsGoingOn: '', refs: {}, whatCanStillHappen: [{ at: '2026-11-28T10:00:00+01:00', kind: 'rm -rf', by: 'guest', text: 'hi' }] }]))
})
