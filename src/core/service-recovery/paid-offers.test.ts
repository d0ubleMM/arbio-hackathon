import { describe, expect, it } from 'vitest'
import type { GuestTone, VoiceEmotionLabel } from '../contracts'
import {
  compensationOffer,
  GUEST_TEXT,
  MEDIA_REQUEST,
  SYSTEM_ACTION_STEP,
  VERIFICATION_REASON,
} from '../decision/messages'
import { partAPlaybooks } from '../../../data/seed/playbooks/part-a'
import {
  accessPlaybook,
  cleanlinessPlaybook,
  compensationClaimPlaybook,
  doubleBookingPlaybook,
  missingItemPlaybook,
  noisePlaybook,
  parkingPlaybook,
} from '../../../data/seed/playbooks/part-b'
import {
  guardIssueReply,
  offersPaidExtra,
  paidOfferFallback,
  replacePaidOffers,
} from './paid-offers'

const ALL_VOICE_EMOTIONS: readonly VoiceEmotionLabel[] = ['positive', 'calm', 'stressed', 'upset', 'unknown']
const ALL_GUEST_TONES: readonly GuestTone[] = ['calm', 'frustrated', 'distressed']

describe('offersPaidExtra: detects commercial paid extras and upsells (EN & DE)', () => {
  it.each([
    // Late check-out & early check-in
    'Would you like to add a late check-out until 14:00 for €25?',
    'Late checkout is available for EUR 25.',
    'You can book early check-in for a small fee of €20.',
    'Early check-in is €20 extra.',
    'Book our paid late check-out option via this payment link.',
    'Would you like a late check-out? It is only €25.',
    'Möchtest du für 25 € einen späten Check-out hinzubuchen?',
    'Später Check-out ist für 25 EUR buchbar.',
    'Gegen 20 € Aufpreis ist auch ein früher Check-in möglich.',
    'Für einen späten Check-out fällt eine Gebühr von 25 € an.',
    'Möchtest du einen späten Check-out? Der Aufpreis beträgt nur 25 €.',

    // Stay extensions & extra nights
    'Would you like to extend your stay by two extra nights at €110/night?',
    'You can book another night at our special rate of €99 per night.',
    'Extend your stay today and get 15% off the extra night.',
    'Would you like to stay longer? You can extend your stay for just €89 a night.',
    'Möchtest du deinen Aufenthalt für 110 € pro Nacht verlängern?',
    'Du kannst jetzt eine weitere Nacht für 95 EUR buchen.',
    'Buche jetzt eine Verlängerungsnacht zum Sonderpreis von 95 €.',
    'Du kannst deinen Aufenthalt gegen Aufpreis verlängern.',

    // Paid parking & garage upsells
    'While we look into the heating, would you like to book a parking space for €15 per day?',
    'You can also add underground parking to your stay for €20/day.',
    'Private garage parking is available to book for an extra €12 per night.',
    'Optional valet parking is available as a paid add-on.',
    'Would you like to book a parking space for your stay?',
    'Du kannst außerdem einen Tiefgaragenplatz für 18 € pro Tag hinzubuchen.',
    'Einen Tiefgaragenplatz bieten wir für 15 € pro Tag an.',
    'Möchtest du einen kostenpflichtigen Parkplatz für 15 € dazubuchen?',
    'Gegen einen kleinen Aufpreis von 15 € pro Tag kannst du einen Stellplatz buchen.',

    // Hotel extras, room upgrades & paid priority/Wi-Fi/cleaning
    'While we sort out the boiler, you can upgrade to our larger suite for €45 per night.',
    'Treat yourself to a room upgrade starting at €35/night.',
    'We also offer a breakfast package for €19 per person.',
    'Would you like to book our breakfast box or airport shuttle?',
    'Book our airport transfer for €40 directly through our payment link.',
    'Interested in our welcome package with prosecco and snacks?',
    'Upgrade to high-speed premium Wi-Fi for €9.99 a day.',
    'We offer optional mid-stay cleaning for €35.',
    'Add spa access for €25 per guest to relax while you wait.',
    'For a €39 priority fee, we can dispatch an express technician.',
    'Paid luggage storage is available for €10 per bag.',
    'You can purchase an extra bed for €30 per night.',
    'For just €12 extra, you can add our laundry service.',
    'You can book a nearby partner hotel room through us for €150 per night.',
    'Use promo code STAY15 for 15% off your next booking.',
    'Gegen 45 € Aufpreis pro Nacht kannst du auf ein größeres Apartment upgraden.',
    'Unser Frühstückspaket kannst du für 19 € pro Person dazubuchen.',
    'Möchtest du unser Frühstückspaket oder unseren Flughafentransfer buchen?',
    'Buche unseren Flughafentransfer für 40 € über den Zahlungslink.',
    'Interesse an unserem Willkommenspaket mit Prosecco?',
    'Upgrade jetzt auf Highspeed-WLAN für 9,99 € pro Tag.',
    'Eine kostenpflichtige Zwischenreinigung bieten wir für 35 € an.',
    'Für 25 € pro Person kannst du auch Spa-Zugang buchen.',
    'Gegen eine Express-Gebühr von 39 € kommt ein Priority-Techniker.',
    'Gegen einen kleinen Aufpreis kannst du ein Zustellbett oder Gepäckaufbewahrung buchen.',
    'Sonderangebot: Sichere dir 15 % Rabatt auf eine Verlängerungsnacht.',
    'Mit dem Rabattcode STAY15 sparst du 15 % bei deiner nächsten Buchung.',

    // Disguised upsells mixed with apology or free perk
    'I am sorry about the heating issue, and while we wait you can upgrade to our suite for €45 per night.',
    'Es tut mir leid wegen der Heizung, aber gegen 29 € Aufpreis kannst du einen späten Check-out buchen.',
    'Get free coffee when you upgrade to a larger suite for €45 per night.',
    'Du bekommst ein kostenloses Getränk, wenn du für 50 € auf die Suite upgradest.',
    'Du bekommst ein kostenloses Getränk, wenn du für 50 € in die Suite wechselst.',
    'Switch to our penthouse for €50 per night while we check the boiler.',
    'I am sorry about the Wi-Fi outage — for only €14.99 you can add our pocket Wi-Fi add-on.',
    'Wir buchen dir gegen 25 € einen späten Check-out dazu.',
    'Für 15 € pro Tag kannst du auch unsere Tiefgarage nutzen.',
    'You can use our underground parking for €15 a day.',
    'Late check-out until 14:00 costs €25, or you can book breakfast for €19.',
    'Später Check-out bis 14 Uhr kostet 25 €.',
  ])('flags paid offer: %s', text => {
    expect(offersPaidExtra(text)).toBe(true)
  })
})

