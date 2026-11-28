import { describe, expect, it } from 'vitest'
import { LookupInputError } from './errors'
import { validateApplianceInput, validateOutageInput, validateTradespeopleInput } from './inputs'
import { applianceHelpQuery, errorCodeOf, MAX_QUERY_LENGTH, outageQuery, tradespeopleQuery } from './queries'

describe('tradespeople queries', () => {
  it('uses the emergency template when urgent', () => {
    const parts = validateTradespeopleInput({ trade: 'Klempner', city: 'Berlin', postalCode: '10115', urgent: true })
    expect(tradespeopleQuery(parts, 'de')).toEqual({ query: 'Klempner Notdienst 10115 Berlin', language: 'de' })
    expect(tradespeopleQuery(parts, 'en').query).toBe('Klempner emergency service 10115 Berlin')
  })

  it('uses the regular template otherwise and works without a postal code', () => {
    const parts = validateTradespeopleInput({ trade: 'Elektriker', city: 'Frankfurt (Oder)', urgent: false })
    expect(tradespeopleQuery(parts, 'de').query).toBe('Elektriker Fachbetrieb Frankfurt (Oder)')
    expect(tradespeopleQuery(parts, 'en').query).toBe('Elektriker company Frankfurt (Oder)')
  })
})

describe('appliance help queries', () => {
  it('asks for the meaning of an error code in the language of the request', () => {
    const german = applianceHelpQuery(validateApplianceInput({ brand: 'Vaillant', model: 'ecoTEC plus VC 206/5-5', symptom: 'F28', language: 'de' }))
    expect(german).toEqual({
      query: 'Vaillant ecoTEC plus VC 206/5-5 Fehlercode F28 Bedeutung Ursache Bedienungsanleitung',
      passageQuery: 'Fehlercode F28 Bedeutung Ursache Abhilfe',
      language: 'de',
      isErrorCode: true,
    })
    const english = applianceHelpQuery(validateApplianceInput({ brand: 'Bosch', model: 'WAN28K20', symptom: 'E:21', language: 'en-GB' }))
    expect(english.query).toBe('Bosch WAN28K20 error code E:21 meaning cause manual')
    expect(english.passageQuery).toBe('error code E:21 meaning cause what to do')
  })

  it('takes the code out of "Fehler F28" and "error code E21"', () => {
    expect(errorCodeOf('Fehler F28')).toBe('F28')
    expect(errorCodeOf('error code E21')).toBe('E21')
    expect(errorCodeOf('Störung: 6A')).toBe('6A')
    expect(errorCodeOf('F.75')).toBe('F.75')
    expect(errorCodeOf('227')).toBe('227')
    expect(errorCodeOf('EA')).toBe('EA')
  })

  it('does not take ordinary words for a code', () => {
    expect(errorCodeOf('kein Warmwasser')).toBeUndefined()
    expect(errorCodeOf('an')).toBeUndefined()
    expect(errorCodeOf('Fehler')).toBeUndefined()
    expect(errorCodeOf('blinkt 3 mal rot')).toBeUndefined()
  })

  it('uses the symptom template for a described problem', () => {
    const built = applianceHelpQuery(validateApplianceInput({ brand: 'Miele', model: 'WCA030 WCS', symptom: 'pumpt nicht ab', language: 'de' }))
    expect(built.query).toBe('Miele WCA030 WCS Problem pumpt nicht ab Störung beheben Bedienungsanleitung')
    expect(built.passageQuery).toBe('pumpt nicht ab Ursache Abhilfe')
    expect(built.isErrorCode).toBe(false)
    const english = applianceHelpQuery(validateApplianceInput({ brand: 'Miele', model: 'WCA030 WCS', symptom: 'does not drain', language: 'en' }))
    expect(english.query).toBe('Miele WCA030 WCS problem does not drain troubleshooting manual')
  })

  it('keeps a word between the model and a symptom that starts with digits', () => {
    const built = applianceHelpQuery(validateApplianceInput({ brand: 'Vaillant', model: 'VC 206/5-5', symptom: '2000 Umdrehungen zu laut', language: 'de' }))
    expect(built.query).toBe('Vaillant VC 206/5-5 Problem 2000 Umdrehungen zu laut Störung beheben Bedienungsanleitung')
  })

  it('refuses parts that only together form an address or a phone number', () => {
    const address = (): unknown => applianceHelpQuery(validateApplianceInput({ brand: 'Kastanienallee', model: '12', symptom: 'F28', language: 'de' }))
    expect(address).toThrow(LookupInputError)
    expect(address).toThrow('lookup input rejected: query (street_address)')
    const phone = (): unknown => applianceHelpQuery(validateApplianceInput({ brand: '0301', model: '234567', symptom: 'F28', language: 'de' }))
    expect(phone).toThrow('lookup input rejected: query (phone_like)')
  })

  it('stays far below the length limit even with the longest inputs', () => {
    const symptom = 'tropft und macht dabei laute Geräusche beim Schleudern im Programm'
    const built = applianceHelpQuery(validateApplianceInput({ brand: 'B'.repeat(40), model: 'M'.repeat(60), symptom, language: 'de' }))
    expect(built.query.length).toBeGreaterThan(200)
    expect(built.query.length).toBeLessThanOrEqual(MAX_QUERY_LENGTH)
  })
})

describe('outage queries', () => {
  it('has a template per kind in both languages', () => {
    const power = validateOutageInput({ kind: 'power', city: 'Berlin', postalCode: '10115', provider: 'Stromnetz Berlin' })
    expect(outageQuery(power, 'de').query).toBe('Stromausfall 10115 Berlin aktuell Störung Stromnetz Berlin')
    expect(outageQuery(power, 'en').query).toBe('power outage 10115 Berlin current Stromnetz Berlin')
    const water = validateOutageInput({ kind: 'water', city: 'Köln' })
    expect(outageQuery(water, 'de').query).toBe('Wasserversorgung Störung Köln aktuell')
    expect(outageQuery(water, 'en').query).toBe('water supply outage Köln current')
    const internet = validateOutageInput({ kind: 'internet', city: 'München', provider: '1&1' })
    expect(outageQuery(internet, 'de').query).toBe('Internet Störung München aktuell 1&1')
    expect(outageQuery(internet, 'en').query).toBe('internet outage München current 1&1')
  })

  it('builds a query for a city whose name contains a street word', () => {
    const parts = validateOutageInput({ kind: 'power', city: 'Neustadt an der Weinstraße', postalCode: '67433', provider: 'Pfalzwerke' })
    expect(outageQuery(parts, 'de').query).toBe('Stromausfall 67433 Neustadt an der Weinstraße aktuell Störung Pfalzwerke')
  })
})
