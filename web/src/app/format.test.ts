import { describe, expect, it } from 'vitest'
import { categoryLabel, formatDay, formatMoney, formatSince, formatTime, formatWindow, langFromTag, questionContextLine } from './format'

// Saturday 28 November 2026, 10:36 in Berlin (UTC+1).
const now = new Date('2026-11-28T09:36:00.000Z')

describe('format', () => {
  it('shows Berlin time with tabular 24 h clock', () => {
    expect(formatTime('2026-11-28T13:20:00.000Z', 'de')).toBe('14:20')
    expect(formatTime('2026-11-28T13:20:00.000Z', 'en')).toBe('14:20')
  })

  it('names today and tomorrow in the flat’s time zone', () => {
    expect(formatDay('2026-11-28T22:30:00.000Z', now, 'de')).toBe('heute')
    expect(formatDay('2026-11-28T23:30:00.000Z', now, 'de')).toBe('morgen')
    expect(formatDay('2026-11-29T07:00:00.000Z', now, 'en')).toBe('tomorrow')
  })

  it('formats windows the way people say them', () => {
    expect(formatWindow({ from: '2026-11-28T15:00:00.000Z', to: '2026-11-28T16:00:00.000Z' }, now, 'de')).toBe('heute 16:00–17:00')
    expect(formatWindow({ from: '2026-11-28T15:10:00.000Z', to: '2026-11-28T15:10:00.000Z' }, now, 'de')).toBe('gegen 16:10')
    expect(formatWindow({ from: '2026-11-29T06:00:00.000Z', to: '2026-11-29T07:00:00.000Z' }, now, 'en')).toBe('tomorrow 07:00–08:00')
  })

  it('says how long someone has been waiting', () => {
    expect(formatSince('2026-11-28T09:30:00.000Z', now, 'de')).toBe('seit 6 Min.')
    expect(formatSince('2026-11-28T07:12:00.000Z', now, 'de')).toBe('seit 2 Std. 24 Min.')
    expect(formatSince('2026-11-28T09:36:00.000Z', now, 'en')).toBe('just now')
  })

  it('formats money from minor units', () => {
    expect(formatMoney({ amountMinor: 18000, currency: 'EUR' }, 'de').replace(/\s/g, ' ')).toBe('180 €')
    expect(formatMoney({ amountMinor: 2450, currency: 'EUR' }, 'en')).toBe('€24.50')
  })

  it('maps language tags', () => {
    expect(langFromTag('de-AT')).toBe('de')
    expect(langFromTag('en-GB')).toBe('en')
    expect(langFromTag('it')).toBe('de')
  })
})

describe('categoryLabel', () => {
  it('names a category in plain words and never shows the raw code', () => {
    expect(categoryLabel('key_handover', 'de')).toBe('Schlüsselübergabe')
    expect(categoryLabel('key_handover', 'en')).toBe('Key handover')
    expect(categoryLabel('smoke_detector', 'de')).toBe('Rauchmelder')
    expect(categoryLabel('hot_water', 'en')).toBe('Hot water')
    expect(categoryLabel('something_new', 'de')).toBe('something new')
    expect(categoryLabel(null, 'de')).toBe('–')
  })
})

describe('questionContextLine', () => {
  it('localizes the generated category with the same label as the case heading', () => {
    expect(questionContextLine('Category: key_handover', 1, 'de')).toBe('Kategorie: Schlüsselübergabe')
    expect(questionContextLine('Category: key_handover', 1, 'en')).toBe('Category: Key handover')
    expect(questionContextLine('Category: not classified yet', 1, 'de')).toBe('Kategorie: Noch nicht eingeordnet')
    expect(questionContextLine('Category: something_new', 1, 'en')).toBe('Category: something new')
  })

  it('preserves other contextual lines and verbatim guest statements', () => {
    expect(questionContextLine('Category: key_handover', 3, 'de')).toBe('Category: key_handover')
    expect(questionContextLine('Guest: Category: key_handover', 1, 'de')).toBe('Guest: Category: key_handover')
    expect(questionContextLine('Category: key_handover is on my reservation.', 1, 'de')).toBe('Category: key_handover is on my reservation.')
  })
})
