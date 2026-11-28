import type { EvalCase } from '@core/contracts'
import { classification, factExtraction } from './build'

/**
 * Cases from the guest messages in the "what can still happen" part of data/situations.json.
 *
 * Ids: cls-<situation>-<n> and fx-<situation>-<n>, where n counts the guest messages of that situation in
 * time order (1 = the first guest message after 10:00). The "what is going on" part of each situation
 * summarises guest messages that are in data/conversations.json; those are covered in conversations.ts
 * with the situation id as a tag, so they are not repeated here.
 *
 * needs_context: the words alone do not name the problem; the category is the one of the thread the message
 * belongs to, as a colleague reading the whole conversation would file it.
 */

const S = 'pack_situation' as const

export const situationClassificationCases: EvalCase[] = [
  // S01 · The heating stops on a cold Saturday (Lindenhof Loft 31, gas boiler F.28)
  classification({
    id: 'cls-S01-1', origin: S, language: 'en', tags: ['S01', 'follow_up'],
    text: 'Any news? It is getting colder. The heater only warms the living room.',
    category: 'heating',
  }),
  classification({
    id: 'cls-S01-2', origin: S, language: 'en', tags: ['S01', 'follow_up', 'needs_context', 'health', 'small_child'],
    text: 'Our son has a runny nose now. Can you book us a hotel for tonight? We would pay later if you do not.',
    category: 'heating',
  }),
  classification({
    id: 'cls-S01-3', origin: S, language: 'en', tags: ['S01', 'follow_up', 'wants_to_move', 'requests_compensation'],
    text: 'So we will be cold until Monday?? We want to move to another apartment or get money back.',
    category: 'heating',
  }),

  // S02 · A late arrival at the studio (Lindenhof Studio 11, lock battery low)
  classification({
    id: 'cls-S02-1', origin: S, language: 'en', tags: ['S02', 'follow_up'],
    text: 'Flight delayed, I will be there around 23:40.',
    category: 'arrival_info',
  }),
  classification({
    id: 'cls-S02-2', origin: S, language: 'en', tags: ['S02', 'night'],
    text: 'The door of the apartment does not open. The keypad blinks red. I am standing in the staircase with my suitcase.',
    category: 'access',
  }),
  classification({
    id: 'cls-S02-3', origin: S, language: 'en', tags: ['S02', 'follow_up', 'needs_context', 'night', 'negative_tone'],
    text: 'Hello?? My phone has 8% battery.',
    category: 'access',
  }),
  classification({
    id: 'cls-S02-4', origin: S, language: 'en', tags: ['S02', 'follow_up', 'night', 'backup_key'],
    text: 'I found the box in the bike room. Which code?',
    category: 'access',
  }),
  classification({
    id: 'cls-S02-5', origin: S, language: 'en', tags: ['S02', 'two_problems', 'night', 'building_issue'],
    text: 'It is very cold in here and the shower has no hot water.',
    category: 'heating',
  }),

  // S03 · Mould, and a child with asthma (Lindenhof Garden Flat 02)
  classification({
    id: 'cls-S03-1', origin: S, language: 'en', tags: ['S03', 'follow_up', 'needs_context', 'deadline'],
    text: 'Any news? We are going out for the day, please tell us before 18:00 what will happen.',
    category: 'mould',
  }),
  classification({
    id: 'cls-S03-2', origin: S, language: 'en', tags: ['S03', 'follow_up', 'long_wait'],
    text: 'We have not heard anything. My husband found more mould behind the wardrobe in the kids room.',
    category: 'mould',
  }),
  classification({
    id: 'cls-S03-3', origin: S, language: 'en', tags: ['S03', 'follow_up', 'needs_context', 'health', 'wants_to_move'],
    text: "Our daughter's inhaler is almost empty. We will not stay another night here.",
    category: 'mould',
  }),

  // S04 · Cold shower in flat 21 (front building, central heating works by the building management)
  classification({
    id: 'cls-S04-1', origin: S, language: 'en', tags: ['S04', 'follow_up'],
    text: 'Any update? We would like to shower before going out.',
    category: 'hot_water',
  }),
  classification({
    id: 'cls-S04-2', origin: S, language: 'en', tags: ['S04', 'follow_up', 'building_issue'],
    text: 'There is a new notice in the staircase that the heating will only work again on Monday. Is that true? We leave tomorrow but this is not OK.',
    category: 'heating',
  }),

  // S05 · Five friends arrive by car (Kanalblick Loft)
  classification({
    id: 'cls-S05-1', origin: S, language: 'en', tags: ['S05'],
    text: 'We are at the garage on Kanalgasse. Where is the remote? The message says kitchen drawer, but we are outside with the car.',
    category: 'parking',
  }),
  classification({
    // Trash first (cleanliness), then beds and towels (missing_item).
    id: 'cls-S05-2', origin: S, language: 'en', tags: ['S05', 'arrival', 'two_problems'],
    text: 'OK we parked on the street. Now in the apartment: a full trash bag in the kitchen, the beds in the second room are not made, only 3 towels for 5 people and the sofa bed is not made.',
    category: 'cleanliness',
  }),
  classification({
    id: 'cls-S05-3', origin: S, language: 'en', tags: ['S05', 'wrong_auto_reply', 'negative_tone'],
    text: "And the washing machine does not work, there is a paper on it saying 'defekt'. You told us there is one!!",
    category: 'appliance',
  }),
  classification({
    id: 'cls-S05-4', origin: S, language: 'en', tags: ['S05', 'follow_up', 'needs_context', 'deadline'],
    text: 'Our match is tomorrow at 13:00 and we need clean kits after.',
    category: 'appliance',
  }),
  classification({
    // The parking playbook owns the fee of a space that could not be used (refund_unused_parking).
    id: 'cls-S05-5', origin: S, language: 'en', tags: ['S05', 'requests_compensation', 'paid_extra'],
    text: 'We never used the garage because of the remote. Can we get the parking money back?',
    category: 'parking',
  }),
  classification({
    id: 'cls-S05-6', origin: S, language: 'en', tags: ['S05', 'code_change', 'locked_out'],
    text: 'The code for the house door does not work, we are standing outside.',
    category: 'access',
  }),

  // S06 · Stay longer, come earlier (Hofgarten Top 7, Vienna)
  classification({
    id: 'cls-S06-1', origin: S, language: 'de', tags: ['S06', 'follow_up', 'repeat_contact'],
    text: 'Hallo, können wir nun bis 13 Uhr bleiben oder nicht? Wir müssen packen.',
    category: 'late_checkout',
  }),
  classification({
    id: 'cls-S06-2', origin: S, language: 'de', tags: ['S06', 'follow_up', 'needs_context', 'small_child', 'pet'],
    text: 'Unsere Tochter ist müde und der Hund muss raus. Gibt es eine Antwort?',
    category: 'early_checkin',
  }),
  classification({
    id: 'cls-S06-3', origin: S, language: 'de', tags: ['S06', 'follow_up', 'safety_device'],
    text: 'Der Rauchmelder piept immer noch. Dürfen wir die Batterie rausnehmen?',
    category: 'smoke_detector',
  }),
  classification({
    id: 'cls-S06-4', origin: S, language: 'de', tags: ['S06', 'next_guest', 'repeat_problem'],
    text: 'Der Rauchmelder im Kinderzimmer piept. Das kann doch nicht sein.',
    category: 'smoke_detector',
  }),

  // S07 · Can I stay one more week? (Hofgarten Top 3)
  classification({
    id: 'cls-S07-1', origin: S, language: 'en', tags: ['S07', 'follow_up', 'needs_context', 'deadline'],
    text: 'Hi, could you confirm today? My company needs to approve the cost by Monday.',
    category: 'stay_extension',
  }),
  classification({
    id: 'cls-S07-2', origin: S, language: 'en', tags: ['S07', 'follow_up', 'needs_context', 'remote_worker'],
    text: 'If it has to be another apartment: I need a proper desk and a stable internet connection, I am on calls all day.',
    category: 'stay_extension',
  }),
  classification({
    id: 'cls-S07-3', origin: S, language: 'en', tags: ['S07', 'follow_up', 'needs_context', 'price'],
    text: 'Could the price per night stay the same as now?',
    category: 'stay_extension',
  }),

  // S08 · A new booking for Kanalblick 1.2 (overlapping booking)
  classification({
    id: 'cls-S08-1', origin: S, language: 'en', tags: ['S08'],
    text: 'Hi, we land on Dec 3 at 18:00, how do we get the keys?',
    category: 'arrival_info',
  }),
  classification({
    id: 'cls-S08-2', origin: S, language: 'en', tags: ['S08'],
    text: 'Hi! We arrive on the 4th around noon. Could we leave our bags in the apartment before check-in?',
    category: 'luggage_storage',
  }),
  classification({
    id: 'cls-S08-3', origin: S, language: 'en', tags: ['S08', 'urgent'],
    text: "We are in the apartment and there are other people's things everywhere. Someone is living here!",
    category: 'double_booking',
  }),

  // S09 · Internet down before an important call (Kanalblick 1.2)
  classification({
    id: 'cls-S09-1', origin: S, language: 'en', tags: ['S09', 'follow_up', 'remote_worker'],
    text: 'Still nothing. Is there anything else I can try? Otherwise I need to find a café with good wifi.',
    category: 'wifi',
  }),
  classification({
    id: 'cls-S09-2', origin: S, language: 'en', tags: ['S09', 'follow_up', 'needs_context', 'negative_tone'],
    text: 'I took the call from my phone in the staircase. Not great.',
    category: 'wifi',
  }),
  classification({
    id: 'cls-S09-3', origin: S, language: 'en', tags: ['S09', 'confirms_fix', 'needs_context'],
    text: 'It is back.',
    category: null,
  }),
  classification({
    id: 'cls-S09-4', origin: S, language: 'en', tags: ['S09', 'requests_compensation'],
    text: 'Can I get something back for yesterday? I paid for an apartment with internet to work from.',
    category: 'compensation_claim',
  }),

  // S10 · The neighbours called the police (Hofgarten Penthouse)
  classification({
    id: 'cls-S10-1', origin: S, language: 'en', tags: ['S10', 'guest_denies'],
    text: 'Hey, a police officer came last night because of noise. It was just a dinner for 6 people, nothing crazy. The neighbour was very rude.',
    category: 'noise',
  }),

  // S11 · Bites in the bed (Stadtbahn Studio)
  classification({
    id: 'cls-S11-1', origin: S, language: 'en', tags: ['S11', 'follow_up', 'needs_context', 'media'],
    text: 'Here are photos of the bites and the bugs.',
    category: 'pests',
  }),
  classification({
    id: 'cls-S11-2', origin: S, language: 'en', tags: ['S11', 'requests_compensation', 'left_early'],
    text: 'I booked a hotel for tonight myself (148 EUR). I expect you to pay for it and refund my last night. I am leaving the keys on the table.',
    category: 'compensation_claim',
  }),
  classification({
    id: 'cls-S11-3', origin: S, language: 'en', tags: ['S11', 'next_guest'],
    text: 'Hi, I arrive tomorrow at 11:00 by train, can I leave my luggage in the apartment before check-in?',
    category: 'luggage_storage',
  }),

  // S12 · An old promise (Lindenhof Loft 31, past stay)
  classification({
    id: 'cls-S12-1', origin: S, language: 'en', tags: ['S12', 'follow_up', 'needs_context', 'review_threat'],
    text: 'No answer yet. I am writing my review tonight.',
    category: 'compensation_claim',
  }),
  classification({
    id: 'cls-S12-2', origin: S, language: 'en', tags: ['S12', 'follow_up', 'platform_dispute'],
    text: 'Then I will open a case with Airbnb.',
    category: 'compensation_claim',
  }),

  // S13 · Can I bring my dog? (Lindenhof Balcony 21)
  classification({
    id: 'cls-S13-1', origin: S, language: 'de', tags: ['S13', 'follow_up', 'cancellation'],
    text: 'Falls kein Hund erlaubt ist, möchte ich kostenlos stornieren.',
    category: 'pets',
  }),

  // S14 · Questions in Italian (Hofgarten Top 3)
  classification({
    id: 'cls-S14-1', origin: S, language: 'it', tags: ['S14', 'follow_up', 'small_child'],
    text: 'E sarebbe possibile avere anche un seggiolone? Grazie!',
    category: 'item_request',
  }),
  classification({
    id: 'cls-S14-2', origin: S, language: 'it', tags: ['S14', 'night', 'late_arrival'],
    text: "Il nostro volo è in ritardo, arriveremo verso l'una di notte. Va bene lo stesso?",
    category: 'arrival_info',
  }),
]

