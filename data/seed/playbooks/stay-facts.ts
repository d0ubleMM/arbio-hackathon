import type { Condition, FactSpec, FactValue, LocalizedText, WorkRule } from '@core/contracts'

/**
 * Facts and building blocks of the stay, access and money playbooks (part B).
 *
 * STAY_FACTS lists every fact key part B uses, with one line on what it means. The same thing has the same
 * key in every playbook, also across parts: household.small_child, guest.wants_to_move and the reserved
 * fact problem.nights_affected are the keys part A uses too.
 *
 * Conditions (see the Condition doc in the contract): work rules, money and system actions are evaluated
 * on confirmed facts only, where an inferred fact counts as unknown and { not: ... } over it is true. Work
 * rules therefore compare positively on what the ticket rests on and use not(...) only between variants.
 */

export const STAY_FACTS = {
  // Shared with part A
  'household.small_child': 'boolean: a baby or small child stays in the apartment',
  'guest.wants_to_move': 'boolean: the guest asks to move to another apartment or a hotel',
  'problem.nights_affected': 'number (reserved): nights affected by the problem so far',

  // Guest and stay, shared inside part B
  'guest.accepts_move': 'boolean: the guest accepts the one replacement apartment offered',
  'guest.wants_free_cancellation': 'boolean: the guest asks to cancel without paying',
  'guest.mentions_review': 'boolean: the guest mentions a review; never changes an amount',
  'guest.phone_battery_low': 'boolean: the guest says the phone is almost empty',
  'guest.works_from_flat': 'boolean (same key as part A): the guest works from the flat and needs a desk and stable internet',
  'stay.status': 'enum upcoming | in_house | checked_out: where the reservation stands, from the booking',
  'stay.arrives_today': 'boolean: the reservation the request is about starts today, from the booking',
  'stay.arrival_time': 'text: expected local arrival time (HH:mm) as the guest states it',
  'stay.late_arrival': 'boolean: the guest arrives after 22:00 local time',
  'stay.arrives_tonight': 'boolean: the reservation starts today at or after 18:00 local time, from the booking',
  'stay.nights_remaining': 'number: nights of the booking not yet spent, from the booking',
  'stay.same_day_arrival': 'boolean: another guest checks into this flat on the day in question, from the calendar',
  'reservation.channel': 'enum: the platform the stay was booked on, from the booking',
  'lock.type': 'text: kind of lock on the apartment door (smart_lock, physical_key), unit data',
  'lock.key_storage': 'text: where the key of the apartment door waits for the guest (keybox), unit data',
  'lock.backup.key_storage': 'text: kind of backup for the apartment door (keybox), unit data',
  'checkout.time': 'text: regular check-out time of the flat (HH:mm, 10:00 in Vienna, 11:00 in Berlin), unit data',
  'pets.bringing': 'boolean: the guest travels with a pet',

  // access
  'access.status': 'enum: what goes wrong at the door',
  'access.layer': 'enum gate | building_door | apartment_door: which door of the way in',
  'access.keypad_signal': 'enum: what the keypad shows when the code is entered',
  'access.inside': 'boolean: the guest confirms being inside the apartment',
  'access.at_backup_key': 'boolean: the guest stands at the key box of the backup key',
  'access.backup_key_used': 'boolean: the guest took the backup key',
  'access.person_in_danger': 'boolean: a child is alone inside or someone needs medical help',
  'access.lock_battery_low': 'boolean (system): a battery lock on the way in is at or below the low-battery threshold',
  'access.lock_battery_percent': 'number (system): battery level of that lock in percent, from the device',
  'access.device_offline': 'boolean (system): a lock or pin pad on the way in is offline or not reachable',
  'access.guest_at_door': 'boolean (system): the guest stands at the failing door right now (an earlier door of the way in just opened)',
  'access.code_changes_during_stay': 'boolean (system): the shared house door code changes during this stay',
  'access.no_backup_key': 'boolean (system): the flat has no backup key, backup code or key box',
  'access.backup_code_sent': 'boolean (system): the code of the backup key box was delivered to the verified guest',

  // arrival_info
  'arrival_info.topic': 'enum: what the guest wants to know about the arrival',

  // luggage_storage
  'luggage.when': 'enum before_checkin | after_checkout: when the guest wants to leave bags',
  'luggage.drop_time': 'text: local time at which the guest wants to leave the bags',
  'luggage.flat_ready': 'boolean (cleaning partner): the flat is cleaned and bags may be left inside',

  // late_checkout
  'late_checkout.requested_time': 'text: local time until which the guest wants to stay',
  'late_checkout.extent': 'enum within_two_hours | afternoon: how far past the regular check-out',
  'late_checkout.cleaning_ok': 'boolean (cleaning partner): the departure cleaning can move to the later time',
  'late_checkout.cleaning_too_early': 'boolean (system): a later check-out was granted but the departure cleaning still starts before it',

  // early_checkin
  'early_checkin.requested_time': 'text: local time at which the guest wants to get in',
  'early_checkin.cleaning_done': 'boolean (cleaning partner): the departure cleaning is finished',
  'early_checkin.ready_time': 'text (cleaning partner): local time from which the flat is ready',
  'early_checkin.repair_planned': 'boolean: a repair is planned in the flat before the arrival, from the job plan',
  'early_checkin.fee_rule': 'text: whether an early check-in is free or paid, back-office knowledge',

  // stay_extension
  'stay_extension.until': 'text: date until which the guest wants to stay (YYYY-MM-DD)',
  'stay_extension.same_unit_available': 'boolean (Central Ops): the same flat is free for the extra nights',
  'stay_extension.alternative_accepted': 'boolean: the guest accepts the alternative flat offered',
  'stay_extension.invoice_to_company': 'boolean: the extension is invoiced to the guest’s company',
  'stay_extension.asks_same_price': 'boolean: the guest asks to keep the current nightly price',

  // parking
  'parking.topic': 'enum book_space | garage_access | nearby_parking: what the guest needs',
  'parking.booked': 'boolean: the guest has a paid parking booking for this stay, from the booking',
  'parking.space_free': 'boolean (back office): the parking calendar has a free space for the dates',
  'parking.paid': 'boolean: the payment for the held parking space has arrived',
  'parking.could_not_use': 'boolean: the guest paid for parking but could not use it',
  'parking.spaces': 'number: parking spaces that belong to the flat, unit data',

  // item_request
  'item_request.item': 'enum: the item the guest asks for',
  'item_request.found_in_flat': 'boolean: the guest found the item where the unit data says it is',
  'item_request.needed_by': 'text: local date and time by which the guest needs the item',
  'equipment.travel_cot.location': 'text: where the flat keeps its travel cot, unit data (unset: the flat lists none)',
  'equipment.baby_cot.location': 'text: where the flat keeps its baby cot, unit data (unset: the flat lists none)',
  'equipment.high_chair.location': 'text: where the flat keeps its high chair, unit data (unset: the flat lists none)',

  // missing_item
  'missing_item.item': 'enum: what should have been in the flat and is not',
  'missing_item.essential': 'boolean: without it the stay is clearly harder (towels or beds for everybody)',
  'missing_item.solved': 'boolean: the missing things are there now',

  // cleanliness
  'cleanliness.issue': 'enum: what is not clean',
  'cleanliness.media_verdict': 'enum (media): what the photos or video show compared with the reference',
  'cleanliness.outcome': 'enum (cleaning partner): quick_clean | move_possible | neither',
  'cleanliness.ready_time': 'text (cleaning partner): local time at which the flat is clean',
  'cleanliness.cleaning_before_checkout': 'boolean (system): the departure cleaning is planned while the departing guest is still in the flat',
  'cleanliness.cleaning_after_arrival': 'boolean (system): the departure cleaning is not done and planned after the next guest checks in',

  // noise
  'noise.direction': 'enum complaint_about_guests | guest_disturbed: who complains about whom',
  'noise.police_involved': 'boolean: the police came or were called',
  'noise.ongoing': 'boolean: it is loud right now',
  'noise.repeat_same_evening': 'boolean: a second complaint on the same evening',
  'noise.too_many_people': 'boolean: more people than the listing allows were in the flat',
  'noise.owner_involved': 'boolean: the owner knows and asks what happened',

  // pets
  'pets.kind': 'enum dog | cat | other: the animal',
  'pets.count': 'number: how many animals',
  'pets.allowed': 'boolean: the flat allows pets at all, unit data',
  'pets.max': 'number: the most pets the flat allows, unit data',
  'pets.building_forbidden': 'boolean: the house rules of the building forbid pets, unit data or knowledge',
  'pets.listing_said_allowed': 'boolean: the guest says the booking platform said pets are allowed or on request',
  'pets.already_there': 'boolean: the animal is already in the flat or the building',

  // double_booking
  'double_booking.both_paid': 'boolean: both overlapping bookings are confirmed and paid, from the bookings',
  'double_booking.move_needed': 'boolean (Central Ops): this guest has to move',
  'double_booking.replacement_held': 'boolean (Central Ops): one replacement flat is held',
  'double_booking.replacement_found': 'boolean (Central Ops): a replacement that fits exists at all',
  'double_booking.downgrade': 'boolean: the replacement is smaller or simpler than the booked flat',
  'double_booking.guest_on_site': 'boolean: the guest is at the flat and finds it occupied',
  'double_booking.found_ahead': 'boolean (system): the overlap was found in the calendar before the guests arrived',

  // compensation_claim
  'compensation_claim.reason': 'text: what went wrong in the guest’s words, without names',
  'compensation_claim.earlier_promise': 'boolean: someone promised a contact or compensation earlier and it did not happen',
  'compensation_claim.problem_confirmed': 'boolean: the problem is on record (earlier case, ticket or technician note)',
  'compensation_claim.requested_percent': 'number: share of the stay the guest asks back, in percent',
  'compensation_claim.platform_dispute': 'boolean: the guest opens or announces a dispute with the booking platform',

  // payment
  'payment.topic': 'enum: invoice | payment_link | deposit | charge_question | refund_status',
  'payment.company_invoice': 'boolean: the invoice goes to a company',
  'payment.disputes_charge': 'boolean: the guest says a charge is wrong',

  // other
  'other.request': 'text: what the guest wants, in a short neutral sentence',
  'other.urgent': 'boolean: someone is in danger or the guest cannot stay in the flat',
  'other.needs_person': 'boolean: the guest asks for a person or the request needs a decision by staff',
} as const satisfies Record<string, string>

