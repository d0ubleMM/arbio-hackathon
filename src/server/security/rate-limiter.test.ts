import { describe, expect, it } from 'vitest'
import { createRateLimiter } from './rate-limiter'
import { testClock } from './test-support'

describe('createRateLimiter', () => {
  it('lets a full bucket through up to its capacity, then says when to come back', () => {
    const clock = testClock()
    const limiter = createRateLimiter({ capacity: 3, refillPerSecond: 0.5, clock })
    expect([1, 2, 3].map(() => limiter.take('guest:a').ok)).toEqual([true, true, true])
    expect(limiter.take('guest:a')).toEqual({ ok: false, retryAfterSeconds: 2 })
  })

  it('refills with the time of the injected clock, never above capacity', () => {
    const clock = testClock()
    const limiter = createRateLimiter({ capacity: 2, refillPerSecond: 1, clock })
    limiter.take('k')
    limiter.take('k')
    expect(limiter.take('k').ok).toBe(false)
    clock.advance(999)
    expect(limiter.take('k').ok).toBe(false)
    clock.advance(1)
    expect(limiter.take('k').ok).toBe(true)
    expect(limiter.take('k').ok).toBe(false)
    clock.advance(60_000)
    expect([limiter.take('k').ok, limiter.take('k').ok, limiter.take('k').ok]).toEqual([true, true, false])
  })

  it('keeps buckets apart by key', () => {
    const limiter = createRateLimiter({ capacity: 1, refillPerSecond: 0.1, clock: testClock() })
    expect(limiter.take('a').ok).toBe(true)
    expect(limiter.take('a').ok).toBe(false)
    expect(limiter.take('b').ok).toBe(true)
  })

  it('charges the given cost and refuses a cost above the capacity for good', () => {
    const limiter = createRateLimiter({ capacity: 10, refillPerSecond: 1, clock: testClock() })
    expect(limiter.take('upload', 8).ok).toBe(true)
    expect(limiter.take('upload', 3)).toEqual({ ok: false, retryAfterSeconds: 1 })
    expect(limiter.take('upload', 2).ok).toBe(true)
    expect(limiter.take('other', 11)).toEqual({ ok: false })
    expect(limiter.take('other', -1)).toEqual({ ok: false })
    expect(limiter.take('other', Number.NaN)).toEqual({ ok: false })
  })

  it('neither refills nor drains when the clock jumps backwards', () => {
    const clock = testClock('2026-11-28T12:00:00.000Z')
    const limiter = createRateLimiter({ capacity: 1, refillPerSecond: 1, clock })
    limiter.take('k')
    clock.set('2026-11-28T11:00:00.000Z')
    expect(limiter.take('k').ok).toBe(false)
    clock.set('2026-11-28T12:00:01.000Z')
    expect(limiter.take('k').ok).toBe(true)
  })

  it('tracks at most maxKeys keys and forgets only buckets that are full again, the least recently used first', () => {
    const clock = testClock()
    const limiter = createRateLimiter({ capacity: 1, refillPerSecond: 0.001, clock, maxKeys: 2 })
    limiter.take('a')
    limiter.take('b')
    // Both tracked buckets are spent: a third key cannot be tracked, so it gets nothing and is told when to return.
    expect(limiter.take('c')).toEqual({ ok: false, retryAfterSeconds: 1000 })
    expect(limiter.take('a').ok).toBe(false)
    expect(limiter.take('b').ok).toBe(false)
    clock.advance(1_000_000)
    // Now both are full again. "a" was touched first, so it is the one that makes room.
    expect(limiter.take('c').ok).toBe(true)
    expect(limiter.take('c').ok).toBe(false)
    expect(limiter.take('b').ok).toBe(true)
    expect(limiter.take('a')).toEqual({ ok: false, retryAfterSeconds: 1000 })
  })

  it('has a default bound on the number of keys', () => {
    const clock = testClock()
    const limiter = createRateLimiter({ capacity: 1, refillPerSecond: 0.001, clock })
    const granted = Array.from({ length: 20_000 }, (_unused, index) => limiter.take(`flood:${index}`).ok).filter(Boolean).length
    expect(granted).toBe(10_000)
    clock.advance(1_000_000)
    expect(limiter.take('flood:19999').ok).toBe(true)
  })

  it('access-x1: a flood of fresh keys does not hand a full bucket back to a key that spent its budget', () => {
    const clock = testClock()
    // The bucket of the composition root: 300 tokens, 5 per second, at most 10,000 keys.
    const limiter = createRateLimiter({ capacity: 300, refillPerSecond: 5, clock })
    for (let guess = 0; guess < 30; guess += 1) expect(limiter.take('login:overall', 10).ok).toBe(true)
    expect(limiter.take('login:overall', 10).ok).toBe(false)
    expect(limiter.take('guest:res_1', 300).ok).toBe(true)
    for (let index = 0; index < 10_000; index += 1) limiter.take(`addr:2001:db8::${index.toString(16)}`)
    // No time has passed: the spent buckets are still spent.
    expect(limiter.take('login:overall', 10).ok).toBe(false)
    expect(limiter.take('guest:res_1').ok).toBe(false)
    // One second later the address buckets are full again and make room; the two spent ones are still tracked.
    clock.advance(1000)
    for (let index = 0; index < 10_000; index += 1) limiter.take(`addr:2001:db8:1::${index.toString(16)}`)
    expect(limiter.take('login:overall', 10).ok).toBe(false)
    expect(limiter.take('guest:res_1', 6).ok).toBe(false)
    expect(limiter.take('guest:res_1', 5).ok).toBe(true)
  })

  it('a key whose bucket is full again makes room without gaining anything', () => {
    const clock = testClock()
    const limiter = createRateLimiter({ capacity: 2, refillPerSecond: 1, clock, maxKeys: 1 })
    expect(limiter.take('a').ok).toBe(true)
    expect(limiter.take('b')).toEqual({ ok: false, retryAfterSeconds: 1 })
    clock.advance(1000)
    expect(limiter.take('b', 2).ok).toBe(true)
    // "a" was forgotten when it was full; it comes back with a full bucket only after "b" has refilled.
    expect(limiter.take('a').ok).toBe(false)
    clock.advance(2000)
    expect([limiter.take('a', 2).ok, limiter.take('a').ok]).toEqual([true, false])
  })

  it('does not track a key for a take that costs nothing', () => {
    const limiter = createRateLimiter({ capacity: 1, refillPerSecond: 0, clock: testClock(), maxKeys: 1 })
    expect(limiter.take('free', 0).ok).toBe(true)
    expect(limiter.take('paid').ok).toBe(true)
  })

  it('reports no retry time for a bucket that never refills', () => {
    const limiter = createRateLimiter({ capacity: 1, refillPerSecond: 0, clock: testClock() })
    limiter.take('k')
    expect(limiter.take('k')).toEqual({ ok: false })
  })

  it('rejects options that cannot work', () => {
    const clock = testClock()
    expect(() => createRateLimiter({ capacity: 0, refillPerSecond: 1, clock })).toThrow(RangeError)
    expect(() => createRateLimiter({ capacity: 1, refillPerSecond: -1, clock })).toThrow(RangeError)
    expect(() => createRateLimiter({ capacity: 1, refillPerSecond: 1, clock, maxKeys: 0 })).toThrow(RangeError)
  })
})