describe('offersPaidExtra: preserves ordinary issue discussion, goodwill and follow-up', () => {
  it.each([
    // Broken garage gate & parking access troubleshooting (NOT a paid parking upsell)
    'The garage gate does not open. Please press the button on the remote two or three times and wait about ten seconds.',
    'Das Garagentor geht nicht auf. Drück die Taste auf der Fernbedienung bitte zwei- oder dreimal und warte etwa zehn Sekunden.',
    'I see you are outside the garage with your car. The remote for the garage stays in the kitchen drawer.',
    'Du stehst vor der Garage. Die Fernbedienung für die Tiefgarage liegt in der Küchenschublade.',
    'The garage gate is broken, so I have asked our local team to inspect the parking entrance.',
    'Ich habe ein Ticket für das defekte Garagentor erstellt. Unser Team prüft die Tiefgarage.',
    'Would you like help with your booked parking space?',
    'Möchtest du Hilfe mit deinem gebuchten Stellplatz in der Tiefgarage?',
    'Since you could not use the garage space you paid for, we will refund the €15 parking fee.',
    'Da du deinen bezahlten Parkplatz wegen des defekten Tors nicht nutzen konntest, erstatten wir dir die 15 € Parkgebühr.',

    // Regular check-out / stay timing / declined late check-out / free relocation / hotel triage
    'Your reservation shows regular check-out at 10:00. We will make sure the heating is fixed before you leave.',
    'Für deine Buchung gilt der reguläre Check-out um 11:00 Uhr.',
    'I am sorry, a later check-out does not work this time: the cleaning team cannot move the cleaning of your apartment.',
    'Es tut mir leid, ein späterer Check-out klappt diesmal nicht: Das Reinigungsteam kann die Reinigung deiner Wohnung nicht verschieben.',
    'If it helps: you can leave your bags close by until your departure.',
    'Falls es hilft: Bis zu deiner Abreise kannst du dein Gepäck in der Nähe abgeben.',
    'I will check which replacement apartment we can hold for your remaining nights.',
    'Ich prüfe, welche Ersatzwohnung wir für deine übrigen Nächte reservieren können.',
    'I understand you asked about a hotel because there is no heating tonight; our team is checking options for you.',
    'We can move you to Loft 4.1 free of charge.',
    'Wir können dir ohne Aufpreis eine größere Ersatzwohnung zur Verfügung stellen.',
    'As a complimentary goodwill gesture, you can have a free late check-out until 13:00 at no extra cost.',
    'Als kostenlose Kulanz kannst du ohne Aufpreis einen späten Check-out bis 13:00 Uhr nutzen.',
    'We can offer you a complimentary room upgrade at no extra cost.',
    'Wir bieten dir kostenlos ein Upgrade auf Loft 4.1 ohne Aufpreis an.',
    'Wir upgraden dich kostenlos und ohne Aufpreis auf Loft 4.1.',
    'Our heating repair is free; there is no fee for the visit, and check-out remains at 11:00.',

    // Authentic issue troubleshooting, no-charge notices, handoff, privacy
    'The thermostat display shows 17 degrees and error code F.28. Please do not reset the boiler; I am arranging a maintenance visit.',
    'Das Display zeigt 17 Grad und den Fehler F.28. Bitte setz die Therme nicht zurück; ich organisiere einen Techniker.',
    'Turn Wi-Fi off and back on on your device, then open a web page. Does the connection work now?',
    'Schalte das WLAN auf deinem Gerät einmal aus und wieder ein und öffne eine Webseite. Funktioniert die Verbindung jetzt?',
    'I have opened a remote diagnostics ticket. We will check the connection and previous outage reports.',
    'Is the water staying in the basin, or is it reaching the floor?',
    'Would you like me to request cleaning? The cleaning team will bring fresh towels and bed linen.',
    'Soll ich die Reinigung für dich anfragen? Das Reinigungsteam bringt frische Handtücher und Bettwäsche.',
    'There is no extra charge for the technician visit.',
    'Für den Technikereinsatz entstehen dir natürlich keine zusätzlichen Kosten.',
    'We do not charge a fee for replacing the lock battery.',
    'Wir berechnen dafür keine Gebühr. Du brauchst kein kostenpflichtiges Upgrade.',
    'I am asking a member of the service team to join this call.',
    'Dieses Bild bleibt auf dem Gerät und dem lokalen Server. Zeig nur die Anzeige, ohne Personen, Codes oder persönliche Texte.',

    // Goodwill, service recovery & end-of-stay follow-up (Main root)
    'Is there anything we could do to make this right for you?',
    'Was können wir tun, um das für dich wiedergutzumachen?',
    'We would like to offer you a €25.00 voucher to make up for the inconvenience.',
    'Als Wiedergutmachung bieten wir dir einen Gutschein über 25,00 € an.',
    'Checking in at the end of your stay: is everything working after the fix? Are you satisfied with our help?',
    'Bevor dein Aufenthalt endet: Ist nach der Reparatur alles in Ordnung? Bist du mit unserer Hilfe zufrieden?',
    'How would you rate our customer service from 1 (poor) to 5 (excellent)?',
    'Wie bewertest du unseren Kundenservice von 1 (schlecht) bis 5 (sehr gut)?',
    'Would you like a customer service representative to call you back as soon as possible? Reply yes or no thanks.',
    'Möchtest du so schnell wie möglich einen Rückruf vom Kundenservice? Antworte mit Ja oder Nein danke.',
    'I have sent your callback request to our customer service team.',
    'Ich habe deinen Rückrufwunsch an den Kundenservice weitergegeben.',
    'Thank you for rating our service!',
    'Danke für deine Bewertung!',
    '',
    '   ',
  ])('allows legitimate text: %s', text => {
    expect(offersPaidExtra(text)).toBe(false)
    expect(guardIssueReply(text, 'en')).toEqual({
      blocked: false,
      text,
      preservedUsefulSpeech: true,
    })
  })

  it('produces zero false positives across core decision messages and compensation templates', () => {
    const localizedSets = [
      ...Object.values(GUEST_TEXT),
      ...Object.values(MEDIA_REQUEST),
      ...Object.values(VERIFICATION_REASON),
      ...Object.values(SYSTEM_ACTION_STEP),
    ]
    for (const entry of localizedSets) {
      expect(offersPaidExtra(entry.en), entry.en).toBe(false)
      if (entry.de) expect(offersPaidExtra(entry.de), entry.de).toBe(false)
    }

    for (const kind of ['refund', 'discount', 'voucher'] as const) {
      for (const language of ['en', 'de'] as const) {
        const text = compensationOffer(kind, { amountMinor: 2500, currency: 'EUR' }, language)
        expect(offersPaidExtra(text), text).toBe(false)
      }
    }
  })

  it('produces zero false positives across part-A and part-B issue playbooks and garage-access instructions', () => {
    const issuePlaybooks = [
      ...partAPlaybooks,
      accessPlaybook,
      cleanlinessPlaybook,
      missingItemPlaybook,
      noisePlaybook,
      doubleBookingPlaybook,
      compensationClaimPlaybook,
    ]
    for (const playbook of issuePlaybooks) {
      for (const fact of playbook.facts) {
        if (!fact.askGuest) continue
        expect(offersPaidExtra(fact.askGuest.en), `${playbook.id}:${fact.key}:en`).toBe(false)
        if (fact.askGuest.de) expect(offersPaidExtra(fact.askGuest.de), `${playbook.id}:${fact.key}:de`).toBe(false)
      }
      for (const step of playbook.selfHelp) {
        expect(offersPaidExtra(step.instruction.en), `${playbook.id}:${step.id}:en`).toBe(false)
        if (step.instruction.de) expect(offersPaidExtra(step.instruction.de), `${playbook.id}:${step.id}:de`).toBe(false)
      }
      if (playbook.safety.guestSafetyNote) {
        expect(offersPaidExtra(playbook.safety.guestSafetyNote.en)).toBe(false)
        if (playbook.safety.guestSafetyNote.de) expect(offersPaidExtra(playbook.safety.guestSafetyNote.de)).toBe(false)
      }
    }

    const garageStep = parkingPlaybook.selfHelp.find(step => step.id === 'fetch_garage_remote')!
    expect(offersPaidExtra(garageStep.instruction.en)).toBe(false)
    expect(offersPaidExtra(garageStep.instruction.de!)).toBe(false)
  })
})

