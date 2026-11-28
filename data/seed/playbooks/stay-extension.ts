import type { Playbook } from '@core/contracts'
import { allOf, anyOf, fact, is, known, NEVER_SAY_STAY, stayStatusFact, unknown } from './stay-facts'

/**
 * The guest wants to stay longer (HOW_WE_WORK #3, situation S07).
 *
 * Central Ops checks availability the same day. Free: the extension is accepted on the booking platform,
 * or booked by hand with the old departure cleaning removed from the plan (otherwise a cleaner turns up in
 * the middle of the stay). Taken: one alternative for the same guests, with a desk and stable internet for
 * someone who works from the flat. An invoice to a company goes to FinOps. A different price is a decision,
 * never a promise in the chat.
 */

const UNTIL = fact('stay_extension.until')
const AVAILABLE = fact('stay_extension.same_unit_available')
const ALTERNATIVE_OK = fact('stay_extension.alternative_accepted')
const WORKS = fact('guest.works_from_flat')
const COMPANY = fact('stay_extension.invoice_to_company')
const SAME_PRICE = fact('stay_extension.asks_same_price')
const CHANNEL = fact('reservation.channel')

const extensionAgreed = anyOf(is(AVAILABLE, true), is(ALTERNATIVE_OK, true))

export const stayExtensionPlaybook: Playbook = {
  id: 'stay_extension',
  version: 1,
  category: 'stay_extension',
  title: { en: 'Staying longer', de: 'Aufenthalt verlängern' },
  description:
    'The guest wants to extend the stay by one or more nights, in the same apartment or another one, possibly with the invoice to a company or a question about the price of the extra nights.',
  examples: [
    'Could I stay one more week, until Monday 7 December? Same apartment would be ideal.',
    'My project got extended. Can I extend my stay?',
    'If it has to be another apartment: I need a proper desk and a stable internet connection.',
    'Could the price per night stay the same as now?',
    'Is the apartment free for two more nights?',
    'We would like to extend our booking by one night.',
    'Können wir unseren Aufenthalt um zwei Nächte verlängern?',
    'Ist die Wohnung noch eine Woche länger frei?',
    'Possiamo prolungare il soggiorno di una notte?',
    '¿Podemos quedarnos dos noches más?',
    'Est-ce possible de prolonger notre séjour ?',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: UNTIL,
      type: 'text',
      description: 'Date until which the guest wants to stay, as YYYY-MM-DD (the new departure day).',
      source: 'guest',
      askGuest: { en: 'Until which day would you like to stay?', de: 'Bis zu welchem Tag möchten Sie bleiben?' },
      summary: { en: 'New departure day: {{value}}', de: 'Neuer Abreisetag: {{value}}' },
      requiredFor: ['plan'],
    },
    {
      key: AVAILABLE,
      type: 'boolean',
      description: 'Stated by Central Ops after checking the calendar: true if the same apartment is free for all extra nights; false if not.',
      source: 'reservation',
      summary: { en: 'Your apartment is free for these nights: {{value}}', de: 'Ihre Wohnung ist für diese Nächte frei: {{value}}' },
      requiredFor: [],
    },
    {
      key: ALTERNATIVE_OK,
      type: 'boolean',
      description: 'true if the guest says yes to the alternative apartment offered for the extra nights; false if no. No answer leaves it unset.',
      source: 'guest',
      summary: { en: 'Happy with the other apartment: {{value}}', de: 'Einverstanden mit der anderen Wohnung: {{value}}' },
      requiredFor: [],
    },
    {
      key: WORKS,
      type: 'boolean',
      description: 'true if the guest works from the apartment and needs a desk and a stable internet connection (calls, remote work).',
      source: 'guest',
      summary: { en: 'Needs a desk and stable internet: {{value}}', de: 'Braucht Schreibtisch und stabiles Internet: {{value}}' },
      requiredFor: [],
    },
    {
      key: COMPANY,
      type: 'boolean',
      description: 'true if the guest wants the invoice for the extension addressed to their company. Do not copy the company name into the fact.',
      source: 'guest',
      summary: { en: 'Invoice to your company: {{value}}', de: 'Rechnung an Ihre Firma: {{value}}' },
      requiredFor: [],
    },
    {
      key: SAME_PRICE,
      type: 'boolean',
      description: 'true if the guest asks to keep the current nightly price or asks for a better price for the extra nights.',
      source: 'guest',
      summary: { en: 'Asks about the price of the extra nights: {{value}}', de: 'Fragt nach dem Preis der zusätzlichen Nächte: {{value}}' },
      requiredFor: [],
    },
    {
      key: CHANNEL,
      type: 'enum',
      options: ['booking', 'airbnb', 'expedia', 'vrbo', 'direct', 'other'],
      description: 'The platform the current stay was booked on, taken from the booking.',
      source: 'reservation',
      summary: { en: 'Booked via: {{value}}', de: 'Gebucht über: {{value}}' },
      optionLabels: {
        booking: { en: 'Booking.com', de: 'Booking.com' },
        airbnb: { en: 'Airbnb', de: 'Airbnb' },
        expedia: { en: 'Expedia', de: 'Expedia' },
        vrbo: { en: 'Vrbo', de: 'Vrbo' },
        direct: { en: 'directly with us', de: 'direkt bei uns' },
        other: { en: 'another channel', de: 'einen anderen Kanal' },
      },
      requiredFor: [],
    },
    stayStatusFact,
  ],

  selfHelp: [],
  evidence: [],

  work: [
    {
      id: 'check_availability',
      when: allOf(known(UNTIL), unknown(AVAILABLE)),
      team: 'central_ops',
      skill: 'calendar',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest asks to extend until the stated day – check today whether the same flat is free. If taken, find ONE alternative for the same guests (desk and stable internet if they work from the flat). Vienna: more than 30 nights in total needs a contract addendum.',
        de: 'Gast möchte bis zum angegebenen Tag verlängern – heute prüfen, ob dieselbe Wohnung frei ist. Wenn belegt, EINE Alternative für dieselbe Personenzahl finden (Schreibtisch und stabiles Internet, wenn der Gast von dort arbeitet). Wien: mehr als 30 Nächte insgesamt brauchen einen Vertragszusatz.',
      },
      guestLabel: {
        en: 'We check today whether your apartment is free for the extra nights',
        de: 'Wir prüfen heute, ob Ihre Wohnung für die zusätzlichen Nächte frei ist',
      },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 6 },
      needsAccess: false,
      actFirst: false,
      equipment: ['stay.max_nights', 'listing.type'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'book_extension',
      when: is(AVAILABLE, true),
      team: 'central_ops',
      skill: 'calendar',
      scopeLevel: 'reservation',
      title: {
        en: 'Same flat is free – accept the extension on the booking platform; if that does not work (or it is a direct booking), make the new booking by hand and REMOVE the departure cleaning of the original booking from the plan.',
        de: 'Dieselbe Wohnung ist frei – Verlängerung auf der Buchungsplattform annehmen; wenn das nicht geht (oder bei Direktbuchung), neue Buchung von Hand anlegen und die Abreisereinigung der ursprünglichen Buchung aus dem Plan ENTFERNEN.',
      },
      guestLabel: { en: 'We extend your booking', de: 'Wir verlängern Ihre Buchung' },
      priority: 'normal',
      due: { kind: 'before_checkout' },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'cancel_old_departure_cleaning',
      when: is(AVAILABLE, true),
      team: 'cleaning',
      skill: 'cleaning_plan',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest stays longer in the same flat – the departure cleaning on the old departure day is cancelled; plan it for the new departure day.',
        de: 'Gast bleibt länger in derselben Wohnung – die Abreisereinigung am alten Abreisetag entfällt; für den neuen Abreisetag einplanen.',
      },
      guestLabel: { en: 'The cleaning moves to your new departure day', de: 'Die Reinigung wird auf Ihren neuen Abreisetag verschoben' },
      priority: 'normal',
      due: { kind: 'before_checkout' },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      // check_availability closes once Central Ops says the flat is taken; the alternative is its own job.
      id: 'find_alternative',
      when: allOf(is(AVAILABLE, false), unknown(ALTERNATIVE_OK)),
      team: 'central_ops',
      skill: 'relocation',
      scopeLevel: 'reservation',
      title: {
        en: 'Same flat is taken for the extra nights – find and hold ONE alternative for the same number of guests (a proper desk and stable internet if the guest works from the flat) and tell Guest Communication, so the guest gets the offer today.',
        de: 'Dieselbe Wohnung ist für die zusätzlichen Nächte belegt – EINE Alternative für dieselbe Personenzahl finden und blocken (richtiger Schreibtisch und stabiles Internet, wenn der Gast von dort arbeitet) und Guest Communication informieren, damit der Gast das Angebot heute bekommt.',
      },
      guestLabel: {
        en: 'We look for another apartment for your extra nights and tell you today',
        de: 'Wir suchen eine andere Wohnung für Ihre zusätzlichen Nächte und sagen Ihnen heute Bescheid',
      },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 6 },
      needsAccess: false,
      actFirst: false,
      equipment: ['occupancy.max'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'book_alternative',
      when: allOf(is(AVAILABLE, false), is(ALTERNATIVE_OK, true)),
      team: 'central_ops',
      skill: 'relocation',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest accepted the alternative flat for the extra nights – book it, send the new check-in details BY HAND, and plan the move day (departure cleaning of the current flat, arrival in the new one).',
        de: 'Gast hat die Alternative für die zusätzlichen Nächte angenommen – buchen, neue Check-in-Infos VON HAND schicken und den Umzugstag planen (Abreisereinigung der jetzigen Wohnung, Anreise in der neuen).',
      },
      guestLabel: { en: 'We book the other apartment and send you the new arrival details', de: 'Wir buchen die andere Wohnung und schicken Ihnen die neuen Anreise-Infos' },
      priority: 'normal',
      due: { kind: 'before_checkout' },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'price_question',
      when: allOf(is(SAME_PRICE, true), known(UNTIL)),
      team: 'central_ops',
      skill: 'pricing',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest asks to keep the current nightly price for the extension – decide the price and tell Guest Communication; the guest needs an answer for their approval today.',
        de: 'Gast möchte für die Verlängerung den bisherigen Preis pro Nacht behalten – Preis entscheiden und Guest Communication mitteilen; der Gast braucht heute eine Antwort für seine Freigabe.',
      },
      guestLabel: { en: 'We check the price for your extra nights', de: 'Wir klären den Preis für Ihre zusätzlichen Nächte' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 6 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'invoice_extension_to_company',
      when: allOf(is(COMPANY, true), extensionAgreed),
      team: 'finance',
      skill: 'invoicing',
      scopeLevel: 'reservation',
      title: {
        en: 'Invoice the extension to the guest’s company, with the same billing details as the current booking.',
        de: 'Verlängerung an die Firma des Gastes fakturieren, mit denselben Rechnungsdaten wie die aktuelle Buchung.',
      },
      guestLabel: { en: 'The invoice goes to your company again', de: 'Die Rechnung geht wieder an Ihre Firma' },
      priority: 'low',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
  ],

  compensation: [],
  systemActions: [],

  media: { purpose: 'general', request: 'never', offerLiveSessionWhenUnclear: false },

  guestMessaging: {
    neverSay: [
      ...NEVER_SAY_STAY,
      'that the apartment is free before Central Ops has checked the calendar',
      'a nightly price, a discount or "the same price" before Central Ops has decided',
      'which other guests booked the apartment or when',
    ],
    tone: 'professional and quick; business guests need a firm answer the same day',
  },

  handoverWhen: [],
}