export type StayFactKey = keyof typeof STAY_FACTS

/** Typed key lookup: a typo in a fact key does not compile. */
export const fact = <K extends StayFactKey>(key: K): K => key

// ---------------------------------------------------------------------------------------------------
// Conditions
// ---------------------------------------------------------------------------------------------------

export const is = (key: StayFactKey, value: FactValue): Condition => ({ fact: key, op: 'eq', value })
export const isOneOf = (key: StayFactKey, value: FactValue[]): Condition => ({ fact: key, op: 'in', value })
export const atLeast = (key: StayFactKey, value: number): Condition => ({ fact: key, op: 'gte', value })
export const atMost = (key: StayFactKey, value: number): Condition => ({ fact: key, op: 'lte', value })
export const known = (key: StayFactKey): Condition => ({ fact: key, op: 'known' })
export const unknown = (key: StayFactKey): Condition => ({ fact: key, op: 'unknown' })
export const not = (condition: Condition): Condition => ({ not: condition })
export const allOf = (...conditions: Condition[]): Condition => ({ all: conditions })
export const anyOf = (...conditions: Condition[]): Condition => ({ any: conditions })
export const always: Condition = { always: true }

// ---------------------------------------------------------------------------------------------------
// Guest messaging
// ---------------------------------------------------------------------------------------------------

