import { describe, expect, it } from 'vitest'
import { seedPolicyRules } from '@data/seed'
import { minuteOfDay, minutesWithinHours } from './office-hours'

const berlin = seedPolicyRules.backOffice
const at = (iso: string): Date => new Date(iso)

describe('minutesWithinHours', () => {
  it('counts plain elapsed time during the day (Berlin 10:00 to 10:45)', () => {
    expect(minutesWithinHours(at('2026-11-28T09:00:00.000Z'), at('2026-11-28T09:45:00.000Z'), berlin)).toBe(45)
  })

  it('leaves out the night between 23:00 and 07:00 Berlin time', () => {
    // 22:50 Saturday to 07:20 Sunday Berlin time: 10 minutes before closing, 20 after opening.
    expect(minutesWithinHours(at('2026-11-28T21:50:00.000Z'), at('2026-11-29T06:20:00.000Z'), berlin)).toBe(30)
  })

  it('counts nothing for a wait that lies entirely in the night', () => {
    expect(minutesWithinHours(at('2026-11-28T22:30:00.000Z'), at('2026-11-29T05:30:00.000Z'), berlin)).toBe(0)
  })

  it('counts whole office days over several days', () => {
    // Saturday 10:00 to Monday 10:00 Berlin: 13 h + 16 h + 3 h.
    expect(minutesWithinHours(at('2026-11-28T09:00:00.000Z'), at('2026-11-30T09:00:00.000Z'), berlin)).toBe((13 + 16 + 3) * 60)
  })

  it('follows the switch to summer time: a full office day is still 16 hours', () => {
    // 28 March 2027: clocks in Berlin jump from 02:00 to 03:00.
    expect(minutesWithinHours(at('2027-03-27T22:00:00.000Z'), at('2027-03-28T21:59:00.000Z'), berlin)).toBe(16 * 60)
  })

  it('supports hours that run over midnight', () => {
    const night = { timezone: 'Europe/Berlin', from: '22:00', to: '06:00' }
    // 21:00 to 07:00 Berlin: open from 22:00 to 06:00.
    expect(minutesWithinHours(at('2026-11-28T20:00:00.000Z'), at('2026-11-29T06:00:00.000Z'), night)).toBe(8 * 60)
  })

  it('treats equal from and to as always open', () => {
    const always = { timezone: 'Europe/Vienna', from: '00:00', to: '00:00' }
    expect(minutesWithinHours(at('2026-11-28T09:00:00.000Z'), at('2026-11-29T09:00:00.000Z'), always)).toBe(24 * 60)
  })

  it('returns 0 when the end is not after the start', () => {
    expect(minutesWithinHours(at('2026-11-28T09:00:00.000Z'), at('2026-11-28T08:00:00.000Z'), berlin)).toBe(0)
  })

  it('falls back to UTC for an unknown time zone instead of throwing', () => {
    const odd = { timezone: 'Mars/Olympus', from: '07:00', to: '23:00' }
    expect(minutesWithinHours(at('2026-11-28T06:00:00.000Z'), at('2026-11-28T08:00:00.000Z'), odd)).toBe(60)
  })
})

describe('minuteOfDay', () => {
  it('reads HH:MM and clamps to the day', () => {
    expect(minuteOfDay('07:00')).toBe(420)
    expect(minuteOfDay('23:00')).toBe(1380)
    expect(minuteOfDay('24:00')).toBe(1440)
    expect(minuteOfDay('nonsense')).toBe(0)
  })
})