describe('guardIssueReply & replacePaidOffers: preserves useful speech and falls back deterministically', () => {
  it('strips a trailing upsell sentence while preserving authentic issue speech in English', () => {
    const input =
      'I see error code F.28 on the boiler display and I am requesting maintenance. While we sort that out, would you like to upgrade to our larger suite for €45 per night?'
    const result = guardIssueReply(input, 'en')
    expect(result).toEqual({
      blocked: true,
      preservedUsefulSpeech: true,
      text: 'I see error code F.28 on the boiler display and I am requesting maintenance.',
    })
    expect(offersPaidExtra(result.text)).toBe(false)
  })

  it('strips a trailing upsell sentence while preserving authentic issue speech in German', () => {
    const input =
      'Das Display zeigt 17 Grad und den Fehler F.28. Gegen 25 € Aufpreis kannst du übrigens auch einen späten Check-out hinzubuchen.'
    const result = guardIssueReply(input, 'de')
    expect(result).toEqual({
      blocked: true,
      preservedUsefulSpeech: true,
      text: 'Das Display zeigt 17 Grad und den Fehler F.28.',
    })
    expect(offersPaidExtra(result.text)).toBe(false)
  })

  it('salvages useful issue speech from a single mixed-clause sentence (EN & DE)', () => {
    const en = guardIssueReply(
      'The thermostat shows 17 degrees, and for €25 you can also add a late check-out.',
      'en',
    )
    expect(en).toEqual({
      blocked: true,
      preservedUsefulSpeech: true,
      text: 'The thermostat shows 17 degrees.',
    })

    const de = guardIssueReply(
      'Die Heizung wird heute geprüft; gegen 19 € Aufpreis kannst du außerdem unser Frühstückspaket dazubuchen.',
      'de',
    )
    expect(de).toEqual({
      blocked: true,
      preservedUsefulSpeech: true,
      text: 'Die Heizung wird heute geprüft.',
    })
  })

  it('drops anaphoric clauses describing a dropped paid upgrade instead of keeping dangling references', () => {
    const result = guardIssueReply(
      'We have a larger suite available for €45 per night, and it has a working heater.',
      'en',
    )
    expect(result).toEqual({
      blocked: true,
      preservedUsefulSpeech: false,
      text: paidOfferFallback('en'),
    })
    expect(offersPaidExtra(result.text)).toBe(false)
  })

  it('strips both sentences of a cross-sentence split upsell while keeping earlier issue guidance', () => {
    const en = guardIssueReply(
      'I see error F.28 on the boiler. Would you like a late check-out? It is only €25.',
      'en',
    )
    expect(en).toEqual({
      blocked: true,
      preservedUsefulSpeech: true,
      text: 'I see error F.28 on the boiler.',
    })

    const de = guardIssueReply(
      'Das Display zeigt 17 Grad. Möchtest du einen späten Check-out? Er kostet nur 25 €.',
      'de',
    )
    expect(de).toEqual({
      blocked: true,
      preservedUsefulSpeech: true,
      text: 'Das Display zeigt 17 Grad.',
    })
  })

  it('strips trailing anaphoric upsell detail sentences after a blocked commercial offer', () => {
    const result = guardIssueReply(
      'I see error F.28 on the boiler. Would you like to upgrade to our suite for €45 per night? It also includes breakfast and late check-out.',
      'en',
    )
    expect(result).toEqual({
      blocked: true,
      preservedUsefulSpeech: true,
      text: 'I see error F.28 on the boiler.',
    })
    expect(offersPaidExtra(result.text)).toBe(false)
  })

  it('replaces pure upsells and filler-only turns with deterministic EN/DE fallbacks', () => {
    const en = guardIssueReply('By the way, would you like to add our breakfast package for €19?', 'en')
    expect(en).toEqual({
      blocked: true,
      preservedUsefulSpeech: false,
      text: paidOfferFallback('en'),
    })
    expect(offersPaidExtra(en.text)).toBe(false)

    const de = guardIssueReply('Übrigens kannst du unseren Flughafentransfer für 40 € dazubuchen.', 'de-AT')
    expect(de).toEqual({
      blocked: true,
      preservedUsefulSpeech: false,
      text: paidOfferFallback('de'),
    })
    expect(offersPaidExtra(de.text)).toBe(false)
  })

  it('preserves a legitimate goodwill refund sentence while stripping a piggybacked paid offer', () => {
    const input =
      'We will refund your €15 parking fee because the garage gate was stuck. You can also book our breakfast package for €19.'
    const cleaned = replacePaidOffers(input, 'en')
    expect(cleaned).toBe('We will refund your €15 parking fee because the garage gate was stuck.')
    expect(offersPaidExtra(cleaned)).toBe(false)
  })
})

