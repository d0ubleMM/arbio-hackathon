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
    ['Fire, police or ambulance now!', 'fire', 'en'],
    ['Feuer, Polizei oder Rettungswagen schnell!', 'fire', 'de'],
    ['The lamp in the bedroom is burning, help!', 'fire', 'en'],
    ['Meine Küche steht in Flammen', 'fire', 'de'],
    ['Überall Rauch, ich komme nicht raus', 'fire', 'de'],
    ['Es brennt in der Wohnung, was soll ich tun, wenn ich nicht rauskomme?', 'fire', 'de'],
    ['The kitchen is on fire, what should I do if I cannot get out?', 'fire', 'en'],
    ['The kitchen is on fire, call me if you see this.', 'fire', 'en'],
    ["The kitchen is on fire and I can't put the fire out.", 'fire', 'en'],
    ['Es brennt in der Küche, noch kein Rauch im Flur.', 'fire', 'de'],
    ['Es brennt in der Küche und wenn ich die Tür öffne kommt Rauch.', 'fire', 'de'],
    ['Es brennt im Schlafzimmer', 'fire', 'de'], ['Das Schlafzimmer brennt', 'fire', 'de'],
    ['Feuer im Bad', 'fire', 'de'], ['Bei uns brennt es!', 'fire', 'de'],
    ['The bedroom is on fire', 'fire', 'en'], ['Fire in the living room', 'fire', 'en'],
    ['The curtains are on fire', 'fire', 'en'], ["I can’t put the fire out", 'fire', 'en'],
    ['Es brennt im Apartment!', 'fire', 'de'],
    ['Im Treppenhaus brennt kein Licht, aber Feuer im Flur!', 'fire', 'de'],
    ['In der Küche brennt ein Topf.', 'fire', 'de'],
    ['Seit gestern riecht es hier nach Gas', 'gas', 'de'],
    ['Ich glaube, wir haben ein Gasleck', 'gas', 'de'],
    ['Gaslack!', 'gas', 'de'],
    ['Gasleck?', 'gas', 'de'],
    ['Kein Feuer, aber ich rieche Gas.', 'gas', 'de'],
    ['Der CO-Melder schlägt an!', 'gas', 'de'],
    ['Starker Brandgeruch in der Wohnung', 'fire', 'de'],
    ['I smell gas in the kitchen.', 'gas', 'en'],
    ['We have a gas leak in the kitchen!', 'gas', 'en'],
    ['Our plumber found a gas leak under the sink!', 'gas', 'en'],
    ['I smell gas, it started last night.', 'gas', 'en'],
    ['Gestern Abend fing es an und jetzt riecht es stark nach Gas.', 'gas', 'de'],
    ['Es riecht in der Küche nach Gas', 'gas', 'de'], ["Hier riecht's nach Gas", 'gas', 'de'],
    ['We have a gas leak detector, but I smell gas now.', 'gas', 'en'],
    ['The gas leak detector is going off.', 'gas', 'en'],
    ['The carbon monoxide alarm is going off.', 'gas', 'en'],
    ['Meine Tochter atmet nicht', 'medical', 'de'],
    ['Mein Vater hat einen Herzinfarkt.', 'medical', 'de'],
    ['Mein Vater hat gerade einen Herzinfarkt gehabt.', 'medical', 'de'],
    ['Mein Vater hat einen Herzinfarkt gehabt und atmet jetzt nicht mehr.', 'medical', 'de'],
    ["My husband is unconscious and I don't know if he is breathing.", 'medical', 'en'],
    ["He's not breathing", 'medical', 'en'], ["She's unconscious", 'medical', 'en'],
    ['Meine Partnerin ist bewusstlos, was soll ich tun, wenn sie wieder aufwacht?', 'medical', 'de'],
    ["My child isn't breathing.", 'medical', 'en'],
    ['Ein Mann bedroht mich mit einem Messer', 'police', 'de'],
    ['Jemand bricht gerade in unsere Wohnung ein!', 'police', 'de'],
    ['Someone is breaking into my apartment!', 'police', 'en'],
    ['We need the police here now.', 'police', 'en'],
    ['Do I need police registration? Someone is attacking me!', 'police', 'en'],
    ["Someone's breaking in", 'police', 'en'],
    ["They're breaking in", 'police', 'en'], ["My son's not breathing", 'medical', 'en'],
    ["Can't put out the fire", 'fire', 'en'],
    ['The light in the bedroom is on fire.', 'fire', 'en'], ['Fire, please help!', 'fire', 'en'],
  ]
  it.each(reports)('recognizes %s', (text, kind, lang) => {
    expect(detectGuestEmergency(text)).toEqual({ kind, language: lang })
  })

  it.each([
    'Wenn es in der Wohnung brennt, wo finde ich den Fluchtplan?',
    'The guide says what to do if there is a fire in the apartment.',
    'Gestern hieß es im Film, es brennt in der Wohnung.',
    'Das Licht brennt in der Wohnung.', 'Der Herd brennt nicht.', 'Die Kerze brennt.', 'Mein Feuerzeug brennt.',
    'In der Küche brennt das Licht nicht.', 'Im Treppenhaus brennt kein Licht.', 'Im Zimmer brennt die Lampe die ganze Nacht.',
    'Do I need police registration for my stay?', 'do we need police report for the insurance',
    'Who do I call in case of a gas leak?', 'is there a gas leak detector', 'We have a gas leak detector in the kitchen.',
    'Mein Vater hat einen Herzinfarkt gehabt.', "He’s not breathing loudly.", "She’s not unconscious.",
    'The gas leak was repaired.', 'Im Bad brennt eine Kerze.',
    'In der Küche brennt es nicht.', 'Im Bad brennt es nicht mehr.',
    'Im Flur brennt seit gestern das Licht.', 'Im Flur brennt auch das Licht.', 'Im Flur brennt tagsüber das Licht.',
    'The light in the bedroom is burning.', 'Fire, police or ambulance?', 'Feuer, Polizei oder Rettungsdienst?',
    'The gas leak has been fixed.', 'Do I need police for registration?',
    'I need the police report number for my insurance.', 'The fire is out.', 'Bei uns brennt es nicht.',
    'If the bedroom is on fire, call the police immediately.',
    'Gestern sagte sie mir, mein Vater ist bewusstlos.', 'The lamp in the bedroom is on.',
    'What happens if the carbon monoxide alarm goes off and someone is unconscious?',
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
