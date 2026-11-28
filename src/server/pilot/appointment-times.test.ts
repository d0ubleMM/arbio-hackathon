import { describe, expect, it } from 'vitest'
import { extractVisitOptions, matchGuestAvailability } from './appointment-times'

const zone = 'Europe/Berlin'
const at = '2026-11-28T22:30:00Z'
const german = 'Das Ersatzteil ist da. Ich könnte morgen um 14 oder um 17 Uhr.'
const english = 'The part is here. I can come tomorrow at two or five p.m.'
const windows = extractVisitOptions(german, at, zone)
const turn = (text: string, from = 'guest') => ({ text, from, at })

describe('local maintenance appointments', () => {
  it('resolves spoken alternatives in the apartment time zone and uses 30 minute simulated visits', () => {
    expect(windows).toEqual([
      { from: '2026-11-29T13:00:00.000Z', to: '2026-11-29T13:30:00.000Z' },
      { from: '2026-11-29T16:00:00.000Z', to: '2026-11-29T16:30:00.000Z' },
    ])
    expect(extractVisitOptions(english, at, zone)).toEqual(windows)
    expect(extractVisitOptions('Morgen um vierzehn oder siebzehn Uhr.', at, zone)).toEqual(windows)
    expect(extractVisitOptions('2026-11-29 14:00 oder 17:00', at, zone)).toEqual(windows)
  })
  it('uses the local calendar on a daylight-saving boundary and rejects ambiguous or unavailable times', () => {
    const boundary = '2026-03-28T23:30:00Z'
    expect(extractVisitOptions('Tomorrow 14:00 or 17:00', boundary, zone)[0]?.from).toBe('2026-03-30T12:00:00.000Z')
    expect(extractVisitOptions('Tomorrow 02:30 or 17:00', '2026-03-28T13:00:00Z', zone)).toEqual([])
    expect(extractVisitOptions('Tomorrow 02:30 or 17:00', '2026-10-24T13:00:00Z', zone)).toEqual([])
    for (const text of ['Heute 14 oder 17 Uhr', '14 oder 17 Uhr', 'Tomorrow two or five', 'Tomorrow 3 pm or 3 pm',
      'Morgen 14 Uhr für 100 Euro oder 17 Uhr', 'Morgen kann ich nicht um 14 oder 17 Uhr', '2026-02-31 15:00 or 17:00', 'Morgen um 14 oder am Mittwoch um 17 Uhr']) {
      expect(extractVisitOptions(text, at, zone), text).toEqual([])
    }
  })
  it('matches guest availability, applying the local date at the time of the actual turn', () => {
    const match = (...text: string[]) => matchGuestAvailability(text.map(s => turn(s)), windows, zone)
    expect(match('Morgen bin ich erst ab 16 Uhr wieder da.')).toEqual({ recommended: 1, conflict: [0] })
    expect(match('I will be back tomorrow after four pm.')).toEqual({ recommended: 1, conflict: [0] })
    expect(match('Tomorrow after 5 pm')).toEqual({ conflict: [0, 1] })
    expect(match('Tomorrow from 5 pm')).toEqual({ recommended: 1, conflict: [0] })
    expect(match('Heute bin ich ab 16 Uhr zu Hause.')).toEqual({ conflict: [] })
    expect(match('The technician is available tomorrow after four pm.')).toEqual({ conflict: [] })
    expect(match('Morgen bin ich ab 16 im Büro und erst um 19 Uhr wieder da.')).toEqual({conflict:[]})
    expect(match('Morgen bin ich nicht ab 16 Uhr da.')).toEqual({ conflict: [] })
    expect(matchGuestAvailability([turn('Morgen ab 16 Uhr', 'staff'), { ...turn('Morgen ab 16 Uhr'), historical:true }], windows, zone)).toEqual({conflict:[]})
  })
  it('uses a guest correction or falls back to a choice when the correction is unclear', () => {
    const initial = turn('Morgen bin ich ab 16 Uhr zuhause.')
    expect(matchGuestAvailability([initial, turn('Korrektur, erst ab 18 Uhr.')], windows, zone)).toEqual({ conflict: [0, 1] })
    expect(matchGuestAvailability([initial, turn('Das passt doch nicht.')], windows, zone)).toEqual({ conflict: [] })
    expect(matchGuestAvailability([initial, turn('Ich brauche noch ein Handtuch.')], windows, zone)).toEqual({ recommended: 1, conflict: [0] })
  })
})
