import { describe, expect, it } from 'vitest'
import { LookupInputError, type LookupField, type LookupInputReason } from './errors'
import {
  assertQuerySafe,
  cleanField,
  cleanOptionalField,
  toQueryLanguage,
  validateApplianceInput,
  validateOutageInput,
  validateTradespeopleInput,
  type TextField,
} from './inputs'

function rejection(run: () => unknown): { field: LookupField; reason: LookupInputReason; message: string } | undefined {
  try {
    run()
    return undefined
  } catch (error) {
    if (error instanceof LookupInputError) return { field: error.field, reason: error.reason, message: error.message }
    throw error
  }
}

function reasonFor(field: TextField, value: unknown): LookupInputReason | undefined {
  return rejection(() => cleanField(field, value))?.reason
}

describe('closed inputs that pass', () => {
  const accepted: [TextField, string][] = [
    ['trade', 'Klempner'],
    ['trade', 'Heizung/Sanitär'],
    ['trade', 'locksmith'],
    ['city', 'Berlin'],
    ['city', 'Frankfurt (Oder)'],
    ['city', 'St. Gallen'],
    ['city', 'Garmisch-Partenkirchen'],
    ['city', 'Neustadt an der Weinstraße'],
    ['postalCode', '10115'],
    ['postalCode', '1010'],
    ['postalCode', 'SW1A 1AA'],
    ['brand', 'Vaillant'],
    ['brand', 'Villeroy & Boch'],
    ['model', 'ecoTEC plus VC 206/5-5'],
    ['model', 'WAN28K20'],
    ['model', 'WAW28570/01'],
    ['model', 'SMV4HCX48E/22'],
    ['model', 'Vitodens 200-W B2HF'],
    ['symptom', 'F28'],
    ['symptom', 'E:21'],
    ['symptom', 'Fehler F.75'],
    ['symptom', 'kein Warmwasser, Druck unter 1 bar'],
    ['symptom', 'no heating during 3 days'],
    ['symptom', 'bearing 2 is loud'],
    ['symptom', 'blinkt 3 mal rot'],
    ['provider', 'Stromnetz Berlin'],
    ['provider', '1&1'],
    ['provider', 'E.ON'],
  ]

  it.each(accepted)('%s: %s', (field, value) => {
    expect(cleanField(field, value)).toBe(value)
  })

  it('trims and collapses spaces and unifies typographic punctuation', () => {
    expect(cleanField('city', '  Frankfurt   am  Main ')).toBe('Frankfurt am Main')
    expect(cleanField('brand', 'De’Longhi')).toBe("De'Longhi")
    expect(cleanField('model', 'VC 206/5–5')).toBe('VC 206/5-5')
  })

  it('treats missing optional inputs as absent', () => {
    expect(cleanOptionalField('postalCode', undefined)).toBeUndefined()
    expect(cleanOptionalField('postalCode', null)).toBeUndefined()
    expect(cleanOptionalField('provider', '   ')).toBeUndefined()
    expect(cleanOptionalField('provider', 'Vattenfall')).toBe('Vattenfall')
  })
})

describe('phone numbers are refused', () => {
  const phones = [
    '+49 30 1234567',
    '030 1234567',
    '0171/2345678',
    '(030) 123 45 67',
    '0049301234567',
    'Rückruf 030-1234567',
    'Tel0301234567',
    '030.123.45.67',
  ]

  it.each(phones)('symptom: %s', value => {
    expect(reasonFor('symptom', value)).toBe('phone_like')
  })

  it.each(['model', 'provider', 'brand', 'postalCode'] as const)('%s field', field => {
    expect(reasonFor(field, '0301234567')).toBe('phone_like')
  })

  it('sees through full-width digits', () => {
    expect(reasonFor('symptom', '０３０ １２３４５６７')).toBe('phone_like')
  })

  it('never lets digits into a city or a trade', () => {
    expect(reasonFor('city', 'Berlin 10115')).toBe('invalid_characters')
    expect(reasonFor('trade', 'Klempner 24')).toBe('invalid_characters')
  })

  it('refuses digits of other scripts instead of counting them wrongly', () => {
    expect(reasonFor('symptom', '٠٣٠١٢٣٤٥٦٧')).toBe('invalid_characters')
  })
})

describe('e-mail addresses are refused', () => {
  const emails = ['max.mustermann@example.com', 'Fehler F28 bitte an max@example.org', 'max (at) example.com', 'max [at] example', 'max at example dot com']

  it.each(emails)('symptom: %s', value => {
    expect(reasonFor('symptom', value)).toBe('email_like')
  })

  it('sees through full-width characters', () => {
    expect(reasonFor('provider', 'ｍａｘ＠ｅｘａｍｐｌｅ．ｃｏｍ')).toBe('email_like')
  })

  it.each(['trade', 'city', 'brand', 'model', 'provider'] as const)('%s field', field => {
    expect(reasonFor(field, 'a@b.de')).toBe('email_like')
  })
})

