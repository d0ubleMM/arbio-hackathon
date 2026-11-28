import type { Condition, Playbook } from '@core/contracts'
import { allOf, anyOf, fact, is, NEVER_SAY_STAY, not, unknown } from './stay-facts'

/**
 * Parking (HOW_WE_WORK #4, situations S05 and S14).
 *
 * A booking request: Guest Communication checks the parking calendar, holds a free space with the
 * reservation number and sends a payment link; only after the payment does the hold become a booking and
 * the guest see how to get in, otherwise people park without paying. Full: the nearest other garage.
 * At the garage: the remote control waits in the flat (Kanalblick: kitchen drawer), so a guest outside
 * with the car parks briefly, fetches it and comes back. A booked space that could not be used is a
 * refund of the parking fee, decided by Guest Communication within its limits.
 */

const TOPIC = fact('parking.topic')
const BOOKED = fact('parking.booked')
const FREE = fact('parking.space_free')
const PAID = fact('parking.paid')
const UNUSED = fact('parking.could_not_use')
const SPACES = fact('parking.spaces')

const wantsSpace: Condition = is(TOPIC, 'book_space')
const flatHasSpace: Condition = { fact: SPACES, op: 'gte', value: 1 }

export const parkingPlaybook: Playbook = {
  id: 'parking',
  version: 1,
  category: 'parking',
  title: { en: 'Parking', de: 'Parken' },
  description:
    'Anything about parking a car: booking the garage space, getting into the garage (gate, remote control), where to park nearby, or the parking fee of a space that could not be used.',
  examples: [
    'We are at the garage. Where is the remote? We are outside with the car.',
    'The message says the remote is in the kitchen drawer, but we are outside with the car.',
    'Can we book the garage space? We come by car.',
    'Is there a parking place near the apartment for our rental car?',
    'We never used the garage because of the remote. Can we get the parking money back?',
    'The garage gate does not open.',
    'Wo können wir das Auto parken?',
    'Können wir einen Garagenplatz buchen?',
    'Das Garagentor geht nicht auf, wo ist die Fernbedienung?',
    'C’è un parcheggio vicino per la nostra auto a noleggio?',
    '¿Dónde podemos aparcar el coche? ¿Hay garaje?',
    'Où peut-on garer la voiture ?',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: TOPIC,
      type: 'enum',
      options: ['book_space', 'garage_access', 'nearby_parking'],
      description:
        'What the guest needs. book_space: wants to book or asks for a parking space or the garage. garage_access: has a parking booking and cannot get in (gate, remote control, where to enter). nearby_parking: asks where to park near the apartment, public parking or a garage nearby.',
      source: 'guest',
      askGuest: {
        en: 'Would you like to book a parking space, or do you need help getting into the garage?',
        de: 'Möchten Sie einen Parkplatz buchen, oder brauchen Sie Hilfe, um in die Garage zu kommen?',
      },
      summary: { en: 'Parking: {{value}}', de: 'Parken: {{value}}' },
      optionLabels: {
        book_space: { en: 'book a parking space', de: 'Parkplatz buchen' },
        garage_access: { en: 'getting into the garage', de: 'in die Garage kommen' },
        nearby_parking: { en: 'parking nearby', de: 'Parken in der Nähe' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    {
      key: BOOKED,
      type: 'boolean',
      description: 'true if this stay has a paid parking booking, taken from the booking and its fees.',
      source: 'reservation',
      summary: { en: 'Parking booked: {{value}}', de: 'Parkplatz gebucht: {{value}}' },
      requiredFor: [],
    },
    {
      key: FREE,
      type: 'boolean',
      description: 'Stated by the back office after looking at the parking calendar: true if a space is free for the guest’s dates; false if it is full.',
      source: 'reservation',
      summary: { en: 'A space is free for your dates: {{value}}', de: 'Für Ihre Daten ist ein Platz frei: {{value}}' },
      requiredFor: [],
    },
    {
      key: PAID,
      type: 'boolean',
      description: 'true once the payment for the held parking space has arrived, from the payment system.',
      source: 'reservation',
      summary: { en: 'Parking paid: {{value}}', de: 'Parkplatz bezahlt: {{value}}' },
      requiredFor: [],
    },
    {
      key: UNUSED,
      type: 'boolean',
      description: 'true if the guest paid for parking but could not use it (for example could not get into the garage and parked on the street).',
      source: 'guest',
      summary: { en: 'Booked parking could not be used: {{value}}', de: 'Gebuchter Parkplatz konnte nicht genutzt werden: {{value}}' },
      requiredFor: [],
    },
    {
      key: SPACES,
      type: 'number',
      description: 'Number of parking spaces that belong to the apartment, from the unit data.',
      source: 'unit_attribute',
      attributeKey: 'parking.spaces',
      requiredFor: [],
    },
  ],

  selfHelp: [
    {
      id: 'fetch_garage_remote',
      // Access instructions only for a paid booking (HOW_WE_WORK #4: otherwise people park without paying).
      when: allOf(is(TOPIC, 'garage_access'), is(BOOKED, true)),
      instruction: {
        en: 'The remote for the garage stays inside the apartment. Please stop briefly in front of the house, go up and take it: {{unit.equipment.garage_remote.location}}. Then drive in: {{unit.parking.instructions}} In cold weather the gate can react slowly: press the button two or three times and wait about ten seconds.',
        de: 'Die Fernbedienung der Garage bleibt in der Wohnung. Bitte halten Sie kurz vor dem Haus, gehen Sie hoch und holen Sie sie: {{unit.equipment.garage_remote.location}}. Dann fahren Sie hinein: {{unit.parking.instructions}} Bei Kälte reagiert das Tor manchmal langsam: Drücken Sie die Taste zwei- oder dreimal und warten Sie etwa zehn Sekunden.',
      },
      requiresAttributes: ['equipment.garage_remote.location', 'parking.instructions'],
      successCheck: { en: 'The garage gate opens.', de: 'Das Garagentor geht auf.' },
      maxAttempts: 1,
      liveCoachable: true,
    },
    {
      id: 'nearby_parking',
      when: anyOf(is(TOPIC, 'nearby_parking'), allOf(wantsSpace, is(FREE, false)), allOf(wantsSpace, not(flatHasSpace))),
      instruction: {
        en: 'Close to the apartment you can park here: {{unit.parking.nearby}}',
        de: 'In der Nähe der Wohnung können Sie hier parken: {{unit.parking.nearby}}',
      },
      requiresAttributes: ['parking.nearby'],
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [],

  work: [
    {
      id: 'check_parking_calendar',
      when: allOf(wantsSpace, flatHasSpace, unknown(FREE)),
      team: 'guest_comms',
      skill: 'parking',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest asks for a parking space – check the parking calendar for the stay. Free: hold it with the reservation number and send a payment link. Full: tell the guest today and recommend the nearest other garage.',
        de: 'Gast fragt nach einem Parkplatz – Parkkalender für den Aufenthalt prüfen. Frei: mit der Reservierungsnummer blocken und Zahlungslink schicken. Belegt: dem Gast heute Bescheid geben und die nächste andere Garage empfehlen.',
      },
      guestLabel: { en: 'We check whether a parking space is free for your dates', de: 'Wir prüfen, ob für Ihre Daten ein Parkplatz frei ist' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 8 },
      needsAccess: false,
      actFirst: false,
      equipment: ['parking.spaces', 'parking.included'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'hold_space_payment_link',
      when: allOf(wantsSpace, is(FREE, true), not(is(PAID, true))),
      team: 'guest_comms',
      skill: 'parking',
      scopeLevel: 'reservation',
      title: {
        en: 'Parking space free – hold it with the reservation number and send the payment link. Do NOT send access instructions before the payment. No payment: one reminder, then release the hold.',
        de: 'Parkplatz frei – mit der Reservierungsnummer blocken und Zahlungslink schicken. KEINE Zufahrtsinfos vor der Zahlung. Keine Zahlung: eine Erinnerung, dann Blockierung aufheben.',
      },
      guestLabel: {
        en: 'We hold a parking space for you and send you a payment link',
        de: 'Wir halten einen Parkplatz für Sie frei und schicken Ihnen einen Zahlungslink',
      },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 8 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'confirm_parking_after_payment',
      when: allOf(wantsSpace, is(PAID, true)),
      team: 'guest_comms',
      skill: 'parking',
      scopeLevel: 'reservation',
      title: {
        en: 'Parking payment arrived – turn the hold into a booking, then send the garage access instructions.',
        de: 'Parkzahlung eingegangen – Blockierung in eine Buchung umwandeln, dann die Zufahrtsinfos zur Garage schicken.',
      },
      guestLabel: { en: 'Your parking space is booked; you get the directions to it', de: 'Ihr Parkplatz ist gebucht; Sie bekommen die Zufahrtsinfos' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 8 },
      needsAccess: false,
      actFirst: false,
      equipment: ['parking.instructions'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      // S05: the guests stand outside with the car. If the booking data says nothing about parking, a person
      // checks now instead of the guests getting no answer at all.
      id: 'garage_access_unverified',
      when: allOf(is(TOPIC, 'garage_access'), unknown(BOOKED)),
      team: 'guest_comms',
      skill: 'parking',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest is at the garage and asks how to get in, but the booking shows no parking – check whether parking is booked and paid. Paid: tell the guest how to get in (the remote may be inside the flat). Not paid: hold a space and send the payment link first.',
        de: 'Gast steht an der Garage und fragt, wie er hineinkommt, aber in der Buchung ist kein Parken zu sehen – prüfen, ob Parken gebucht und bezahlt ist. Bezahlt: dem Gast sagen, wie er hineinkommt (die Fernbedienung kann in der Wohnung liegen). Nicht bezahlt: zuerst Platz blocken und Zahlungslink schicken.',
      },
      guestLabel: { en: 'We check your parking booking right now', de: 'Wir prüfen Ihre Parkplatzbuchung sofort' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 1 },
      needsAccess: false,
      actFirst: false,
      equipment: ['parking.spaces', 'parking.description'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'refund_unused_parking',
      when: allOf(is(UNUSED, true), is(BOOKED, true)),
      team: 'guest_comms',
      skill: 'compensation',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest booked parking but could not use it (could not get into the garage) – check what happened and refund the parking fee for the unused nights within the limits; above them Guest Experience approves.',
        de: 'Gast hat Parken gebucht, konnte es aber nicht nutzen (kam nicht in die Garage) – prüfen, was passiert ist, und die Parkgebühr für die ungenutzten Nächte im Rahmen der Grenzen erstatten; darüber gibt Guest Experience frei.',
      },
      guestLabel: { en: 'We look at the parking fee for you', de: 'Wir kümmern uns um die Parkgebühr' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
  ],

  compensation: [],

  systemActions: [
    {
      id: 'send_parking_directions',
      when: allOf(is(TOPIC, 'garage_access'), is(BOOKED, true)),
      action: 'send_unit_info',
      confirmation: {
        en: 'I have sent you the directions to your parking space and how to get into the garage.',
        de: 'Ich habe Ihnen die Wegbeschreibung zu Ihrem Parkplatz geschickt und wie Sie in die Garage kommen.',
      },
    },
  ],

  media: { purpose: 'general', request: 'never', offerLiveSessionWhenUnclear: false },

  guestMessaging: {
    neverSay: [
      ...NEVER_SAY_STAY,
      'how to get into the garage before the parking is paid',
      'that a space is free before the parking calendar was checked',
      'a refund of the parking fee before it was decided',
    ],
    tone: 'practical; the guest may be sitting in the car',
  },

  handoverWhen: [],
}
