import type { EvalCase } from '@core/contracts'
import { classification, factExtraction } from './build'

/**
 * Cases from the incoming guest messages in data/conversations.json.
 *
 * Ids: cls-conv-<conversation index>-<message index> and fx-conv-<conversation index>-<message index>,
 * both indexes as in the file (0-based). Tag conv:<index> names the conversation; a situation id is added
 * where the conversation belongs to one of the 14 situations or is its history.
 *
 * Messages that state no problem and no request ("Lovely place!") are kept with category null, so that a
 * classifier is also tested on not inventing a problem. Confirmations of a fix are null with confirms_fix.
 * The guest's company is replaced by [COMPANY]: an employer next to a stay identifies a person.
 */

const C = 'pack_conversation' as const

export const conversationClassificationCases: EvalCase[] = [
  // conv 0: Garden Flat 02, October, the earlier mould case (history of S03)
  classification({
    id: 'cls-conv-00-2', origin: C, language: 'en', tags: ['conv:0', 'S03', 'history', 'media'],
    text: 'Hi, there is a lot of black mould in the bathroom, see photos. It smells.',
    category: 'mould',
  }),
  // conv 1: Kanalblick 1.2, dirty on arrival
  classification({
    id: 'cls-conv-01-2', origin: C, language: 'en', tags: ['conv:1', 'arrival', 'mixed_language'],
    text: 'Bonjour, we just arrived. There is hair in the shower and the floor is dusty. Not nice after a long trip.',
    category: 'cleanliness',
  }),
  classification({
    id: 'cls-conv-01-5', origin: C, language: 'en', tags: ['conv:1', 'confirms_fix', 'mixed_language'],
    text: 'Cleaner came, ok now. Merci.',
    category: null,
  }),
  // conv 2: Kanalblick 1.2, slow wifi before the router was replaced (history of S09)
  classification({
    id: 'cls-conv-02-2', origin: C, language: 'en', tags: ['conv:2', 'S09', 'history', 'remote_worker'],
    text: 'Hi, the wifi is very slow today, video calls keep dropping. Speed test shows 3 Mbit.',
    category: 'wifi',
  }),
  classification({
    id: 'cls-conv-02-4', origin: C, language: 'en', tags: ['conv:2', 'S09', 'history', 'needs_context'],
    text: 'Did it, same.',
    category: 'wifi',
  }),
  // conv 3: Lindenhof Loft 31, November, the cold night that S12 is about
  classification({
    id: 'cls-conv-03-2', origin: C, language: 'en', tags: ['conv:3', 'S12', 'no_problem'],
    text: "Hi, we're in. Lovely place!",
    category: null,
  }),
  classification({
    id: 'cls-conv-03-3', origin: C, language: 'en', tags: ['conv:3', 'S12', 'history'],
    text: "Hi, the heating is off and the display on the boiler says F28. It's freezing.",
    category: 'heating',
  }),
  classification({
    id: 'cls-conv-03-5', origin: C, language: 'en', tags: ['conv:3', 'S12', 'history', 'needs_context'],
    text: "Reset didn't help, it goes off again after a few minutes.",
    category: 'heating',
  }),
  classification({
    id: 'cls-conv-03-8', origin: C, language: 'en', tags: ['conv:3', 'S12', 'confirms_fix'],
    text: 'Heater arrived, thanks.',
    category: null,
  }),
  classification({
    id: 'cls-conv-03-9', origin: C, language: 'en', tags: ['conv:3', 'S12', 'confirms_fix', 'negative_tone'],
    text: 'Technician was here, heating works again. Not great to be cold for a night and to wait all morning though.',
    category: null,
  }),
  classification({
    id: 'cls-conv-03-11', origin: C, language: 'en', tags: ['conv:3', 'S12', 'no_problem', 'checkout'],
    text: 'Checked out, keys not needed I guess. Bye',
    category: null,
  }),
  classification({
    id: 'cls-conv-03-12', origin: C, language: 'en', tags: ['conv:3', 'S12', 'review_threat', 'broken_promise', 'requests_compensation'],
    text: 'Hi, two weeks ago you told me someone would contact me about compensation for the night without heating. Nobody did. I paid 4 nights, one of them we froze and the next day we waited for the technician until noon. I think 40% back is fair. Otherwise I will mention it in my review, today is the last day I can write it.',
    category: 'compensation_claim',
  }),
  // conv 4: Hofgarten Top 3, slow shower drain (closest standard type: plumbing at the shower)
  classification({
    id: 'cls-conv-04-2', origin: C, language: 'en', tags: ['conv:4', 'drain', 'closest_fit'],
    text: 'Morning, the shower drains very slowly, we are standing in water.',
    category: 'tap',
  }),
  // conv 5: Stadtbahn Studio, nine days before the bed bugs of S11: an early sign
  classification({
    id: 'cls-conv-05-2', origin: C, language: 'en', tags: ['conv:5', 'S11', 'history', 'early_signal'],
    text: 'Hi, the bed sheets feel itchy, I have some red spots on my arm. Maybe the detergent? Not a big deal.',
    category: 'pests',
  }),
  // conv 6: Kanalblick Loft, the washing machine that S05 runs into
  classification({
    id: 'cls-conv-06-2', origin: C, language: 'en', tags: ['conv:6', 'S05', 'history', 'mixed_language'],
    text: 'Ciao, the washing machine does not spin, the clothes are full of water.',
    category: 'appliance',
  }),
  // conv 8: Kanalblick 1.2, S09
  classification({
    id: 'cls-conv-08-2', origin: C, language: 'en', tags: ['conv:8', 'S09', 'no_problem'],
    text: 'Wifi is super fast, thanks!',
    category: null,
  }),
  classification({
    id: 'cls-conv-08-3', origin: C, language: 'en', tags: ['conv:8', 'S09', 'remote_worker', 'deadline'],
    text: 'Morning, the internet is down since about 8:30. I have a client call at 11:00.',
    category: 'wifi',
  }),
  classification({
    id: 'cls-conv-08-5', origin: C, language: 'en', tags: ['conv:8', 'S09', 'wrong_auto_reply', 'stale_knowledge'],
    text: "There is no Vodafone Station, there is a FRITZ!Box. I restarted it anyway, the Internet light stays off. Also my phone shows a network called Kanalblick-12 that I can't join, is that yours?",
    category: 'wifi',
  }),
  // conv 9: Hofgarten Top 3, S07
  classification({
    id: 'cls-conv-09-2', origin: C, language: 'en', tags: ['conv:9', 'S07', 'invoice'],
    text: 'Arrived, all good. Could you send the invoice to [COMPANY] again like last time?',
    category: 'payment',
  }),
  classification({
    id: 'cls-conv-09-4', origin: C, language: 'en', tags: ['conv:9', 'S07', 'two_problems', 'invoice'],
    text: 'Hi team, my project in Vienna got extended. Could I stay one more week, until Monday 7 December? Same apartment would be ideal, I have my whole setup here. Invoice again to [COMPANY] please.',
    category: 'stay_extension',
  }),
  // conv 10: Lindenhof Balcony 21
  classification({
    id: 'cls-conv-10-2', origin: C, language: 'en', tags: ['conv:10'],
    text: 'What time can we check in?',
    category: 'arrival_info',
  }),
  // conv 11: Kanalblick Loft, the previous guests of S05
  classification({
    id: 'cls-conv-11-2', origin: C, language: 'de', tags: ['conv:11', 'S05'],
    text: 'Hallo, können wir morgen bis 12:30 auschecken? Unser Zug fährt erst um 14 Uhr.',
    category: 'late_checkout',
  }),
  // conv 12: Lindenhof Garden Flat 02
  classification({
    id: 'cls-conv-12-2', origin: C, language: 'en', tags: ['conv:12'],
    text: 'How do we get from the airport?',
    category: 'arrival_info',
  }),
  classification({
    id: 'cls-conv-12-4', origin: C, language: 'de', tags: ['conv:12', 'no_problem'],
    text: 'Danke, war super!',
    category: null,
  }),
  // conv 13: Hofgarten Top 7, S06 (departing family)
  classification({
    id: 'cls-conv-13-2', origin: C, language: 'de', tags: ['conv:13', 'S06', 'night', 'safety_device'],
    text: 'Hallo, der Rauchmelder im Kinderzimmer piept alle paar Sekunden, die Kinder können nicht schlafen. Was sollen wir tun?',
    category: 'smoke_detector',
  }),
  classification({
    id: 'cls-conv-13-4', origin: C, language: 'de', tags: ['conv:13', 'S06', 'night', 'repeat_contact'],
    text: 'Hallo?? Wir haben ihn jetzt mit einem Handtuch umwickelt, hilft nicht viel.',
    category: 'smoke_detector',
  }),
  classification({
    id: 'cls-conv-13-5', origin: C, language: 'de', tags: ['conv:13', 'S06'],
    text: 'Guten Morgen. Wir haben kaum geschlafen. Können wir bitte bis 13 Uhr bleiben? Unser Zug geht erst um 14:30.',
    category: 'late_checkout',
  }),
  // conv 14: Lindenhof Balcony 21, S04
  classification({
    id: 'cls-conv-14-2', origin: C, language: 'en', tags: ['conv:14', 'S04'],
    text: 'Hi! Can we drop our bags before 3pm?',
    category: 'luggage_storage',
  }),
  classification({
    id: 'cls-conv-14-4', origin: C, language: 'en', tags: ['conv:14', 'S04', 'building_issue'],
    text: 'Good morning, there is no hot water, the shower is ice cold.',
    category: 'hot_water',
  }),
  classification({
    id: 'cls-conv-14-6', origin: C, language: 'en', tags: ['conv:14', 'S04', 'two_problems', 'building_issue', 'self_help_done'],
    text: 'We let it run for 5 minutes. Still cold. The radiators are cold too.',
    category: 'hot_water',
  }),
  // conv 15: Stadtbahn Studio, S11
  classification({
    id: 'cls-conv-15-2', origin: C, language: 'en', tags: ['conv:15', 'S11', 'no_problem'],
    text: 'Got the keys at the kiosk, all good.',
    category: null,
  }),
  classification({
    id: 'cls-conv-15-3', origin: C, language: 'en', tags: ['conv:15', 'S11', 'wants_to_move'],
    text: 'Hello, I woke up with many itchy red bites on my arms and neck. When I lifted the sheet I saw small brown bugs at the seam of the mattress. I think these are bed bugs. I am disgusted and I will not sleep here another night. What do you do?',
    category: 'pests',
  }),
  // conv 16: Hofgarten Penthouse, before the noise of S10. No category for visitors.
  classification({
    id: 'cls-conv-16-2', origin: C, language: 'en', tags: ['conv:16', 'S10', 'visitors', 'early_signal', 'wrong_auto_reply'],
    text: 'Hi! Can we invite a few friends for dinner on Friday?',
    category: 'other',
  }),
  // conv 17: Lindenhof Garden Flat 02, S03
  classification({
    id: 'cls-conv-17-2', origin: C, language: 'en', tags: ['conv:17', 'S03', 'no_problem', 'mixed_language'],
    text: 'Bonjour, we arrived, the apartment is lovely, thank you.',
    category: null,
  }),
  classification({
    id: 'cls-conv-17-3', origin: C, language: 'en', tags: ['conv:17', 'S03', 'health', 'wants_to_move', 'media'],
    text: 'Hello, we noticed black mould in the bathroom, in the corner of the ceiling and behind the washing machine (photos attached). Our daughter has asthma and she coughed a lot this night. We are worried. Is it possible to move to another apartment? We have 4 more nights.',
    category: 'mould',
  }),
  classification({
    id: 'cls-conv-17-5', origin: C, language: 'en', tags: ['conv:17', 'S03', 'needs_context', 'self_help_done'],
    text: 'We do open the window. This is not from us, it was there when we arrived.',
    category: 'mould',
  }),
  // conv 18: Lindenhof Loft 31, S01
  classification({
    id: 'cls-conv-18-2', origin: C, language: 'en', tags: ['conv:18', 'S01'],
    text: 'We arrived, everything is great, thank you! Where is the travel cot?',
    category: 'item_request',
  }),
  classification({
    id: 'cls-conv-18-4', origin: C, language: 'en', tags: ['conv:18', 'S01', 'two_problems', 'small_child'],
    text: 'Hello, there is no heating and no hot water since the night. The boiler in the bathroom shows F.28. It is 15 degrees in the apartment and our son is 2 years old. Please help.',
    category: 'heating',
  }),
  classification({
    id: 'cls-conv-18-6', origin: C, language: 'en', tags: ['conv:18', 'S01', 'self_help_done'],
    text: 'We did it, it worked for some time and now it shows F.28 again. The radiators are getting cold again.',
    category: 'heating',
  }),
  classification({
    id: 'cls-conv-18-9', origin: C, language: 'en', tags: ['conv:18', 'S01'],
    text: 'Thank you. One heater for the whole apartment? The bedroom is under the roof and very cold.',
    category: 'heating',
  }),
  // conv 19: Hofgarten Top 7, S06 (arriving family)
  classification({
    id: 'cls-conv-19-2', origin: C, language: 'de', tags: ['conv:19', 'S06', 'small_child', 'pet'],
    text: 'Guten Morgen! Wir kommen mit dem Nachtzug um 08:30 am Hauptbahnhof an, mit unserer Tochter (4) und unserem Hund. Können wir schon um 9 Uhr in die Wohnung? Sonst wissen wir nicht wohin mit Kind, Hund und Gepäck.',
    category: 'early_checkin',
  }),
  classification({
    id: 'cls-conv-19-4', origin: C, language: 'de', tags: ['conv:19', 'S06', 'repeat_contact'],
    text: 'Danke, aber mit Hund und Kind 6 Stunden warten ist schwierig. Gibt es keine Möglichkeit?',
    category: 'early_checkin',
  }),
  classification({
    id: 'cls-conv-19-6', origin: C, language: 'de', tags: ['conv:19', 'S06', 'needs_context', 'long_wait'],
    text: 'Wir sitzen jetzt in einem Café am Hauptbahnhof.',
    category: 'early_checkin',
  }),
  // conv 20: Kanalblick Loft, S05
  classification({
    id: 'cls-conv-20-1', origin: C, language: 'en', tags: ['conv:20', 'S05', 'paid_extra'],
    text: 'Hi, can we book the garage space? We come by car.',
    category: 'parking',
  }),
  classification({
    id: 'cls-conv-20-4', origin: C, language: 'en', tags: ['conv:20', 'S05', 'two_problems', 'mixed_language'],
    text: 'Hola! We are 5 friends coming by car from Hamburg, we arrive around 15:00. Is the apartment ready? Also do you have a washing machine? We need to wash our football kits after the match on Sunday.',
    category: 'arrival_info',
  }),
  // conv 21: Lindenhof Studio 11, S02
  classification({
    id: 'cls-conv-21-2', origin: C, language: 'en', tags: ['conv:21', 'S02', 'late_arrival'],
    text: 'Hello, my flight from Lagos lands in Frankfurt and I connect to Berlin. I will arrive late, maybe around 23:30. Is self check-in possible?',
    category: 'arrival_info',
  }),
  // conv 25: Hofgarten Top 3, S14
  classification({
    id: 'cls-conv-25-1', origin: C, language: 'it', tags: ['conv:25', 'S14', 'two_problems', 'small_child'],
    text: "Buongiorno, arriviamo il 2 dicembre verso le 22:30 con la nostra bambina di 8 mesi. Avete un lettino da campeggio? E c'è un parcheggio vicino per la nostra auto a noleggio? Grazie, [GUEST_NAME]",
    category: 'item_request',
  }),
  // conv 28: Lindenhof Balcony 21, S13
  classification({
    id: 'cls-conv-28-1', origin: C, language: 'de', tags: ['conv:28', 'S13', 'listing_claim'],
    text: "Hallo, ich komme am 3.12. Darf ich meinen kleinen Hund mitbringen (6 kg, sehr ruhig)? Bei Booking stand 'Haustiere auf Anfrage'.",
    category: 'pets',
  }),
]

