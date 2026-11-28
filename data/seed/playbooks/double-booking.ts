import type { Playbook } from '@core/contracts'
import {
  acceptsMoveFact,
  allOf,
  anyOf,
  unavailableStayWork,
  carryOutMove,
  fact,
  freeCancellationFact,
  holdReplacementFlat,
  is,
  NEVER_SAY_STAY,
  nightsRemainingFact,
  not,
  smallChildFact,
  unknown,
} from './stay-facts'

/**
 * Two bookings for the same flat at the same time (HOW_WE_WORK #10, situation S08). Mostly opened by the
 * proactive layer before any guest notices.
 *
 * It only counts when both guests paid. Central Ops checks whether a move is really needed, then holds ONE
 * replacement before anyone says anything to the guest, in Arbio's order. The guest gets that one option,
 * an honest apology and any downgrade said clearly. Yes: the booking moves and the new instructions go out
 * by hand. Guest Experience takes over a declined or unavailable move and reviews requested compensation. The case closes only when the guest confirms; no
 * answer is not a yes. Cancelling within 48 hours of arrival is punished by the platforms.
 */

const BOTH_PAID = fact('double_booking.both_paid')
const MOVE_NEEDED = fact('double_booking.move_needed')
const HELD = fact('double_booking.replacement_held')
const FOUND = fact('double_booking.replacement_found')
const DOWNGRADE = fact('double_booking.downgrade')
const ON_SITE = fact('double_booking.guest_on_site')
const ACCEPTS = fact('guest.accepts_move')
const FOUND_AHEAD = fact('double_booking.found_ahead')

/**
 * Found in the calendar before anyone arrived (the proactive layer, S08): one guest has to move for the nights
 * that overlap, so the replacement is held right away, unless Central Ops says no move is needed.
 */
const foundAheadNeedsMove = allOf(is(FOUND_AHEAD, true), not(is(MOVE_NEEDED, false)))

const moveDeclinedOrImpossible = anyOf(allOf(is(HELD, true), is(ACCEPTS, false)), is(FOUND, false))