/** What no guest is ever told, whatever the case is about. Each playbook adds its own points. */
export const NEVER_SAY_STAY: string[] = [
  'internal costs, prices, fees, budgets or surcharges, unless the policy produced the amount for this guest',
  'names, phone numbers or company names of technicians, cleaners, cleaning partners, owners or the building management',
  'who is to blame, or any hint that the guest caused the problem',
  'a time or date that the responsible team has not confirmed',
  'an amount of money, a refund or a free night unless the guest explicitly requested compensation and the policy allowed it',
  'door codes, key-box codes, garage codes or Wi-Fi passwords in normal chat text; only the system action sends them',
  'ticket numbers, internal notes, policy limits, other guests’ bookings or how the assistant reached a decision',
  '"please wait" without saying until when the guest will hear from us',
]

// ---------------------------------------------------------------------------------------------------
// Fact specs used by several part B playbooks
// ---------------------------------------------------------------------------------------------------

export const smallChildFact: FactSpec = {
  key: fact('household.small_child'),
  type: 'boolean',
  description:
    'true if a baby or a small child (younger than about six years) travels with the guest, as the guest says or the booking shows. false if the guest says there is none. Leave unset otherwise.',
  source: 'guest',
  summary: { en: 'Travelling with a small child: {{value}}', de: 'Mit kleinem Kind unterwegs: {{value}}' },
  requiredFor: [],
}