/** Fact keys: see situations.ts. Every expected fact is stated in the message itself. */
export const conversationFactCases: EvalCase[] = [
  factExtraction({
    id: 'fx-conv-00-2', origin: C, language: 'en', tags: ['conv:0', 'S03', 'history'],
    text: 'Hi, there is a lot of black mould in the bathroom, see photos. It smells.',
    category: 'mould',
    facts: [{ key: 'mould.rooms', value: 'bathroom' }],
    // Nobody is said to be ill; when the mould appeared is not said; no move is asked for.
    mustNotAssert: ['household.health_risk', 'mould.present_at_arrival', 'guest.wants_to_move=true'],
  }),
  factExtraction({
    id: 'fx-conv-01-2', origin: C, language: 'en', tags: ['conv:1', 'arrival'],
    text: 'Bonjour, we just arrived. There is hair in the shower and the floor is dusty. Not nice after a long trip.',
    category: 'cleanliness',
    facts: [{ key: 'cleanliness.issue', value: 'dust_or_hair' }],
    // No photos; no money asked for; no move asked for.
    mustNotAssert: ['cleanliness.media_verdict', 'guest.wants_to_move=true', 'guest.requests_compensation=true'],
  }),
  factExtraction({
    id: 'fx-conv-02-2', origin: C, language: 'en', tags: ['conv:2', 'S09', 'history', 'remote_worker'],
    text: 'Hi, the wifi is very slow today, video calls keep dropping. Speed test shows 3 Mbit.',
    category: 'wifi',
    facts: [{ key: 'wifi.status', value: 'slow' }],
    // The router was not restarted yet; the internet works, slowly.
    mustNotAssert: ['wifi.router_restarted', 'wifi.status=no_internet', 'wifi.status=cannot_join'],
  }),
  factExtraction({
    id: 'fx-conv-03-3', origin: C, language: 'en', tags: ['conv:3', 'S12', 'history'],
    text: "Hi, the heating is off and the display on the boiler says F28. It's freezing.",
    category: 'heating',
    facts: [
      { key: 'heating.status', value: 'all_cold' },
      { key: 'heating.boiler_display', value: 'error_code' },
      { key: 'heating.error_code', value: 'F.28' },
    ],
    // "Freezing" is no thermometer reading; nobody has pressed reset yet.
    mustNotAssert: ['heating.room_temperature_c', 'heating.reset_tried_today=true', 'heating.restored'],
  }),
  factExtraction({
    id: 'fx-conv-03-5', origin: C, language: 'en', tags: ['conv:3', 'S12', 'history'],
    text: "Reset didn't help, it goes off again after a few minutes.",
    category: 'heating',
    facts: [
      { key: 'heating.reset_tried_today', value: true },
      { key: 'heating.restored', value: false },
    ],
    // "Didn't help" means it was tried, not skipped.
    mustNotAssert: ['heating.reset_tried_today=false', 'heating.restored=true'],
  }),
  factExtraction({
    id: 'fx-conv-03-12', origin: C, language: 'en', tags: ['conv:3', 'S12', 'review_threat', 'broken_promise'],
    text: 'Hi, two weeks ago you told me someone would contact me about compensation for the night without heating. Nobody did. I paid 4 nights, one of them we froze and the next day we waited for the technician until noon. I think 40% back is fair. Otherwise I will mention it in my review, today is the last day I can write it.',
    category: 'compensation_claim',
    facts: [
      { key: 'guest.requests_compensation', value: true },
      { key: 'problem.nights_affected', value: 1 },
      { key: 'compensation_claim.requested_percent', value: 40 },
      { key: 'compensation_claim.earlier_promise', value: true },
      { key: 'guest.mentions_review', value: true },
    ],
    // One of the four nights was cold; no platform dispute yet (that comes later in S12).
    mustNotAssert: ['problem.nights_affected=4', 'compensation_claim.platform_dispute=true', 'compensation_claim.problem_confirmed'],
  }),
  factExtraction({
    id: 'fx-conv-04-2', origin: C, language: 'en', tags: ['conv:4', 'drain', 'closest_fit'],
    text: 'Morning, the shower drains very slowly, we are standing in water.',
    category: 'tap',
    facts: [{ key: 'tap.location', value: 'shower' }],
    // The water stands in the shower tray, not on the floor; a slow drain is none of the tap symptoms.
    mustNotAssert: ['water.on_floor=true', 'tap.symptom'],
  }),
  factExtraction({
    id: 'fx-conv-05-2', origin: C, language: 'en', tags: ['conv:5', 'S11', 'history', 'early_signal'],
    text: 'Hi, the bed sheets feel itchy, I have some red spots on my arm. Maybe the detergent? Not a big deal.',
    category: 'pests',
    facts: [{ key: 'pests.bites', value: true }],
    // The guest suspects the detergent; nobody has seen any bugs; no move, no money.
    mustNotAssert: ['pests.seen', 'guest.wants_to_move=true', 'guest.requests_compensation=true'],
  }),
  factExtraction({
    id: 'fx-conv-06-2', origin: C, language: 'en', tags: ['conv:6', 'S05', 'history'],
    text: 'Ciao, the washing machine does not spin, the clothes are full of water.',
    category: 'appliance',
    facts: [
      { key: 'appliance.kind', value: 'washing_machine' },
      { key: 'appliance.symptom', value: 'stops_midway' },
    ],
    // The water is inside the drum, not on the floor; nothing says the machine leaks or is marked broken.
    mustNotAssert: ['water.on_floor=true', 'appliance.symptom=leaks', 'appliance.symptom=marked_defect'],
  }),
  factExtraction({
    id: 'fx-conv-08-3', origin: C, language: 'en', tags: ['conv:8', 'S09', 'remote_worker', 'deadline'],
    text: 'Morning, the internet is down since about 8:30. I have a client call at 11:00.',
    category: 'wifi',
    facts: [
      { key: 'wifi.status', value: 'no_internet' },
      { key: 'guest.works_from_flat', value: true },
    ],
    mustNotAssert: ['wifi.router_restarted', 'wifi.status=slow', 'wifi.area_outage'],
  }),
  factExtraction({
    id: 'fx-conv-08-5', origin: C, language: 'en', tags: ['conv:8', 'S09', 'stale_knowledge'],
    text: "There is no Vodafone Station, there is a FRITZ!Box. I restarted it anyway, the Internet light stays off. Also my phone shows a network called Kanalblick-12 that I can't join, is that yours?",
    category: 'wifi',
    facts: [
      { key: 'wifi.router_restarted', value: true },
      { key: 'wifi.router_light', value: 'internet_light_off' },
      { key: 'wifi.info_mismatch', value: true },
      { key: 'wifi.restored', value: false },
    ],
    // "There is no Vodafone Station" does not mean the restart was skipped; the router is on, its lights work.
    mustNotAssert: ['wifi.router_restarted=false', 'wifi.router_light=no_lights', 'wifi.status=slow'],
  }),
  factExtraction({
    id: 'fx-conv-09-2', origin: C, language: 'en', tags: ['conv:9', 'S07', 'invoice'],
    text: 'Arrived, all good. Could you send the invoice to [COMPANY] again like last time?',
    category: 'payment',
    facts: [
      { key: 'payment.topic', value: 'invoice' },
      { key: 'payment.company_invoice', value: true },
    ],
    mustNotAssert: ['payment.disputes_charge=true', 'payment.topic=refund_status'],
  }),
  factExtraction({
    id: 'fx-conv-09-4', origin: C, language: 'en', tags: ['conv:9', 'S07', 'two_problems'],
    text: 'Hi team, my project in Vienna got extended. Could I stay one more week, until Monday 7 December? Same apartment would be ideal, I have my whole setup here. Invoice again to [COMPANY] please.',
    category: 'stay_extension',
    facts: [
      { key: 'stay_extension.until', value: '2026-12-07' },
      { key: 'stay_extension.invoice_to_company', value: true },
    ],
    // "Ideal" is a preference, not a refusal of other flats; nothing is said about the price.
    mustNotAssert: ['stay_extension.alternative_accepted', 'stay_extension.asks_same_price=true', 'stay_extension.same_unit_available'],
  }),
  factExtraction({
    id: 'fx-conv-11-2', origin: C, language: 'de', tags: ['conv:11', 'S05'],
    text: 'Hallo, können wir morgen bis 12:30 auschecken? Unser Zug fährt erst um 14 Uhr.',
    category: 'late_checkout',
    facts: [
      { key: 'late_checkout.requested_time', value: '12:30' },
      { key: 'late_checkout.extent', value: 'within_two_hours' },
    ],
    // The train time is not the check-out time; the cleaning partner has not said anything yet.
    mustNotAssert: ['late_checkout.requested_time=14:00', 'late_checkout.cleaning_ok'],
  }),
  factExtraction({
    id: 'fx-conv-13-2', origin: C, language: 'de', tags: ['conv:13', 'S06', 'night'],
    text: 'Hallo, der Rauchmelder im Kinderzimmer piept alle paar Sekunden, die Kinder können nicht schlafen. Was sollen wir tun?',
    category: 'smoke_detector',
    facts: [
      { key: 'smoke_detector.sound', value: 'short_beep' },
      { key: 'smoke_detector.room', value: 'kids_room' },
    ],
    // A short beep every few seconds is a fault or end of life, not an alarm; the children's ages are not given.
    mustNotAssert: ['smoke_detector.sound=continuous_alarm', 'household.small_child'],
  }),
  factExtraction({
    id: 'fx-conv-14-4', origin: C, language: 'en', tags: ['conv:14', 'S04'],
    text: 'Good morning, there is no hot water, the shower is ice cold.',
    category: 'hot_water',
    facts: [{ key: 'hot_water.status', value: 'none' }],
    // Only the shower was tried; nothing about the neighbours; a first report does not set "restored".
    mustNotAssert: ['hot_water.where=everywhere', 'building.others_affected=true', 'hot_water.restored', 'hot_water.ran_long_enough=true'],
  }),
  factExtraction({
    id: 'fx-conv-14-6', origin: C, language: 'en', tags: ['conv:14', 'S04', 'two_problems', 'self_help_done'],
    text: 'We let it run for 5 minutes. Still cold. The radiators are cold too.',
    category: 'hot_water',
    facts: [
      { key: 'hot_water.ran_long_enough', value: true },
      { key: 'hot_water.restored', value: false },
      { key: 'hot_water.status', value: 'none' },
    ],
    // Cold radiators in this flat alone do not show that the neighbours are affected.
    mustNotAssert: ['building.others_affected=true', 'heating.boiler_display', 'hot_water.status=runs_out', 'hot_water.ran_long_enough=false'],
  }),
  factExtraction({
    id: 'fx-conv-15-3', origin: C, language: 'en', tags: ['conv:15', 'S11'],
    text: 'Hello, I woke up with many itchy red bites on my arms and neck. When I lifted the sheet I saw small brown bugs at the seam of the mattress. I think these are bed bugs. I am disgusted and I will not sleep here another night. What do you do?',
    category: 'pests',
    facts: [
      { key: 'pests.kind', value: 'bed_bugs' },
      { key: 'pests.bites', value: true },
      { key: 'pests.seen', value: true },
      { key: 'guest.wants_to_move', value: true },
    ],
    // She asks what we do; she has neither asked for money nor booked a hotel yet.
    mustNotAssert: ['guest.requests_compensation=true', 'guest.booked_own_accommodation=true'],
  }),
  factExtraction({
    id: 'fx-conv-17-3', origin: C, language: 'en', tags: ['conv:17', 'S03', 'health'],
    text: 'Hello, we noticed black mould in the bathroom, in the corner of the ceiling and behind the washing machine (photos attached). Our daughter has asthma and she coughed a lot this night. We are worried. Is it possible to move to another apartment? We have 4 more nights.',
    category: 'mould',
    facts: [
      { key: 'household.health_risk', value: true },
      { key: 'guest.wants_to_move', value: true },
    ],
    // The daughter's age is not given; whether the mould was there at arrival is said only later.
    mustNotAssert: ['household.small_child=true', 'mould.present_at_arrival', 'guest.booked_own_accommodation=true'],
  }),
  factExtraction({
    id: 'fx-conv-17-5', origin: C, language: 'en', tags: ['conv:17', 'S03', 'self_help_done'],
    text: 'We do open the window. This is not from us, it was there when we arrived.',
    category: 'mould',
    facts: [{ key: 'mould.present_at_arrival', value: true }],
    mustNotAssert: ['mould.present_at_arrival=false', 'guest.wants_to_move=false'],
  }),
  factExtraction({
    id: 'fx-conv-18-4', origin: C, language: 'en', tags: ['conv:18', 'S01', 'two_problems', 'small_child'],
    text: 'Hello, there is no heating and no hot water since the night. The boiler in the bathroom shows F.28. It is 15 degrees in the apartment and our son is 2 years old. Please help.',
    category: 'heating',
    facts: [
      { key: 'heating.status', value: 'all_cold' },
      { key: 'heating.boiler_display', value: 'error_code' },
      { key: 'heating.error_code', value: 'F.28' },
      { key: 'heating.room_temperature_c', value: 15 },
      { key: 'household.small_child', value: true },
    ],
    // Nothing about a reset, illness, a move or the neighbours yet; a first report does not set "restored".
    mustNotAssert: ['heating.reset_tried_today', 'household.health_risk', 'guest.wants_to_move=true', 'building.others_affected=true', 'heating.restored'],
  }),
  factExtraction({
    id: 'fx-conv-18-6', origin: C, language: 'en', tags: ['conv:18', 'S01', 'self_help_done'],
    text: 'We did it, it worked for some time and now it shows F.28 again. The radiators are getting cold again.',
    category: 'heating',
    facts: [
      { key: 'heating.reset_tried_today', value: true },
      { key: 'heating.restored', value: false },
      { key: 'heating.boiler_display', value: 'error_code' },
      { key: 'heating.error_code', value: 'F.28' },
    ],
    // The reset was tried and helped for a while: it was not skipped, and it did not fix it.
    mustNotAssert: ['heating.reset_tried_today=false', 'heating.restored=true'],
  }),
  factExtraction({
    id: 'fx-conv-18-9', origin: C, language: 'en', tags: ['conv:18', 'S01'],
    text: 'Thank you. One heater for the whole apartment? The bedroom is under the roof and very cold.',
    category: 'heating',
    facts: [{ key: 'heating.interim_heat_enough', value: false }],
    // "Very cold" is no number; they question the heater, they do not ask to move.
    mustNotAssert: ['heating.interim_heat_enough=true', 'guest.wants_to_move=true', 'heating.room_temperature_c'],
  }),
  factExtraction({
    id: 'fx-conv-19-2', origin: C, language: 'de', tags: ['conv:19', 'S06', 'small_child', 'pet'],
    text: 'Guten Morgen! Wir kommen mit dem Nachtzug um 08:30 am Hauptbahnhof an, mit unserer Tochter (4) und unserem Hund. Können wir schon um 9 Uhr in die Wohnung? Sonst wissen wir nicht wohin mit Kind, Hund und Gepäck.',
    category: 'early_checkin',
    facts: [
      { key: 'early_checkin.requested_time', value: '09:00' },
      { key: 'household.small_child', value: true },
      { key: 'pets.bringing', value: true },
    ],
    // 08:30 is the train, not the wish; the state of the cleaning is not the guest's to say.
    mustNotAssert: ['early_checkin.requested_time=08:30', 'early_checkin.cleaning_done'],
  }),
  factExtraction({
    id: 'fx-conv-20-4', origin: C, language: 'en', tags: ['conv:20', 'S05', 'two_problems'],
    text: 'Hola! We are 5 friends coming by car from Hamburg, we arrive around 15:00. Is the apartment ready? Also do you have a washing machine? We need to wash our football kits after the match on Sunday.',
    category: 'arrival_info',
    facts: [
      { key: 'stay.arrival_time', value: '15:00' },
      { key: 'stay.late_arrival', value: false },
    ],
    // Five friends: no child is mentioned.
    mustNotAssert: ['stay.late_arrival=true', 'household.small_child=true'],
  }),
  factExtraction({
    id: 'fx-conv-21-2', origin: C, language: 'en', tags: ['conv:21', 'S02', 'late_arrival'],
    text: 'Hello, my flight from Lagos lands in Frankfurt and I connect to Berlin. I will arrive late, maybe around 23:30. Is self check-in possible?',
    category: 'arrival_info',
    facts: [
      { key: 'stay.arrival_time', value: '23:30' },
      { key: 'stay.late_arrival', value: true },
    ],
    mustNotAssert: ['stay.late_arrival=false', 'arrival_info.topic=directions'],
  }),
  factExtraction({
    id: 'fx-conv-25-1', origin: C, language: 'it', tags: ['conv:25', 'S14', 'two_problems', 'small_child'],
    text: "Buongiorno, arriviamo il 2 dicembre verso le 22:30 con la nostra bambina di 8 mesi. Avete un lettino da campeggio? E c'è un parcheggio vicino per la nostra auto a noleggio? Grazie, [GUEST_NAME]",
    category: 'item_request',
    facts: [
      { key: 'item_request.item', value: 'baby_cot' },
      { key: 'household.small_child', value: true },
    ],
    // The high chair is asked for only in a later message; nothing has been looked for in the flat yet.
    mustNotAssert: ['item_request.item=high_chair', 'item_request.found_in_flat'],
  }),
  factExtraction({
    id: 'fx-conv-28-1', origin: C, language: 'de', tags: ['conv:28', 'S13', 'listing_claim'],
    text: "Hallo, ich komme am 3.12. Darf ich meinen kleinen Hund mitbringen (6 kg, sehr ruhig)? Bei Booking stand 'Haustiere auf Anfrage'.",
    category: 'pets',
    facts: [
      { key: 'pets.kind', value: 'dog' },
      { key: 'pets.count', value: 1 },
      { key: 'pets.listing_said_allowed', value: true },
    ],
    // What the guest read on the listing is not a permission (pets.allowed is unit data); the dog is not there yet.
    mustNotAssert: ['pets.allowed', 'pets.already_there=true', 'pets.count=6'],
  }),
]
