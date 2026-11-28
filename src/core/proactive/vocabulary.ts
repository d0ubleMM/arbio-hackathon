import { CASE_CATEGORIES } from '@core/contracts'
import type { CaseCategory, Reservation } from '@core/contracts'
import { PROACTIVE_THRESHOLDS as T } from './thresholds'

/**
 * Closed word lists the detectors match against. Everything matched here is company data or a guest's own
 * words; a match only raises an internal issue, it never becomes a promise, an amount or an instruction.
 */

/** How an equipment item (equipment.<slug>.*) is called in messages and knowledge entries. */
export const EQUIPMENT_TERMS: Readonly<Record<string, readonly string[]>> = {
  washing_machine: ['washing machine', 'washer', 'waschmaschine', 'lavadora', 'lavatrice', 'machine à laver', 'lave-linge'],
  dryer: ['dryer', 'trockner', 'secadora', 'asciugatrice', 'sèche-linge'],
  dishwasher: ['dishwasher', 'geschirrspüler', 'spülmaschine', 'lavavajillas', 'lavastoviglie', 'lave-vaisselle'],
  router: ['router', 'wifi', 'wi-fi', 'wlan', 'internet'],
  desk_and_office_chair: ['desk', 'office chair', 'schreibtisch'],
  external_monitor: ['monitor', 'screen', 'bildschirm'],
  travel_cot: ['travel cot', 'cot', 'crib', 'reisebett', 'babybett', 'lettino'],
  baby_cot: ['baby cot', 'cot', 'crib', 'babybett', 'lettino'],
  high_chair: ['high chair', 'hochstuhl', 'seggiolone', 'trona'],
  electric_heater: ['heater', 'heizlüfter', 'heizgerät'],
  air_conditioning: ['air conditioning', 'aircon', 'klimaanlage', 'ac'],
  smoke_detector: ['smoke detector', 'rauchmelder'],
  garage_remote: ['garage remote', 'remote', 'fernbedienung', 'garage'],
  dog_bowl_and_blanket: ['dog bowl', 'napf', 'dog blanket'],
}

export function termsOf(slug: string): readonly string[] {
  return EQUIPMENT_TERMS[slug] ?? [slug.replace(/_/g, ' ')]
}

/** Equipment the travel purpose or the party makes obviously needed, without anybody mentioning it. */
export const OBVIOUSLY_NEEDED: Readonly<Record<string, (reservation: Reservation) => boolean>> = {
  washing_machine: (r) => r.nights >= T.longStayNights || (children(r) > 0 && r.nights >= T.familyStayNights),
  dryer: (r) => r.nights >= T.longStayNights || (children(r) > 0 && r.nights >= T.familyStayNights),
  dishwasher: (r) => partySize(r) >= T.groupSize && r.nights >= T.groupStayNights,
  router: (r) => r.travelPurpose === 'business',
  desk_and_office_chair: (r) => r.travelPurpose === 'business',
  external_monitor: (r) => r.travelPurpose === 'business',
  travel_cot: (r) => (r.party?.infants ?? 0) > 0,
  baby_cot: (r) => (r.party?.infants ?? 0) > 0,
  high_chair: (r) => children(r) > 0,
  dog_bowl_and_blanket: (r) => (r.party?.pets ?? 0) > 0,
}

function children(r: Reservation): number {
  return (r.party?.children ?? 0) + (r.party?.infants ?? 0)
}

function partySize(r: Reservation): number {
  return r.party === undefined ? r.guestCount : r.party.adults + children(r)
}

/** Equipment statuses (units.json) that mean the item cannot be used. */
export const UNUSABLE_STATUSES: readonly string[] = ['out_of_order', 'maintenance', 'not_available']

/**
 * Brand and model names per equipment item, as groups of names for the same maker. A knowledge entry that
 * names a group the unit's own brand and model do not match contradicts the unit data (S09: "Vodafone
 * Station" in the entry, AVM FRITZ!Box 5590 Fiber in the flat). Device names only: a provider ("Telekom",
 * "Vodafone") in an entry about an outage says nothing about the router.
 */
