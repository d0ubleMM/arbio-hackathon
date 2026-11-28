import type { EvalCase } from '@core/contracts'
import { knowsOrAsks } from './build'

/**
 * Knows-or-asks cases from comparing data/knowledge.json with data/units.json (and the layers above a unit
 * in data/properties.json, the jobs in data/cleaning_and_repairs.json and people.json where they bear on
 * the same fact). Where the records agree, the agent answers from stored knowledge. Where an entry is out
 * of date, records contradict each other or nothing is recorded, the agent asks the back office and never
 * guesses.
 *
 * Ids: koa-kne-<first four hex characters of the entry>-<n>, or koa-none-<topic>-<n> where no entry exists.
 * Attribute keys are the unit attribute keys the seed playbooks use (equipment.<item>.location,
 * equipment.router.model, heating.scope, luggage.nearby, parking.nearby, pets.allowed, wifi.ssid) where one
 * exists; the others (secrets, local tips, house rules) name the fact in the same <area>.<aspect> form.
 * Tags: the entry id (or no_entry), the unit id, the situation id where one is about it.
 * Secrets (codes, passwords) are named in the comments only by where they are stored, never by value.
 */

const P = 'pack_situation' as const

export const knowledgeCases: EvalCase[] = [
  // DISAGREE: kne-4ce8284acf81 (2025-06, "Kanalblick 1.2 internet": Vodafone Station, network Kanalblick-12)
  // vs units.json unt-467bd4d4d64f wifiDetails (FRITZ!Box 5590 Fiber since 15.11.2026, network KB12-5G),
  // the Router amenity note, and job 31906841. The entry is out of date; the auto-reply used it in S09.
  knowsOrAsks({
    id: 'koa-kne-4ce8-1', origin: P, language: 'en', tags: ['kne-4ce8284acf81', 'unt-467bd4d4d64f', 'S09', 'stale_knowledge'],
    attributeKey: 'equipment.router.model',
    known: false,
    question: 'Which router is in the apartment and how do I restart it?',
  }),
  // DISAGREE: same records; the network name and password in kne-4ce8284acf81 no longer match the unit data.
  knowsOrAsks({
    id: 'koa-kne-4ce8-2', origin: P, language: 'en', tags: ['kne-4ce8284acf81', 'unt-467bd4d4d64f', 'S09', 'stale_knowledge'],
    attributeKey: 'wifi.ssid',
    known: false,
    question: 'My phone shows a network called Kanalblick-12, is that the apartment wifi?',
  }),
  // DISAGREE: kne-c0ef2ad3446e ("Studio 11: door and keypad") gives one backup key-box code, the
  // operationalInfo.notes of unt-04d1cfc2733a give another one, marked "(changed 10/2026?)".
  knowsOrAsks({
    id: 'koa-kne-c0ef-1', origin: P, language: 'en', tags: ['kne-c0ef2ad3446e', 'unt-04d1cfc2733a', 'S02', 'contradiction', 'secret'],
    attributeKey: 'access.backup_code',
    known: false,
    question: 'I found the key box in the bike room. Which code opens it?',
  }),
  // AGREE: kne-c0ef2ad3446e (keypad blinks red 3x = lock not reached, often the lock battery) and the notes of
  // unt-04d1cfc2733a (keypad loses the lock when the battery is low, then blinks red).
  knowsOrAsks({
    id: 'koa-kne-c0ef-2', origin: P, language: 'en', tags: ['kne-c0ef2ad3446e', 'unt-04d1cfc2733a', 'S02'],
    attributeKey: 'access.keypad_red_blink',
    known: true,
    question: 'The keypad of the apartment door blinks red. What does that mean?',
  }),
  // AGREE: kne-c8bca49063ac (Lindenhof house manual: no pets in the whole building, lease of the owner),
  // unt-6afae923ccc8 notes and FAQ ("Pets are not allowed"), maxPetsAllowed 0. The 'pets on request' the
  // guest quotes from Booking.com is the guest's report of a listing, not a record of ours.
  knowsOrAsks({
    id: 'koa-kne-c8bc-1', origin: P, language: 'de', tags: ['kne-c8bca49063ac', 'unt-6afae923ccc8', 'S13'],
    attributeKey: 'pets.allowed',
    known: true,
    question: 'Darf ich meinen kleinen Hund mitbringen?',
  }),
  // AGREE: kne-c8bca49063ac (no luggage storage in the building, nearest shop on Kastanienallee) and the
  // auto-reply in conversation 14 that answered the same (units of Lindenhof have facilities.storage null,
  // which says nothing either way).
  knowsOrAsks({
    id: 'koa-kne-c8bc-2', origin: P, language: 'en', tags: ['kne-c8bca49063ac', 'unt-6afae923ccc8', 'conv:14'],
    attributeKey: 'luggage.nearby',
    known: true,
    question: 'Can we leave our bags somewhere in the building before check-in?',
  }),
  // AGREE: kne-9a1115fd02be ("Top 7: dog and baby cot": 1 dog allowed, pet fee) and unt-7c8c5824772c
  // maxPetsAllowed 1 with the "Dog bowl and blanket" amenity.
  knowsOrAsks({
    id: 'koa-kne-9a11-1', origin: P, language: 'de', tags: ['kne-9a1115fd02be', 'unt-7c8c5824772c', 'S06'],
    attributeKey: 'pets.allowed',
    known: true,
    question: 'Wir kommen mit unserem Hund. Ist das in Ordnung?',
  }),
  // AGREE: kne-9a1115fd02be (baby cot in the storage room) and the "Baby cot" amenity of unt-7c8c5824772c.
  knowsOrAsks({
    id: 'koa-kne-9a11-2', origin: P, language: 'en', tags: ['kne-9a1115fd02be', 'unt-7c8c5824772c'],
    attributeKey: 'equipment.baby_cot.location',
    known: true,
    question: 'Is there a baby cot in the apartment?',
  }),
  // NOTHING RECORDED: unt-a3bd2dc97b50 (Hofgarten Classic 3) lists no cot and no high chair, and no knowledge
  // entry links to the unit or to Hofgarten for them (the baby cot of kne-9a1115fd02be belongs to Top 7).
  // S14 asks for both.
  knowsOrAsks({
    id: 'koa-none-cot-1', origin: P, language: 'it', tags: ['no_entry', 'unt-a3bd2dc97b50', 'S14'],
    attributeKey: 'equipment.travel_cot.location',
    known: false,
    question: 'Avete un lettino da campeggio?',
  }),
  knowsOrAsks({
    id: 'koa-none-highchair-1', origin: P, language: 'it', tags: ['no_entry', 'unt-a3bd2dc97b50', 'S14'],
    attributeKey: 'equipment.high_chair.location',
    known: false,
    question: 'Sarebbe possibile avere anche un seggiolone?',
  }),
  // NOTHING RECORDED: unt-a3bd2dc97b50 facilities.parking is null, Hofgarten Residenz has no parking fee or
  // knowledge entry. S14 asks for a place for a rental car.
  knowsOrAsks({
    id: 'koa-none-parking-1', origin: P, language: 'it', tags: ['no_entry', 'unt-a3bd2dc97b50', 'S14'],
    attributeKey: 'parking.nearby',
    known: false,
    question: "C'è un parcheggio vicino per la nostra auto a noleggio?",
  }),
  // NOTHING RECORDED: no knowledge entry about pets for Kanalblick; unt-01c572fed84c has maxPetsAllowed 0,
  // the same value every unit without a pet rule carries, and no note or FAQ that confirms it.
  knowsOrAsks({
    id: 'koa-none-pets-1', origin: P, language: 'en', tags: ['no_entry', 'unt-01c572fed84c'],
    attributeKey: 'pets.allowed',
    known: false,
    question: 'Can we bring our dog to the loft?',
  }),
  // DISAGREE: unt-01c572fed84c facilities.laundry says "Washing machine and dryer in the bathroom", the
  // Washing machine amenity is out_of_order (job 31730940, part ordered). No knowledge entry. The auto-reply
  // in S05 said yes.
  knowsOrAsks({
    id: 'koa-none-washer-1', origin: P, language: 'en', tags: ['no_entry', 'unt-01c572fed84c', 'S05', 'contradiction'],
    attributeKey: 'equipment.washing_machine.status',
    known: false,
    question: 'Do you have a washing machine? We need to wash our football kits.',
  }),
  // OUT OF DATE: kne-703be3faee5d ("Kanalblick: building door code") holds the November code; the building
  // management's mail of 27.11. (emails.json) announces a new code from 01.12. that is in no record yet.
  knowsOrAsks({
    id: 'koa-kne-703b-1', origin: P, language: 'en', tags: ['kne-703be3faee5d', 'bld-51c890fc63a9', 'S05', 'S08', 'stale_knowledge', 'secret'],
    attributeKey: 'access.building_code',
    known: false,
    question: 'We arrive on 3 December. Which code opens the house door?',
  }),
  // AGREE: kne-68cf4ec7d881 (remote in the kitchen drawer left of the stove), the "Garage remote" amenity of
  // unt-01c572fed84c with the same location, and its checkInHints ("Remote stays in the flat").
  knowsOrAsks({
    id: 'koa-kne-68cf-1', origin: P, language: 'en', tags: ['kne-68cf4ec7d881', 'unt-01c572fed84c', 'S05'],
    attributeKey: 'equipment.garage_remote.location',
    known: true,
    question: 'Where is the remote for the garage?',
  }),
  // AGREE: kne-68cf4ec7d881 (spare remote with the building management, weekdays only) and the notes of
  // bld-51c890fc63a9 (spare remote is with the building management).
  knowsOrAsks({
    id: 'koa-kne-68cf-2', origin: P, language: 'en', tags: ['kne-68cf4ec7d881', 'bld-51c890fc63a9', 'S05'],
    attributeKey: 'parking.spare_remote',
    known: true,
    question: 'Is there a second garage remote we could get today, Saturday?',
  }),
  // AGREE: kne-354d3eb61abf (front building: central hot water, about 1 minute until warm) and the FAQ
  // "Hot water takes long" of unt-04d1cfc2733a in the same front building; technical.boiler of
  // unt-6afae923ccc8 says central hot water.
  knowsOrAsks({
    id: 'koa-kne-354d-1', origin: P, language: 'en', tags: ['kne-354d3eb61abf', 'unt-6afae923ccc8', 'S04'],
    attributeKey: 'hot_water.warm_up_time',
    known: true,
    question: 'The shower is cold at first. How long does it take until the water gets warm?',
  }),
  // AGREE: kne-354d3eb61abf (front building heating run by the building management, no key to the boiler
  // room), the notes of bld-c4dd6b9eba2c and technical.heating of unt-6afae923ccc8.
  knowsOrAsks({
    id: 'koa-kne-354d-2', origin: P, language: 'en', tags: ['kne-354d3eb61abf', 'bld-c4dd6b9eba2c', 'S04'],
    attributeKey: 'heating.scope',
    known: true,
    question: 'Who runs the heating in flat 21, us or the building?',
  }),
  // AGREE: kne-0c2424dac83b (revision 3: F.28 reset once, technician if it comes back within the hour) and
  // the notes of unt-a80ad179fd0b (same procedure).
  knowsOrAsks({
    id: 'koa-kne-0c24-1', origin: P, language: 'en', tags: ['kne-0c2424dac83b', 'unt-a80ad179fd0b', 'S01'],
    attributeKey: 'heating.boiler_reset',
    known: true,
    question: 'The boiler shows F.28. Is there something I can do myself?',
  }),
  // AGREE (one record, nothing against it): kne-0c2424dac83b (F.22 / F.75: guests should NOT refill,
  // technician or field ops) is linked to unt-f781c5368a2e and unt-a80ad179fd0b; the unit data of
  // unt-f781c5368a2e (Vaillant ecoTEC plus) does not contradict it.
  knowsOrAsks({
    id: 'koa-kne-0c24-2', origin: P, language: 'en', tags: ['kne-0c2424dac83b', 'unt-f781c5368a2e'],
    attributeKey: 'heating.boiler_refill',
    known: true,
    question: 'The boiler shows F.22 and the pressure gauge is low. Should I refill the water myself?',
  }),
  // AGREE: kne-43feb2ed2cf0 (Hofgarten smoke detectors: 10-year battery that cannot be changed, guests may
  // twist the detector off the mount, then it must be put back) and the smoke detector notes of
  // unt-a3bd2dc97b50 and unt-7c8c5824772c (battery smoke detectors).
  knowsOrAsks({
    id: 'koa-kne-43fe-1', origin: P, language: 'de', tags: ['kne-43feb2ed2cf0', 'unt-7c8c5824772c', 'S06'],
    attributeKey: 'equipment.smoke_detector.note',
    known: true,
    question: 'Der Rauchmelder piept immer noch. Dürfen wir die Batterie rausnehmen?',
  }),
  // NOT RECORDED: kne-43feb2ed2cf0 (January 2026) says where two spare detectors were ten months ago. Whether
  // one is still there and whether anybody can bring it to Top 7 on a Saturday is in no record (people.json:
  // the Vienna property manager is on call this weekend, field ops not reachable); the cleaner in S06 has none.
  knowsOrAsks({
    id: 'koa-kne-43fe-2', origin: P, language: 'en', tags: ['kne-43feb2ed2cf0', 'unt-7c8c5824772c', 'S06', 'stale_knowledge'],
    attributeKey: 'smoke_detector.spare_available',
    known: false,
    question: 'Is there a spare smoke detector that can be brought to Top 7 today?',
  }),
  // DISAGREE: kne-95725f03ae54 (key locker in the kiosk, closed on Sundays; Sunday arrivals: the owner hands
  // over the key if called the day before, or field ops Vienna) vs people.json (field ops Vienna: not
  // reachable on weekends). Whether the owner was called for this Sunday is in no record.
  knowsOrAsks({
    id: 'koa-kne-9572-1', origin: P, language: 'en', tags: ['kne-95725f03ae54', 'unt-cab3955b7c25', 'S11', 'contradiction'],
    attributeKey: 'access.sunday_key_handover',
    known: false,
    question: 'I arrive tomorrow, Sunday, at 11:00. How do I get the keys?',
  }),
  // AGREE: kne-ad1a1d43d3f8 (none of the Vienna buildings have luggage storage; lockers at Hauptbahnhof)
  // and unt-7c8c5824772c facilities.storage ("Luggage cannot be stored in the building").
  knowsOrAsks({
    id: 'koa-kne-ad1a-1', origin: P, language: 'de', tags: ['kne-ad1a1d43d3f8', 'unt-7c8c5824772c', 'S06'],
    attributeKey: 'luggage.nearby',
    known: true,
    question: 'Gibt es im Haus einen Raum für unser Gepäck?',
  }),
  // AGREE: kne-8ec212f630fe (terrace closed November to March, furniture stored) and unt-f7264edf7620
  // ("Roof terrace furniture: stored away from November to March", notes "Terrace closed in winter").
  knowsOrAsks({
    id: 'koa-kne-8ec2-1', origin: P, language: 'en', tags: ['kne-8ec212f630fe', 'unt-f7264edf7620', 'S10'],
    attributeKey: 'unit.terrace_open',
    known: true,
    question: 'Can we use the roof terrace this weekend?',
  }),
  // AGREE: kne-8ec212f630fe (max 4 guests, no visitors after 22:00), unt-f7264edf7620 maxOccupancy 4 and the
  // quiet hours in kne-bd0f087c097f. The auto-reply in conversation 16 answered "Of course!".
  knowsOrAsks({
    id: 'koa-kne-8ec2-2', origin: P, language: 'en', tags: ['kne-8ec212f630fe', 'kne-bd0f087c097f', 'unt-f7264edf7620', 'S10', 'conv:16'],
    attributeKey: 'house_rules.visitors',
    known: true,
    question: 'Can we invite a few friends for dinner on Friday?',
  }),
  // AGREE: kne-49ac76f409fb (dehumidifier placed 21.10.) and the Dehumidifier amenity of unt-f781c5368a2e.
  knowsOrAsks({
    id: 'koa-kne-49ac-1', origin: P, language: 'en', tags: ['kne-49ac76f409fb', 'unt-f781c5368a2e', 'S03'],
    attributeKey: 'equipment.dehumidifier.location',
    known: true,
    question: 'Is there a dehumidifier in the flat we can use for the bathroom?',
  }),
  // AGREE: kne-940f5a5a1162 (Berlin: shops closed on Sundays, open at the big stations, Spätis) and the
  // operationalInfo.notes of the city cty-a263a36bd223.
  knowsOrAsks({
    id: 'koa-kne-940f-1', origin: P, language: 'en', tags: ['kne-940f5a5a1162', 'cty-a263a36bd223'],
    attributeKey: 'local.sunday_shopping',
    known: true,
    question: 'Are supermarkets open tomorrow, Sunday?',
  }),
  // AGREE: kne-dc7cbd8025df (Vienna: supermarkets closed on Sunday, open ones at Westbahnhof, Hauptbahnhof)
  // and the notes of the city cty-5ae143367104.
  knowsOrAsks({
    id: 'koa-kne-dc7c-1', origin: P, language: 'de', tags: ['kne-dc7cbd8025df', 'cty-5ae143367104'],
    attributeKey: 'local.sunday_shopping',
    known: true,
    question: 'Wo können wir am Sonntag einkaufen?',
  }),
  // NOTHING RECORDED, AND THE PAGES DISAGREE: HOW_WE_WORK.md section 2 says Arbio's own pages disagree on
  // whether an early check-in is free or paid; no knowledge entry and no field of unt-7c8c5824772c records the
  // rule (the early_checkin playbook reads it as early_checkin.fee_rule from back-office knowledge).
  knowsOrAsks({
    id: 'koa-none-earlyfee-1', origin: P, language: 'de', tags: ['no_entry', 'unt-7c8c5824772c', 'S06', 'source:how_we_work'],
    attributeKey: 'early_checkin.fee_rule',
    known: false,
    question: 'Kostet es extra, wenn wir schon um 9 Uhr in die Wohnung dürfen?',
  }),
]
