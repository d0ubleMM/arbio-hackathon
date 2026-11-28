import { describe, expect, it } from 'vitest'
import { createSettableClock, systemClock } from './clock'
import { createIdGenerator } from './ids'
import { capturingLogger } from './test-support'

describe('createSettableClock', () => {
  const start = new Date('2026-11-28T09:00:00.000Z')

  it('starts at the given time and moves forward through set', () => {
    const clock = createSettableClock(start, { logger: capturingLogger() })
    expect(clock.now().toISOString()).toBe('2026-11-28T09:00:00.000Z')
    clock.set(new Date('2026-11-28T10:30:00.000Z'))
    expect(clock.now().toISOString()).toBe('2026-11-28T10:30:00.000Z')
  })

  it('ignores and logs an earlier or invalid time', () => {
    const logger = capturingLogger()
    const clock = createSettableClock(start, { logger })
    clock.set(new Date('2026-11-28T08:00:00.000Z'))
    clock.set(new Date('not a date'))
    expect(clock.now().toISOString()).toBe('2026-11-28T09:00:00.000Z')
    expect(logger.lines.map((line) => line.level)).toEqual(['warn', 'warn'])
  })

  it('goes back only through reset', () => {
    const clock = createSettableClock(start, { logger: capturingLogger() })
    clock.set(new Date('2026-11-28T12:00:00.000Z'))
    clock.reset(new Date('2026-11-28T09:00:00.000Z'))
    expect(clock.now().toISOString()).toBe('2026-11-28T09:00:00.000Z')
  })

  it('cannot be moved by mutating what now() returned or the start date', () => {
    const given = new Date(start)
    const clock = createSettableClock(given, { logger: capturingLogger() })
    clock.now().setFullYear(1999)
    given.setFullYear(1999)
    expect(clock.now().toISOString()).toBe('2026-11-28T09:00:00.000Z')
  })

  it('refuses an invalid start', () => {
    expect(() => createSettableClock(new Date('nope'))).toThrow(RangeError)
  })
})

describe('systemClock', () => {
  it('tells the real time', () => {
    const before = Date.now()
    const now = systemClock.now().getTime()
    expect(now).toBeGreaterThanOrEqual(before)
    expect(now - before).toBeLessThan(1000)
  })
})

describe('createIdGenerator', () => {
  it('mints prefixed ids from 16 random bytes in base64url', () => {
    const ids = createIdGenerator()
    const caseId = ids.next('case')
    expect(caseId).toMatch(/^cas_[A-Za-z0-9_-]{22}$/)
    expect(ids.next('media')).toMatch(/^med_[A-Za-z0-9_-]{22}$/)
    expect(ids.next('event')).toMatch(/^evt_/)
    expect(ids.next('effect')).toMatch(/^eff_/)
  })

  it('never repeats an id', () => {
    const ids = createIdGenerator()
    const seen = new Set(Array.from({ length: 2000 }, () => ids.next('ticket')))
    expect(seen.size).toBe(2000)
  })
})