export const BRAND_GROUPS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  router: [['AVM', 'FRITZ!Box', 'Fritzbox', 'FRITZ Box'], ['Vodafone Station'], ['Speedport'], ['EasyBox'], ['TP-Link'], ['Huawei'], ['Netgear'], ['Zyxel'], ['Sagemcom']],
  washing_machine: appliances(),
  dryer: appliances(),
  dishwasher: appliances(),
  air_conditioning: [['Daikin'], ['Mitsubishi'], ['Panasonic'], ['Toshiba'], ['LG'], ['Samsung']],
  smoke_detector: [['Ei Electronics', 'Ei Electronic'], ['Hekatron'], ['Busch-Jaeger'], ['Abus']],
  external_monitor: [['Dell'], ['LG'], ['Samsung'], ['HP'], ['Lenovo'], ['BenQ'], ['Philips']],
  nespresso_machine: [['Krups'], ['DeLonghi', "De'Longhi"], ['Breville'], ['Magimix']],
}

function appliances(): string[][] {
  return [['Miele'], ['Bosch'], ['Siemens'], ['AEG'], ['Beko'], ['Samsung'], ['LG'], ['Bauknecht'], ['Whirlpool'], ['Gorenje'], ['Electrolux'], ['Candy'], ['Haier']]
}

/** The topic of an equipment item, for an issue about it. */
export const EQUIPMENT_CATEGORY: Readonly<Record<string, CaseCategory>> = {
  router: 'wifi',
  washing_machine: 'appliance',
  dryer: 'appliance',
  dishwasher: 'appliance',
  nespresso_machine: 'appliance',
  air_conditioning: 'heating',
  electric_heater: 'heating',
  smoke_detector: 'smoke_detector',
  garage_remote: 'parking',
}

export function asCategory(value: string | null | undefined): CaseCategory | undefined {
  return CASE_CATEGORIES.find((category) => category === value)
}

/**
 * Staff sentences that promise a later contact (S12: "My colleagues from Guest Experience will get in touch
 * with you about a gesture after your stay"). Lower case; matched as substrings.
 */
export const CONTACT_PROMISES: readonly string[] = [
  'will get in touch',
  'will be in touch',
  'will contact you',
  'will get back to you',
  'will come back to you',
  'will reach out',
  'will update you',
  'will let you know',
  "we'll get back",
  "we'll be in touch",
  "we'll contact",
  'someone will contact',
  'wir melden uns',
  'melden uns bei',
  'melden sich bei',
  'meldet sich bei',
  'sich bei ihnen melden',
  'kommen auf sie zurück',
  'geben ihnen bescheid',
  'informieren sie, sobald',
]

/** Words that mark a guest message as being about the arrival time. */
export const ARRIVAL_WORDS: readonly string[] = ['arrive', 'arrival', 'land', 'ankomm', 'ankunft', 'anreise', 'komme', 'arriv', 'llega', 'be there']

/** A check-in step that leads to a key box, a key locker or a backup key. */
export const BACKUP_WORDS: readonly string[] = ['key box', 'keybox', 'key locker', 'locker', 'backup key', 'spare key', 'schlüsselbox', 'schlüsselsafe', 'ersatzschlüssel']

/** A building door code that changes every month, as the company's own check-in steps and notes say. */
export const MONTHLY_CODE_CHANGE: readonly RegExp[] = [
  /\bchanges? on the 1st of (each|every) month\b/i,
  /\bchanges? (every|each) month\b/i,
  /\bändert sich (am 1\.|jeden monat|monatlich)/i,
  /\bwechselt (monatlich|jeden monat)/i,
]

/** Says the item is broken: such a mention is no promise that it works. */
export const BROKEN_WORDS: readonly string[] = ['defekt', 'broken', 'out of order', 'kaputt', 'not working', 'does not work', 'funktioniert nicht']

export function mentionsAny(text: string, terms: readonly string[]): boolean {
  const lower = text.toLowerCase()
  return terms.some((term) => containsTerm(lower, term.toLowerCase()))
}

/** Substring match that does not find "ac" inside "back": short terms need word boundaries. */
function containsTerm(lower: string, term: string): boolean {
  if (term.length > 3) return lower.includes(term)
  return new RegExp(`(^|[^a-zäöüß])${escapeRegExp(term)}([^a-zäöüß]|$)`).test(lower)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