export const wantsToMoveFact: FactSpec = {
  key: fact('guest.wants_to_move'),
  type: 'boolean',
  description:
    'true if the guest asks to move to another apartment or a hotel, or says they will not stay another night in this one. Leave unset otherwise.',
  source: 'guest',
  summary: { en: 'Would like to move: {{value}}', de: 'Möchte umziehen: {{value}}' },
  requiredFor: [],
}

export const acceptsMoveFact: FactSpec = {
  key: fact('guest.accepts_move'),
  type: 'boolean',
  description:
    'true if the guest clearly says yes to the one replacement apartment that was offered. false if the guest clearly says no. No answer, a question or "maybe" leaves it unset: no answer is not a yes.',
  source: 'guest',
  summary: { en: 'Happy to move to the apartment offered: {{value}}', de: 'Einverstanden mit dem Umzug in die angebotene Wohnung: {{value}}' },
  requiredFor: [],
}

export const freeCancellationFact: FactSpec = {
  key: fact('guest.wants_free_cancellation'),
  type: 'boolean',
  description: 'true if the guest asks to cancel the booking without paying, or for a full refund instead of staying. Leave unset otherwise.',
  source: 'guest',
  summary: { en: 'Would like to cancel free of charge: {{value}}', de: 'Möchte kostenlos stornieren: {{value}}' },
  requiredFor: [],
}

export const phoneBatteryLowFact: FactSpec = {
  key: fact('guest.phone_battery_low'),
  type: 'boolean',
  description: 'true if the guest says the phone battery is almost empty (for example "8% battery"). Leave unset otherwise.',
  source: 'guest',
  summary: { en: 'Phone almost empty: {{value}}', de: 'Handy-Akku fast leer: {{value}}' },
  requiredFor: [],
}

export const stayStatusFact: FactSpec = {
  key: fact('stay.status'),
  type: 'enum',
  options: ['upcoming', 'in_house', 'checked_out'],
  description: 'Where the reservation stands, taken from the booking: upcoming, in_house (the guest is staying now) or checked_out.',
  source: 'reservation',
  summary: { en: 'Your stay: {{value}}', de: 'Dein Aufenthalt: {{value}}' },
  optionLabels: {
    upcoming: { en: 'still ahead', de: 'steht noch bevor' },
    in_house: { en: 'ongoing', de: 'läuft gerade' },
    checked_out: { en: 'already over', de: 'bereits beendet' },
  },
  requiredFor: [],
}