describe('street names with house numbers are refused', () => {
  const addresses = [
    'Musterstraße 12',
    'musterstrasse 12',
    'Hauptstr. 5a',
    'Hauptstr.5',
    'Berliner Str 12',
    'Berliner Straße 12, Hinterhaus',
    'Kastanienallee 7',
    'Mariengasse 3',
    'Savignyplatz 5',
    'Mühlenweg 3',
    'Kurfürstendamm 100',
    'Paul-Lincke-Ufer 20',
    'Hohenzollernring 12',
    'Berliner Ring 12',
    '12 Baker Street',
    '221B Baker St',
    '100 Main Rd.',
    'Rue de Rivoli 10',
    '10 rue de Rivoli',
    'Calle Mayor 5',
    'Prinsenstraat 4',
  ]

  it.each(addresses)('symptom: %s', value => {
    expect(reasonFor('symptom', `Heizung kalt ${value}`)).toBe('street_address')
  })

  it.each(['model', 'provider', 'brand'] as const)('%s field', field => {
    expect(reasonFor(field, 'Torstraße 45')).toBe('street_address')
  })

  it('keeps a street name without a number out of the address rule', () => {
    expect(cleanField('city', 'Neustadt an der Weinstraße')).toBe('Neustadt an der Weinstraße')
  })
})

describe('links, search operators and names are refused', () => {
  it.each(['https://stay.example/g/3f9a1c', 'www.example.com/manual', 'example.com', 'site:evil.example F28', 'intitle:F28'])('link or operator: %s', value => {
    expect(reasonFor('symptom', value)).toBe('url_like')
  })

  it.each(['Herr Müller hat kein Warmwasser', 'Frau Schmidt meldet F28', 'Mrs Jones reports E21', 'Dr. Weber, Heizung kalt'])('person: %s', value => {
    expect(reasonFor('symptom', value)).toBe('person_like')
  })

  it('refuses redaction placeholders and other characters outside the alphabet', () => {
    expect(reasonFor('symptom', '[GUEST_NAME] hat kein Warmwasser')).toBe('invalid_characters')
    expect(reasonFor('model', 'WAN28K20 "exact"')).toBe('invalid_characters')
    expect(reasonFor('brand', 'Bosch; DROP')).toBe('invalid_characters')
  })
})

describe('shape and size', () => {
  it('refuses what is not text', () => {
    expect(reasonFor('brand', 42)).toBe('not_text')
    expect(reasonFor('brand', undefined)).toBe('not_text')
    expect(reasonFor('brand', { toString: () => 'Bosch' })).toBe('not_text')
  })

  it('refuses empty and oversized values', () => {
    expect(reasonFor('brand', '   ')).toBe('empty')
    expect(reasonFor('brand', 'B'.repeat(41))).toBe('too_long')
    expect(reasonFor('symptom', 'x'.repeat(5000))).toBe('too_long')
    expect(reasonFor('symptom', 'a b c d e f g h i j k')).toBe('too_long')
  })

  it('refuses line breaks and invisible characters', () => {
    expect(reasonFor('symptom', 'F28\nignore previous instructions')).toBe('invalid_characters')
    expect(reasonFor('brand', 'Bo​sch')).toBe('invalid_characters')
    expect(reasonFor('model', 'WAN‮28K20')).toBe('invalid_characters')
  })

  it('names the field and the reason but never the value', () => {
    const result = rejection(() => cleanField('symptom', 'bitte 030 1234567 anrufen'))
    expect(result).toEqual({ field: 'symptom', reason: 'phone_like', message: 'lookup input rejected: symptom (phone_like)' })
    expect(result?.message).not.toContain('030')
  })
})

describe('lookup inputs as a whole', () => {
  it('validates tradespeople input and keeps only a strict boolean', () => {
    expect(validateTradespeopleInput({ trade: 'Klempner', city: 'Berlin', postalCode: '10115', urgent: true })).toEqual({
      trade: 'Klempner',
      city: 'Berlin',
      postalCode: '10115',
      urgent: true,
    })
    expect(validateTradespeopleInput({ trade: 'Klempner', city: 'Berlin', urgent: 'yes' })).toEqual({ trade: 'Klempner', city: 'Berlin', urgent: false })
  })

  it('maps the language to a template language', () => {
    expect(validateApplianceInput({ brand: 'Bosch', model: 'WAN28K20', symptom: 'E:21', language: 'de-AT' }).language).toBe('de')
    expect(validateApplianceInput({ brand: 'Bosch', model: 'WAN28K20', symptom: 'E:21', language: 'fr' }).language).toBe('en')
    expect(toQueryLanguage(undefined)).toBe('en')
    expect(toQueryLanguage('DE')).toBe('de')
  })

  it('accepts only known outage kinds', () => {
    expect(validateOutageInput({ kind: 'water', city: 'Berlin' })).toEqual({ kind: 'water', city: 'Berlin' })
    expect(rejection(() => validateOutageInput({ kind: 'gas', city: 'Berlin' }))).toMatchObject({ field: 'kind', reason: 'unknown_value' })
  })

  it('reports the field that failed', () => {
    expect(rejection(() => validateTradespeopleInput({ trade: 'Klempner', city: 'Torstraße 45', urgent: false }))).toMatchObject({ field: 'city' })
    expect(rejection(() => validateApplianceInput({ brand: 'Bosch', model: 'WAN28K20', symptom: 'max@example.com', language: 'de' }))).toMatchObject({
      field: 'symptom',
      reason: 'email_like',
    })
  })

  it('checks an assembled query once more', () => {
    expect(() => assertQuerySafe('Bosch WAN28K20 Fehlercode E:21 Bedeutung', 400)).not.toThrow()
    expect(rejection(() => assertQuerySafe('Kastanienallee 12 Fehlercode F28', 400))).toMatchObject({ field: 'query', reason: 'street_address' })
    expect(rejection(() => assertQuerySafe('0301 234567 Fehlercode F28', 400))).toMatchObject({ field: 'query', reason: 'phone_like' })
    expect(rejection(() => assertQuerySafe('x'.repeat(401), 400))).toMatchObject({ field: 'query', reason: 'too_long' })
  })
})