export const doubleBookingPlaybook: Playbook = {
  id: 'double_booking',
  version: 1,
  category: 'double_booking',
  title: { en: 'Apartment booked twice', de: 'Wohnung doppelt gebucht' },
  description:
    'Two paid bookings overlap in the same apartment, found in the calendar before arrival, or the guest arrives and finds the apartment occupied by someone else or full of other people’s things.',
  examples: [
    'We are in the apartment and there are other people’s things everywhere. Someone is living here!',
    'There is already someone staying in our apartment.',
    'Another guest says he booked the same apartment for tonight.',
    'Two paid bookings for the same flat on the same dates.',
    'In unserer Wohnung wohnt schon jemand.',
    'Die Wohnung ist doppelt gebucht.',
    'C’è già qualcuno nel nostro appartamento.',
    'Hay otras personas viviendo en nuestro apartamento.',
    'Quelqu’un occupe déjà notre appartement.',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: BOTH_PAID,
      type: 'boolean',
      description: 'From the bookings: true if both overlapping bookings are confirmed and paid; false if one of them is not.',
      source: 'reservation',
      summary: { en: 'Both bookings paid: {{value}}', de: 'Beide Buchungen bezahlt: {{value}}' },
      requiredFor: [],
    },
    {
      key: MOVE_NEEDED,
      type: 'boolean',
      description: 'Stated by Central Ops: true if this guest has to move to another flat; false if the overlap can be solved otherwise.',
      source: 'reservation',
      summary: { en: 'A move is needed: {{value}}', de: 'Ein Umzug ist nötig: {{value}}' },
      requiredFor: [],
    },
    {
      key: FOUND,
      type: 'boolean',
      description: 'Stated by Central Ops: false if no replacement for the same guests and beds exists anywhere in the city; true if one exists.',
      source: 'reservation',
      summary: { en: 'Another apartment found: {{value}}', de: 'Andere Wohnung gefunden: {{value}}' },
      requiredFor: [],
    },
    {
      key: HELD,
      type: 'boolean',
      description: 'Stated by Central Ops: true once one replacement is held for this guest.',
      source: 'reservation',
      summary: { en: 'Replacement held for you: {{value}}', de: 'Ersatzwohnung für dich reserviert: {{value}}' },
      requiredFor: [],
    },
    {
      key: DOWNGRADE,
      type: 'boolean',
      description: 'Stated by Central Ops: true if the replacement is smaller or simpler than the flat that was booked.',
      source: 'reservation',
      summary: { en: 'The other apartment is smaller or simpler: {{value}}', de: 'Die andere Wohnung ist kleiner oder einfacher: {{value}}' },
      requiredFor: [],
    },
    {
      key: ON_SITE,
      type: 'boolean',
      description: 'true if the guest is at or inside the apartment and finds it occupied or full of someone else’s things.',
      source: 'guest',
      summary: { en: 'You are at the apartment now: {{value}}', de: 'Du bist jetzt an der Wohnung: {{value}}' },
      requiredFor: [],
    },
    {
      key: FOUND_AHEAD,
      type: 'boolean',
      description: 'From the calendar: true if the overlap was found before the guests arrived, by the system and not by a guest.',
      source: 'reservation',
      requiredFor: [],
    },
    acceptsMoveFact,
    freeCancellationFact,
    nightsRemainingFact,
    smallChildFact,
  ],

  selfHelp: [],
  evidence: [],

  work: [
    {
      id: 'verify_overlap',
      // Closes once Central Ops has said whether this guest has to move.
      when: unknown(MOVE_NEEDED),
      team: 'central_ops',
      skill: 'calendar',
      scopeLevel: 'reservation',
      title: {
        en: 'Overlapping bookings in one flat: check that both are paid (only then it counts), which booking stays, and whether a move is really needed (fixable within 1 to 3 hours and the flat usable: the guest stays).',
        de: 'Überschneidende Buchungen in einer Wohnung: prüfen, ob beide bezahlt sind (nur dann zählt es), welche Buchung bleibt und ob ein Umzug wirklich nötig ist (in 1 bis 3 Stunden lösbar und Wohnung nutzbar: der Gast bleibt).',
      },
      guestLabel: { en: 'We are checking your booking', de: 'Wir prüfen deine Buchung' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 2 },
      needsAccess: false,
      actFirst: false,
      equipment: ['occupancy.max', 'layout.beds'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    holdReplacementFlat({
      id: 'hold_replacement',
      when: allOf(is(BOTH_PAID, true), anyOf(is(MOVE_NEEDED, true), foundAheadNeedsMove)),
      reason: { en: 'double booking, both paid', de: 'Doppelbuchung, beide bezahlt' },
    }),
    {
      id: 'offer_the_move',
      when: allOf(is(HELD, true), not(is(ACCEPTS, true)), not(is(ACCEPTS, false))),
      team: 'guest_comms',
      skill: 'relocation',
      scopeLevel: 'reservation',
      title: {
        en: 'Replacement held: offer the guest that ONE option with an honest apology, say any downgrade clearly, ask whether they are happy to move. No answer is not a yes: follow up.',
        de: 'Ersatz reserviert: dem Gast diese EINE Option mit einer ehrlichen Entschuldigung anbieten, eine Herabstufung klar benennen, fragen, ob er mit dem Umzug einverstanden ist. Keine Antwort ist kein Ja: nachfassen.',
      },
      guestLabel: { en: 'We offer you another apartment', de: 'Wir bieten dir eine andere Wohnung an' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 2 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    carryOutMove({ id: 'carry_out_move', when: allOf(is(HELD, true), is(ACCEPTS, true)) }),
    ...unavailableStayWork({
      id: 'cancel_and_refund',
      when: moveDeclinedOrImpossible,
      reason: { en: 'Double booking: the guest declined the move or no replacement fits', de: 'Doppelbuchung: Gast lehnt den Umzug ab oder kein Ersatz passt' },
    }),
    {
      id: 'guest_finds_flat_occupied',
      when: is(ON_SITE, true),
      team: 'local_ops',
      skill: 'on_call',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest is at the flat and finds it occupied: find a bed for tonight NOW (any held or free flat, else a hotel with approval) and stay in contact until they have one. Nobody enters an occupied flat.',
        de: 'Gast steht an der Wohnung und findet sie belegt: JETZT ein Bett für heute Nacht finden (jede reservierte oder freie Wohnung, sonst Hotel mit Freigabe) und in Kontakt bleiben, bis er eines hat. Niemand betritt eine bewohnte Wohnung.',
      },
      guestLabel: { en: 'Our team on call finds you a place for tonight', de: 'Unser Bereitschaftsteam findet für dich eine Unterkunft für heute Nacht' },
      priority: 'emergency',
      due: { kind: 'asap' },
      needsAccess: false,
      actFirst: true,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
  ],

  compensation: [
    {
      id: 'refund_move_declined',
      when: moveDeclinedOrImpossible,
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 100, nightsFact: fact('stay.nights_remaining') },
      offer: 'on_request',
    },
    {
      id: 'downgrade_discount',
      when: allOf(is(ACCEPTS, true), is(DOWNGRADE, true)),
      kind: 'discount',
      basis: { type: 'percent_of_nightly_rate', percent: 20, nightsFact: fact('stay.nights_remaining') },
      offer: 'on_request',
    },
  ],

  systemActions: [],

  media: { purpose: 'general', request: 'never', offerLiveSessionWhenUnclear: false },

  guestMessaging: {
    neverSay: [
      ...NEVER_SAY_STAY,
      'anything about a double booking before a replacement is held, except that we are checking the booking',
      'more than one option, or an option that is not held',
      'the other guest’s name, booking or platform',
      'that the move is done before the guest has said yes',
    ],
    tone: 'honest and apologetic; say plainly what changes for the guest',
  },

  handoverWhen: [is(ON_SITE, true), is(fact('guest.wants_free_cancellation'), true), is(FOUND, false)],
}