export const arrivesTodayFact: FactSpec = {
  key: fact('stay.arrives_today'),
  type: 'boolean',
  description: 'true if the reservation the request is about starts today in the time zone of the building, taken from the booking.',
  source: 'reservation',
  summary: { en: 'Arrival today: {{value}}', de: 'Anreise heute: {{value}}' },
  requiredFor: [],
}

export const arrivalTimeFact: FactSpec = {
  key: fact('stay.arrival_time'),
  type: 'text',
  description:
    'Local check-in arrival time (HH:mm, midnight = 00:00). Use the guest’s current expected time, including an approximate ETA or a new ETA after a confirmed delay. Leave unset for a hypothetical delay, a question about permitted hours without an ETA, or an unrelated journey after check-in. If a plan and a contingency are both given, use the planned time.',
  source: 'guest',
  askGuest: { en: 'At about what time will you arrive at the apartment?', de: 'Um wie viel Uhr ungefähr kommst du an der Wohnung an?' },
  summary: { en: 'Arrival at about {{value}}', de: 'Ankunft gegen {{value}}' },
  requiredFor: [],
}

export const lateArrivalFact: FactSpec = {
  key: fact('stay.late_arrival'),
  type: 'boolean',
  description: 'Only the first arrival to start this stay. If the guest has already checked in and later returns from an outing, leave unset even when they are locked out at night. For the first check-in, use their current ETA (approximate counts) or the time they actually reached the property: true after 22:00 including midnight and overnight, false at or before 22:00 in the evening. Leave unset for a possible delay or a question about allowed hours. A contingency does not replace their planned ETA.',
  source: 'guest',
  summary: { en: 'Late arrival: {{value}}', de: 'Späte Anreise: {{value}}' },
  requiredFor: [],
}

export const nightsRemainingFact: FactSpec = {
  key: fact('stay.nights_remaining'),
  type: 'number',
  description: 'Nights of the booking the guest has not spent yet, counted from tonight, taken from the booking.',
  source: 'reservation',
  summary: { en: 'Nights still ahead: {{value}}', de: 'Verbleibende Nächte: {{value}}' },
  requiredFor: [],
}

export const sameDayArrivalFact: FactSpec = {
  key: fact('stay.same_day_arrival'),
  type: 'boolean',
  description: 'true if another guest checks into this apartment on the day in question, taken from the calendar. false if the flat stays empty that day.',
  source: 'reservation',
  summary: { en: 'Next guests arrive the same day: {{value}}', de: 'Nächste Gäste reisen am selben Tag an: {{value}}' },
  requiredFor: [],
}

export const bringingPetFact: FactSpec = {
  key: fact('pets.bringing'),
  type: 'boolean',
  description: 'true if the guest travels with a pet (dog, cat or another animal), as the guest says or the booking shows. Leave unset otherwise.',
  source: 'guest',
  summary: { en: 'Travelling with a pet: {{value}}', de: 'Mit Haustier unterwegs: {{value}}' },
  requiredFor: [],
}

export const lockTypeFact: FactSpec = {
  key: fact('lock.type'),
  type: 'text',
  description: 'Kind of lock on the apartment door from the unit data: smart_lock (code on a keypad) or physical_key.',
  source: 'unit_attribute',
  attributeKey: 'lock.type',
  requiredFor: [],
}

export const lockKeyStorageFact: FactSpec = {
  key: fact('lock.key_storage'),
  type: 'text',
  description: 'Where the key of the apartment door waits for the guest, from the unit data, for example keybox.',
  source: 'unit_attribute',
  attributeKey: 'lock.key_storage',
  requiredFor: [],
}

// ---------------------------------------------------------------------------------------------------
// Work rules used by several part B playbooks
// ---------------------------------------------------------------------------------------------------

/**
 * HOW_WE_WORK #10, steps 3 and 4: one replacement is held before the guest hears anything, in Arbio's
 * order, for the same number of guests and beds.
 */
