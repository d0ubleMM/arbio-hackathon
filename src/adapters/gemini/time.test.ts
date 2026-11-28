import { describe, expect, it } from 'vitest'
import { resolveLocalTime, resolveWindow, weekdayOfLocal } from './time'

const BERLIN = 'Europe/Berlin'
const iso = (text: string, zone = BERLIN): string | undefined => resolveLocalTime(text, zone)?.toISOString()

describe('resolveLocalTime: wall-clock time in a time zone to an instant', () => {
  it('uses the offset that is valid on that day (winter and summer time)', () => {
    expect(iso('2026-12-03T08:00')).toBe('2026-12-03T07:00:00.000Z')
    expect(iso('2026-07-03T08:00')).toBe('2026-07-03T06:00:00.000Z')
    expect(iso('2026-12-03 08:00:30')).toBe('2026-12-03T07:00:30.000Z')
  })

  it('gets both sides of a clock change right', () => {
    // Clocks in Berlin go back on 2026-10-25 at 03:00 and forward on 2026-03-29 at 02:00.
    expect(iso('2026-10-24T23:30')).toBe('2026-10-24T21:30:00.000Z')
    expect(iso('2026-10-25T09:00')).toBe('2026-10-25T08:00:00.000Z')
    expect(iso('2026-03-29T01:30')).toBe('2026-03-29T00:30:00.000Z')
    expect(iso('2026-03-29T09:00')).toBe('2026-03-29T07:00:00.000Z')
  })

  it('works for other zones', () => {
    expect(iso('2026-12-03T08:00', 'Europe/Lisbon')).toBe('2026-12-03T08:00:00.000Z')
    expect(iso('2026-12-03T08:00', 'America/New_York')).toBe('2026-12-03T13:00:00.000Z')
  })

  it('takes a trailing Z as UTC and tolerates trailing text', () => {
    expect(iso('2026-12-03T08:00:00Z')).toBe('2026-12-03T08:00:00.000Z')
    expect(iso('2026-11-28T14:05 (Saturday)')).toBe('2026-11-28T13:05:00.000Z')
  })

  it('accepts a written offset that fits the zone and still does the arithmetic itself', () => {
    expect(iso('2026-12-03T08:00+01:00')).toBe('2026-12-03T07:00:00.000Z')
    // A summer offset written in winter is a slip of one hour: the wall-clock time counts.
    expect(iso('2026-12-03T08:00+02:00')).toBe('2026-12-03T07:00:00.000Z')
  })

  it('rejects a text whose offset cannot belong to the zone, such as a range squeezed into one value', () => {
    expect(iso('2026-12-03T08:00-10:00')).toBeUndefined()
    expect(iso('2026-12-03T08:00+09:00')).toBeUndefined()
  })

  it.each(['', 'tomorrow morning', '2026-13-01T08:00', '2026-02-30T08:00', '2026-12-03T24:30', '2026-12-03', '03.12.2026 08:00'])('rejects %j', (text) => {
    expect(iso(text)).toBeUndefined()
  })

  it('rejects an unknown time zone instead of guessing', () => {
    expect(iso('2026-12-03T08:00', 'Mars/Olympus_Mons')).toBeUndefined()
  })
})

describe('weekdayOfLocal', () => {
  it('names the weekday of the calendar date', () => {
    expect(weekdayOfLocal('2026-11-28T14:05')).toBe('Saturday')
    expect(weekdayOfLocal('2026-12-03T00:10')).toBe('Thursday')
    expect(weekdayOfLocal('Saturday afternoon')).toBeUndefined()
  })
})

describe('resolveWindow', () => {
  const now = new Date('2026-11-28T13:05:00.000Z')
  const window = (from: unknown, to: unknown) => resolveWindow(from, to, BERLIN, now)

  it('returns UTC times for a valid window', () => {
    expect(window('2026-12-03T08:00', '2026-12-03T12:00')).toEqual({ from: '2026-12-03T07:00:00.000Z', to: '2026-12-03T11:00:00.000Z' })
  })

  it('accepts a window that started earlier today', () => {
    expect(window('2026-11-28T08:00', '2026-11-28T10:00')).toEqual({ from: '2026-11-28T07:00:00.000Z', to: '2026-11-28T09:00:00.000Z' })
  })

  it('rejects an end that is not after the start', () => {
    expect(window('2026-12-03T12:00', '2026-12-03T08:00')).toBeUndefined()
    expect(window('2026-12-03T08:00', '2026-12-03T08:00')).toBeUndefined()
  })

  it('rejects a window that lies more than a day in the past', () => {
    expect(window('2026-11-26T08:00', '2026-11-26T12:00')).toBeUndefined()
    expect(window('2025-12-03T08:00', '2025-12-03T12:00')).toBeUndefined()
  })

  it('rejects a window more than a year ahead', () => {
    expect(window('2028-01-10T08:00', '2028-01-10T12:00')).toBeUndefined()
  })

  it('rejects anything that is not two readable times', () => {
    expect(window('', '')).toBeUndefined()
    expect(window('2026-12-03T08:00', '')).toBeUndefined()
    expect(window(undefined, null)).toBeUndefined()
    expect(window(20261203, 20261204)).toBeUndefined()
  })
})