describe('regression across all emotion labels and bounded runtime behavior', () => {
  it.each(ALL_VOICE_EMOTIONS)(
    'blocks paid upsells and preserves useful issue speech identically for voice emotion %s',
    emotion => {
      const enOffer = `(${emotion}) I see the router light is red. Would you like to add late check-out for €25?`
      const deOffer = `(${emotion}) Die Routerleuchte blinkt rot. Möchtest du für 25 € einen späten Check-out hinzubuchen?`
      expect(offersPaidExtra(enOffer)).toBe(true)
      expect(offersPaidExtra(deOffer)).toBe(true)

      const enClean = guardIssueReply(enOffer, 'en')
      const deClean = guardIssueReply(deOffer, 'de')
      expect(enClean.blocked).toBe(true)
      expect(enClean.preservedUsefulSpeech).toBe(true)
      expect(enClean.text).toBe(`(${emotion}) I see the router light is red.`)
      expect(offersPaidExtra(enClean.text)).toBe(false)

      expect(deClean.blocked).toBe(true)
      expect(deClean.preservedUsefulSpeech).toBe(true)
      expect(deClean.text).toBe(`(${emotion}) Die Routerleuchte blinkt rot.`)
      expect(offersPaidExtra(deClean.text)).toBe(false)
    },
  )

  it.each(ALL_GUEST_TONES)(
    'never relaxes the no-paid-upsell rule for guest tone %s',
    tone => {
      const offer = `Tone ${tone}: You can upgrade to a larger apartment for €45 per night.`
      expect(offersPaidExtra(offer)).toBe(true)
      const replacement = replacePaidOffers(offer, 'en')
      expect(replacement).toBe(paidOfferFallback('en'))
      expect(offersPaidExtra(replacement)).toBe(false)
    },
  )

  it('evaluates large strings deterministically without catastrophic backtracking', () => {
    const benign = 'The garage gate remote stays in the kitchen drawer. '.repeat(400)
    const start = process.cpuUsage()
    expect(offersPaidExtra(benign)).toBe(false)
    expect(offersPaidExtra(`${benign} You can book late check-out for €25.`)).toBe(true)
    const elapsed = process.cpuUsage(start)
    expect((elapsed.user + elapsed.system) / 1000).toBeLessThan(250)
  })
})