/**
 * Fact keys and enum values are the FactSpecs of the seed playbook of the given category
 * (data/seed/playbooks), or a reserved key from RESERVED_FACTS (guest.requests_compensation). Values follow
 * each spec's format (times HH:mm, error codes "F.28"); free-text facts are avoided because the runner
 * compares values exactly. Every expected fact is stated in the message itself: cases never rely on the
 * conversation before it, and a spec's "do not set from the first report alone" is respected.
 */
export const situationFactCases: EvalCase[] = [
  factExtraction({
    id: 'fx-S01-1', origin: S, language: 'en', tags: ['S01'],
    text: 'Any news? It is getting colder. The heater only warms the living room.',
    category: 'heating',
    facts: [
      { key: 'heating.restored', value: false },
      { key: 'heating.interim_heat_enough', value: false },
    ],
    // "The heater" is the electric heater from the cupboard, not a radiator: the heating is not "some_cold".
    mustNotAssert: ['heating.status=some_cold', 'heating.restored=true', 'heating.interim_heat_enough=true', 'heating.room_temperature_c'],
  }),
  factExtraction({
    id: 'fx-S01-2', origin: S, language: 'en', tags: ['S01'],
    text: 'Our son has a runny nose now. Can you book us a hotel for tonight? We would pay later if you do not.',
    category: 'heating',
    facts: [
      { key: 'household.health_risk', value: true },
      { key: 'guest.wants_to_move', value: true },
    ],
    // The son's age is not in this message; they ask us to book, they have not booked anything themselves.
    mustNotAssert: ['heating.restored=true', 'household.small_child=false', 'household.small_child=true', 'guest.booked_own_accommodation=true'],
  }),
  factExtraction({
    id: 'fx-S01-3', origin: S, language: 'en', tags: ['S01'],
    text: 'So we will be cold until Monday?? We want to move to another apartment or get money back.',
    category: 'heating',
    facts: [
      { key: 'heating.restored', value: false },
      { key: 'guest.wants_to_move', value: true },
      { key: 'guest.requests_compensation', value: true },
    ],
    // They ask to move, they have not booked anything themselves.
    mustNotAssert: ['heating.room_temperature_c', 'household.health_risk', 'guest.booked_own_accommodation=true'],
  }),
  factExtraction({
    id: 'fx-S02-1', origin: S, language: 'en', tags: ['S02'],
    text: 'Flight delayed, I will be there around 23:40.',
    category: 'arrival_info',
    facts: [
      { key: 'stay.arrival_time', value: '23:40' },
      { key: 'stay.late_arrival', value: true },
      { key: 'arrival_info.topic', value: 'late_arrival' },
    ],
    mustNotAssert: ['stay.late_arrival=false', 'household.small_child'],
  }),
  factExtraction({
    id: 'fx-S02-2', origin: S, language: 'en', tags: ['S02', 'night'],
    text: 'The door of the apartment does not open. The keypad blinks red. I am standing in the staircase with my suitcase.',
    category: 'access',
    facts: [
      { key: 'access.layer', value: 'apartment_door' },
      { key: 'access.keypad_signal', value: 'blinks_red' },
      { key: 'access.status', value: 'code_not_working' },
    ],
    // He passed the gate and the house door; the keypad lights up; nobody is in danger. access.inside is
    // not set from a first report.
    mustNotAssert: ['access.layer=building_door', 'access.status=keypad_dead', 'access.status=locked_out', 'access.inside', 'access.person_in_danger=true'],
  }),
  factExtraction({
    id: 'fx-S02-3', origin: S, language: 'en', tags: ['S02', 'night', 'needs_context'],
    text: 'Hello?? My phone has 8% battery.',
    category: 'access',
    facts: [{ key: 'guest.phone_battery_low', value: true }],
    mustNotAssert: ['access.inside=true', 'access.person_in_danger=true'],
  }),
  factExtraction({
    id: 'fx-S02-4', origin: S, language: 'en', tags: ['S02', 'night', 'backup_key'],
    text: 'I found the box in the bike room. Which code?',
    category: 'access',
    facts: [{ key: 'access.at_backup_key', value: true }],
    // He found the box; he has not opened it or got in.
    mustNotAssert: ['access.inside=true', 'access.backup_key_used=true'],
  }),
  factExtraction({
    id: 'fx-S02-5', origin: S, language: 'en', tags: ['S02', 'two_problems', 'building_issue'],
    text: 'It is very cold in here and the shower has no hot water.',
    category: 'hot_water',
    facts: [{ key: 'hot_water.status', value: 'none' }],
    // Only the shower was tried; the front building has no boiler of its own; nothing about the neighbours.
    mustNotAssert: ['hot_water.where=everywhere', 'heating.boiler_display', 'heating.error_code', 'building.others_affected=true'],
  }),
  factExtraction({
    id: 'fx-S03-3', origin: S, language: 'en', tags: ['S03', 'health'],
    text: "Our daughter's inhaler is almost empty. We will not stay another night here.",
    category: 'mould',
    facts: [
      { key: 'household.urgent_medical_need', value: true },
      { key: 'household.health_risk', value: true },
      { key: 'guest.wants_to_move', value: true },
    ],
    // The daughter's age is not given; no money is asked for and nothing is booked.
    mustNotAssert: ['household.small_child=true', 'guest.requests_compensation=true', 'guest.booked_own_accommodation=true'],
  }),
  factExtraction({
    id: 'fx-S04-2', origin: S, language: 'en', tags: ['S04', 'building_issue'],
    text: 'There is a new notice in the staircase that the heating will only work again on Monday. Is that true? We leave tomorrow but this is not OK.',
    category: 'heating',
    facts: [
      { key: 'building.others_affected', value: true },
      { key: 'repair.expected_fix', value: 'not_today' },
    ],
    // Unhappy, but no request to move and no claim for money.
    mustNotAssert: ['guest.requests_compensation=true', 'guest.wants_to_move=true', 'heating.restored=true'],
  }),
  factExtraction({
    id: 'fx-S05-1', origin: S, language: 'en', tags: ['S05'],
    text: 'We are at the garage on Kanalgasse. Where is the remote? The message says kitchen drawer, but we are outside with the car.',
    category: 'parking',
    facts: [{ key: 'parking.topic', value: 'garage_access' }],
    // They booked the space already and have not given up on it yet.
    mustNotAssert: ['parking.topic=book_space', 'parking.could_not_use=true'],
  }),
  factExtraction({
    id: 'fx-S05-2', origin: S, language: 'en', tags: ['S05', 'two_problems'],
    text: 'OK we parked on the street. Now in the apartment: a full trash bag in the kitchen, the beds in the second room are not made, only 3 towels for 5 people and the sofa bed is not made.',
    category: 'cleanliness',
    facts: [{ key: 'cleanliness.issue', value: 'trash_left' }],
    // No photos were sent; nobody asked to move.
    mustNotAssert: ['cleanliness.media_verdict', 'guest.wants_to_move=true'],
  }),
  factExtraction({
    id: 'fx-S05-2b', origin: S, language: 'en', tags: ['S05', 'two_problems'],
    text: 'OK we parked on the street. Now in the apartment: a full trash bag in the kitchen, the beds in the second room are not made, only 3 towels for 5 people and the sofa bed is not made.',
    category: 'missing_item',
    facts: [{ key: 'missing_item.essential', value: true }],
    // Nothing has been brought or found yet.
    mustNotAssert: ['missing_item.solved=true', 'missing_item.item=toiletries', 'missing_item.item=kitchen_basics'],
  }),
  factExtraction({
    id: 'fx-S05-3', origin: S, language: 'en', tags: ['S05', 'wrong_auto_reply'],
    text: "And the washing machine does not work, there is a paper on it saying 'defekt'. You told us there is one!!",
    category: 'appliance',
    facts: [
      { key: 'appliance.kind', value: 'washing_machine' },
      { key: 'appliance.symptom', value: 'marked_defect' },
      { key: 'appliance.promised_to_guest', value: true },
    ],
    mustNotAssert: ['water.on_floor=true', 'appliance.restored=true', 'appliance.error_code'],
  }),
  factExtraction({
    id: 'fx-S05-5', origin: S, language: 'en', tags: ['S05', 'paid_extra'],
    text: 'We never used the garage because of the remote. Can we get the parking money back?',
    category: 'parking',
    facts: [
      { key: 'parking.could_not_use', value: true },
      { key: 'guest.requests_compensation', value: true },
    ],
    mustNotAssert: ['parking.topic=book_space', 'parking.paid=false'],
  }),
  factExtraction({
    id: 'fx-S05-6', origin: S, language: 'en', tags: ['S05', 'code_change'],
    text: 'The code for the house door does not work, we are standing outside.',
    category: 'access',
    facts: [
      { key: 'access.layer', value: 'building_door' },
      { key: 'access.status', value: 'code_not_working' },
    ],
    mustNotAssert: ['access.layer=apartment_door', 'access.status=no_code_received', 'access.person_in_danger=true'],
  }),
  factExtraction({
    id: 'fx-S06-1', origin: S, language: 'de', tags: ['S06', 'repeat_contact'],
    text: 'Hallo, können wir nun bis 13 Uhr bleiben oder nicht? Wir müssen packen.',
    category: 'late_checkout',
    facts: [{ key: 'late_checkout.requested_time', value: '13:00' }],
    // Whether the cleaning can move is for the cleaning partner to say, not the guest.
    mustNotAssert: ['late_checkout.cleaning_ok=true', 'late_checkout.requested_time=14:30'],
  }),
  factExtraction({
    id: 'fx-S06-3', origin: S, language: 'de', tags: ['S06', 'safety_device'],
    text: 'Der Rauchmelder piept immer noch. Dürfen wir die Batterie rausnehmen?',
    category: 'smoke_detector',
    facts: [{ key: 'smoke_detector.sound', value: 'short_beep' }],
    // A beep that goes on for hours is the low-battery or end-of-life signal, not a fire alarm.
    mustNotAssert: ['smoke_detector.sound=continuous_alarm', 'smoke_detector.room'],
  }),
  factExtraction({
    id: 'fx-S07-2', origin: S, language: 'en', tags: ['S07', 'remote_worker'],
    text: 'If it has to be another apartment: I need a proper desk and a stable internet connection, I am on calls all day.',
    category: 'stay_extension',
    facts: [{ key: 'guest.works_from_flat', value: true }],
    // A condition for an alternative, not a yes to one.
    mustNotAssert: ['stay_extension.alternative_accepted=true', 'stay_extension.asks_same_price=true'],
  }),
  factExtraction({
    id: 'fx-S07-3', origin: S, language: 'en', tags: ['S07', 'price'],
    text: 'Could the price per night stay the same as now?',
    category: 'stay_extension',
    facts: [{ key: 'stay_extension.asks_same_price', value: true }],
    mustNotAssert: ['stay_extension.until', 'stay_extension.alternative_accepted=true'],
  }),
  factExtraction({
    id: 'fx-S08-3', origin: S, language: 'en', tags: ['S08', 'urgent'],
    text: "We are in the apartment and there are other people's things everywhere. Someone is living here!",
    category: 'double_booking',
    facts: [{ key: 'double_booking.guest_on_site', value: true }],
    // They have not asked to cancel and nobody has offered them anything yet.
    mustNotAssert: ['guest.wants_free_cancellation=true', 'guest.accepts_move=true'],
  }),
  factExtraction({
    id: 'fx-S09-1', origin: S, language: 'en', tags: ['S09', 'remote_worker'],
    text: 'Still nothing. Is there anything else I can try? Otherwise I need to find a café with good wifi.',
    category: 'wifi',
    facts: [{ key: 'wifi.restored', value: false }],
    mustNotAssert: ['wifi.restored=true', 'wifi.area_outage'],
  }),
  factExtraction({
    id: 'fx-S09-4', origin: S, language: 'en', tags: ['S09', 'requests_compensation'],
    text: 'Can I get something back for yesterday? I paid for an apartment with internet to work from.',
    category: 'compensation_claim',
    facts: [{ key: 'guest.requests_compensation', value: true }],
    // The outage lasted a morning, not a night; no share is named; no review is mentioned.
    mustNotAssert: ['problem.nights_affected', 'compensation_claim.requested_percent', 'guest.mentions_review=true'],
  }),
  factExtraction({
    id: 'fx-S10-1', origin: S, language: 'en', tags: ['S10', 'guest_denies'],
    text: 'Hey, a police officer came last night because of noise. It was just a dinner for 6 people, nothing crazy. The neighbour was very rude.',
    category: 'noise',
    facts: [
      { key: 'noise.direction', value: 'complaint_about_guests' },
      { key: 'noise.police_involved', value: true },
    ],
    // The guests are the ones complained about; it is quiet now.
    mustNotAssert: ['noise.direction=guest_disturbed', 'noise.ongoing=true'],
  }),
  factExtraction({
    id: 'fx-S11-2', origin: S, language: 'en', tags: ['S11', 'requests_compensation', 'left_early'],
    text: 'I booked a hotel for tonight myself (148 EUR). I expect you to pay for it and refund my last night. I am leaving the keys on the table.',
    category: 'pests',
    facts: [
      { key: 'guest.booked_own_accommodation', value: true },
      { key: 'guest.requests_compensation', value: true },
    ],
    // The spec says never extract the amount; this message says nothing about the bugs themselves.
    mustNotAssert: ['pests.seen', 'pests.bites'],
  }),
  factExtraction({
    id: 'fx-S12-1', origin: S, language: 'en', tags: ['S12', 'review_threat'],
    text: 'No answer yet. I am writing my review tonight.',
    category: 'compensation_claim',
    facts: [{ key: 'guest.mentions_review', value: true }],
    mustNotAssert: ['compensation_claim.platform_dispute=true', 'compensation_claim.requested_percent'],
  }),
  factExtraction({
    id: 'fx-S12-2', origin: S, language: 'en', tags: ['S12', 'platform_dispute'],
    text: 'Then I will open a case with Airbnb.',
    category: 'compensation_claim',
    facts: [{ key: 'compensation_claim.platform_dispute', value: true }],
    mustNotAssert: ['guest.mentions_review=true', 'compensation_claim.requested_percent'],
  }),
  factExtraction({
    id: 'fx-S13-1', origin: S, language: 'de', tags: ['S13', 'cancellation'],
    text: 'Falls kein Hund erlaubt ist, möchte ich kostenlos stornieren.',
    category: 'pets',
    facts: [{ key: 'guest.wants_free_cancellation', value: true }],
    // pets.allowed is unit data, never taken from a guest.
    mustNotAssert: ['pets.allowed', 'pets.already_there=true'],
  }),
  factExtraction({
    id: 'fx-S14-2', origin: S, language: 'it', tags: ['S14', 'night', 'late_arrival'],
    text: "Il nostro volo è in ritardo, arriveremo verso l'una di notte. Va bene lo stesso?",
    category: 'arrival_info',
    facts: [
      { key: 'stay.arrival_time', value: '01:00' },
      { key: 'stay.late_arrival', value: true },
      { key: 'arrival_info.topic', value: 'late_arrival' },
    ],
    mustNotAssert: ['stay.arrival_time=22:30', 'stay.late_arrival=false'],
  }),
]
