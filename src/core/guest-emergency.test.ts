import { describe, expect, it } from 'vitest'
import { detectGuestEmergency, guestEmergencyGuidance, type GuestEmergency } from './guest-emergency'

describe('current guest emergencies', () => {
  const reports: [string, GuestEmergency, string][] = [
    ['es brennt in der wohnung', 'fire', 'de'],
    ['Hilfe, hier brennt alles!', 'fire', 'de'],
    ['Wohnungsbrand!', 'fire', 'de'],
    ['Ich sehe Flammen in meiner Wohnung', 'fire', 'de'],
    ['Der Rauchmelder schlägt an und aus der Küche kommt Rauch', 'fire', 'de'],
    ['Mein Freund ist zusammengebrochen und nicht ansprechbar.', 'medical', 'de'],
    ['Es brennt bei uns in der Wohnung!', 'fire', 'de'],
    ['Rauch kommt aus der Steckdose', 'fire', 'de'],
    ['Smoke is coming from the outlet', 'fire', 'en'],
    ['Meine Küche steht in Flammen', 'fire', 'de'],
    ['Überall Rauch, ich komme nicht raus', 'fire', 'de'],
    ['Es brennt in der Wohnung, was soll ich tun, wenn ich nicht rauskomme?', 'fire', 'de'],
    ['The kitchen is on fire, what should I do if I cannot get out?', 'fire', 'en'],
    ['Seit gestern riecht es hier nach Gas', 'gas', 'de'],
    ['Ich glaube, wir haben ein Gasleck', 'gas', 'de'],
    ['Gaslack!', 'gas', 'de'],
    ['Gasleck?', 'gas', 'de'],
    ['Kein Feuer, aber ich rieche Gas.', 'gas', 'de'],
    ['Der CO-Melder schlägt an!', 'gas', 'de'],
    ['Starker Brandgeruch in der Wohnung', 'fire', 'de'],
    ['I smell gas in the kitchen.', 'gas', 'en'],
    ['The carbon monoxide alarm is going off.', 'gas', 'en'],
    ['Meine Tochter atmet nicht', 'medical', 'de'],
    ['Meine Partnerin ist bewusstlos, was soll ich tun, wenn sie wieder aufwacht?', 'medical', 'de'],
    ["My child isn't breathing.", 'medical', 'en'],
    ['Ein Mann bedroht mich mit einem Messer', 'police', 'de'],
    ['Jemand bricht gerade in unsere Wohnung ein!', 'police', 'de'],
    ['Someone is breaking into my apartment!', 'police', 'en'],
  ]
  it.each(reports)('recognizes %s', (text, kind, lang) => {
    expect(detectGuestEmergency(text)).toEqual({ kind, language: lang })
  })

  it.each([
    'Wenn es in der Wohnung brennt, wo finde ich den Fluchtplan?',
    'The guide says what to do if there is a fire in the apartment.',
    'Gestern hieß es im Film, es brennt in der Wohnung.',
    'Das Licht brennt in der Wohnung.', 'Der Herd brennt nicht.', 'Die Kerze brennt.', 'Mein Feuerzeug brennt.',
    'Der Rauchmelder meldet einen niedrigen Batteriestand.', 'Wir hatten ein Gasleck.', 'Das Gasleck wurde bereits repariert.',
    'Der Rauchmelder piept ab und zu, weder Rauch noch Feuer.',
    'Gas ablesen', 'Kein Gasgeruch.', 'What is the gas meter reading?',
    'We had a gas leak last year.', 'I cannot smell gas.',
    'Sie ist nicht mehr bewusstlos.', 'Der Nachbar bedroht mich nicht.',
  ])('leaves maintenance, historic and hypothetical messages in the usual flow: %s', text => {
    expect(detectGuestEmergency(text)).toBeUndefined()
  })

  it.each([['DE','110'], ['AT','133'], ['FR','112']])('uses the police number for %s', (country, number) => {
    expect(guestEmergencyGuidance('police', 'de', country)).toContain(number)
    expect(guestEmergencyGuidance('medical', 'en', country)).toContain('112')
  })

  it('qualifies the EU number when the location is unknown or outside the EU', () => {
    for (const country of [undefined, 'ZZ', 'US']) {
      expect(guestEmergencyGuidance('police', 'en', country)).toContain('local emergency number now. In the EU, dial 112')
    }
  })
})
