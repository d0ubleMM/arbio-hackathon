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

  it('tracks at most maxKeys keys and forgets the least recently used first', () => {
    const clock = testClock()
    const limiter = createRateLimiter({ capacity: 1, refillPerSecond: 0.001, clock, maxKeys: 2 })
    limiter.take('a')
    limiter.take('b')
    // Touching "a" makes "b" the least recently used one.
    expect(limiter.take('a').ok).toBe(false)
    limiter.take('c')
    // "b" was forgotten and starts with a full bucket again; "a" is still remembered as empty.
    expect(limiter.take('b').ok).toBe(true)
    expect(limiter.take('c').ok).toBe(false)
  })

  it('has a default bound on the number of keys', () => {
    const limiter = createRateLimiter({ capacity: 1, refillPerSecond: 0.001, clock: testClock() })
    for (let index = 0; index < 20_000; index += 1) limiter.take(`flood:${index}`)
    // The first keys were dropped to make room, so they start full again.
    expect(limiter.take('flood:0').ok).toBe(true)
    expect(limiter.take('flood:19999').ok).toBe(false)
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