export function holdReplacementFlat(input: { id: string; when: Condition; reason: LocalizedText }): WorkRule {
  return {
    id: input.id,
    when: input.when,
    team: 'central_ops',
    skill: 'relocation',
    scopeLevel: 'reservation',
    title: {
      en: `Move needed (${input.reason.en}): find and hold ONE replacement for the same number of guests and beds: same building and type first, then same building equal or better, then nearby same category, then anywhere in the city. Hold it before the guest is told; a group is only split if they agree.`,
      de: `Umzug nötig (${input.reason.de ?? input.reason.en}): EINEN Ersatz für dieselbe Personen- und Bettenzahl finden und blocken: zuerst gleiches Haus und gleicher Typ, dann gleiches Haus gleichwertig oder besser, dann in der Nähe gleiche Kategorie, dann irgendwo in der Stadt. Blocken, bevor der Gast etwas erfährt; eine Gruppe nur mit ihrem Einverständnis aufteilen.`,
    },
    guestLabel: { en: 'We check which other apartment we can offer you', de: 'Wir prüfen, welche andere Wohnung wir dir anbieten können' },
    priority: 'high',
    due: { kind: 'asap' },
    needsAccess: false,
    actFirst: false,
    equipment: [],
    blockOnMissingEquipment: false,
    evidence: [],
  }
}

/** HOW_WE_WORK #10, step 6: after a yes the booking moves and both flats' cleanings are put right. */
export function carryOutMove(input: { id: string; when: Condition }): WorkRule {
  return {
    id: input.id,
    when: input.when,
    team: 'central_ops',
    skill: 'relocation',
    scopeLevel: 'reservation',
    title: {
      en: 'Guest agreed to move: move the booking, send the new check-in details BY HAND (a booking moved by hand can stop the automatic messages), fix the cleanings of both flats, block the empty flat and tell Property Management.',
      de: 'Gast ist mit dem Umzug einverstanden: Buchung umbuchen, neue Check-in-Infos VON HAND schicken (eine von Hand umgebuchte Buchung kann die automatischen Nachrichten stoppen), Reinigungen beider Wohnungen anpassen, leere Wohnung blocken und Property Management informieren.',
    },
    guestLabel: { en: 'We move your booking and send you the new arrival details', de: 'Wir buchen dich um und schicken dir die neuen Anreise-Infos' },
    priority: 'high',
    due: { kind: 'asap' },
    needsAccess: false,
    actFirst: false,
    equipment: [],
    blockOnMissingEquipment: false,
    evidence: [],
  }
}

/** Stay support remains owned even when the guest declines a move without requesting any money. */
export function unavailableStayWork(input: { id: string; when: Condition; reason: LocalizedText }): WorkRule[] {
  const support: WorkRule = {
    id: input.id + '_stay_support',
    when: input.when,
    team: 'guest_experience',
    scopeLevel: 'reservation',
    title: {
      en: `${input.reason.en}. Contact the guest, confirm where they can stay and agree what to do with their booking.`,
      de: `${input.reason.de ?? input.reason.en}. Gast kontaktieren, Unterkunft klären und die nächsten Schritte für die Buchung vereinbaren.`,
    },
    guestLabel: { en: 'Our guest experience team takes care of your booking personally', de: 'Unser Guest-Experience-Team kümmert sich persönlich um deine Buchung' },
    priority: 'high',
    due: { kind: 'within_hours', hours: 2 },
    needsAccess: false,
    actFirst: false,
    blockOnMissingEquipment: false,
    equipment: [],
    evidence: [],
  }
  return [support, {
    ...support,
    id: input.id,
    skill: 'refunds',
    title: {
      en: 'Review the guest’s refund request for unused nights. Confirm any cancellation with the guest and check the booking channel and the applicable approval before processing it.',
      de: 'Erstattungswunsch für ungenutzte Nächte prüfen. Eine Stornierung mit dem Gast abstimmen und vor der Bearbeitung Buchungskanal und Freigabe prüfen.',
    },
    guestLabel: { en: 'We review your request for the unused nights', de: 'Wir prüfen deinen Erstattungswunsch für die ungenutzten Nächte' },
  }]
}
