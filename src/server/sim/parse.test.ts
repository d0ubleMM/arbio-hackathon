import { describe, expect, it } from 'vitest'
import { channelIn, datesIn, guestCountIn, parseDeviceText, parseJobChange, resolveYear, scrubText } from './parse'

describe('parseDeviceText', () => {
  it('reads a critical battery with its level', () => {
    expect(parseDeviceText('Apartment smart lock Lindenhof 11: battery critical (5%).')).toEqual({ kind: 'battery_critical', batteryLevel: 5, personalCode: false })
    expect(parseDeviceText('Batterie kritisch: 7 %')).toMatchObject({ kind: 'battery_critical', batteryLevel: 7 })
    expect(parseDeviceText('Batterie schwach')).toMatchObject({ kind: 'battery_low' })
  })

  it('reads an opening with a personal code', () => {
    expect(parseDeviceText("Courtyard gate opened with Daniel's personal code.")).toEqual({ kind: 'unlocked', personalCode: true })
    expect(parseDeviceText('Haustür mit persönlichem Code geöffnet')).toEqual({ kind: 'unlocked', personalCode: true })
  })

  it('reads an unreachable lock before the entered code', () => {
    expect(parseDeviceText('Keypad Lindenhof 11: code entered, lock not reachable.').kind).toBe('unreachable')
    expect(parseDeviceText('Schloss nicht erreichbar').kind).toBe('unreachable')
  })

  it('falls back to other', () => {
    expect(parseDeviceText('The building door code changes to the December code.').kind).toBe('other')
  })
})

describe('parseJobChange', () => {
  it('maps arriving to started, finishing to finished, else a note', () => {
    expect(parseJobChange('Cleaner Olena arrives at the loft for the departure cleaning. The previous guests are still inside.')).toBe('started')
    expect(parseJobChange('Olena sets the cleaning job to Finished. Checklist: all items ticked.')).toBe('finished')
    expect(parseJobChange('After check-out the cleaner reports two broken glasses.')).toBe('note_added')
    expect(parseJobChange('Reinigung erledigt')).toBe('finished')
  })
})

describe('booking patterns', () => {
  const text = 'New Airbnb booking for Hofgarten Penthouse (Top 12) from 29 November to 2 December, 2 guests.'

  it('finds dates, guests and channel', () => {
    expect(datesIn(text)).toEqual([
      { day: 29, month: 11 },
      { day: 2, month: 12 },
    ])
    expect(guestCountIn(text)).toBe(2)
    expect(channelIn(text)).toBe('airbnb')
    expect(datesIn('Neue Buchung vom 3. Dezember bis 5.12., 4 Gäste')).toEqual([
      { day: 3, month: 12 },
      { day: 5, month: 12 },
    ])
    expect(guestCountIn('4 Gäste')).toBe(4)
    expect(channelIn('Booking.com')).toBe('booking')
    expect(channelIn('New Expedia booking')).toBe('expedia')
    expect(channelIn('a new booking')).toBe('other')
    expect(channelIn('phone')).toBe('other')
  })

  it('puts a January date after a November booking into the next year', () => {
    const reference = new Date('2026-11-28T13:20:00.000Z')
    expect(resolveYear({ day: 2, month: 1 }, reference)).toEqual({ year: 2027, month: 1, day: 2 })
    expect(resolveYear({ day: 29, month: 11 }, reference)).toEqual({ year: 2026, month: 11, day: 29 })
  })
})

describe('scrubText', () => {
  it('removes codes, passwords, phone numbers and e-mail addresses', () => {
    const scrubbed = scrubText('Türcode 4471# ruf an: +49 30 1234 5678 oder 030 12345678, mail a.b@example.org, WLAN-Passwort: Lindenhof!2026, PIN: 1234, Box 9182#.')
    expect(scrubbed).not.toMatch(/4471|1234|5678|12345678|example\.org|Lindenhof!2026|9182/)
    expect(scrubbed).toContain('[hidden]')
  })

  it('leaves ordinary numbers alone', () => {
    expect(scrubText('Fiber outage in 12047 Berlin, fix at 13:00, 148 EUR')).toBe('Fiber outage in 12047 Berlin, fix at 13:00, 148 EUR')
  })
})
