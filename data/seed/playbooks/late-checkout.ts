import type { FactSpec, Playbook } from '@core/contracts'
import { allOf, anyOf, fact, is, known, NEVER_SAY_STAY, sameDayArrivalFact, smallChildFact, unknown } from './stay-facts'

/**
 * The guest asks to check out later (HOW_WE_WORK #1, situation S06).
 *
 * Nothing is promised before the cleaning partner has said the cleaning can move: the check-out time and
 * the cleaning time move together, or the cleaner arrives while the guest is still there. One or two hours
 * the system grants itself once the cleaning partner agreed and the gap to the next check-in is large
 * enough. Into the afternoon only works without a new arrival that day: then the day is blocked, the
 * cleaning moved and the guest pays by payment link. The guest gets an answer the same day, also a no.
 */

const REQUESTED = fact('late_checkout.requested_time')
const EXTENT = fact('late_checkout.extent')
const CLEANING_OK = fact('late_checkout.cleaning_ok')
const SAME_DAY_ARRIVAL = fact('stay.same_day_arrival')
/** Set by the proactive layer: a later check-out stands, but the cleaning job still starts before it (S05, S06). */
const TOO_EARLY = fact('late_checkout.cleaning_too_early')

/** The flat's own check-out time: 10:00 in the Vienna flats, 11:00 in Berlin. "Two hours later" counts from it. */
const checkoutTimeFact: FactSpec = {
  key: fact('checkout.time'),
  type: 'text',
  description: 'Regular check-out time of this apartment from the unit data (HH:mm), for example 10:00 or 11:00.',
  source: 'unit_attribute',
  attributeKey: 'checkout.time',
  requiredFor: [],
}

/** Hours between the later check-out and the next check-in that the departure cleaning needs, with a buffer. */
const MIN_GAP_HOURS = 4

export const lateCheckoutPlaybook: Playbook = {
  id: 'late_checkout',
  version: 1,
  category: 'late_checkout',
  title: { en: 'Later check-out', de: 'Späterer Check-out' },
  description:
    'The guest asks to leave the apartment later than the regular check-out time on the departure day, for example because a train or flight leaves in the afternoon.',
  examples: [
    'Können wir bitte bis 13 Uhr bleiben? Unser Zug geht erst um 14:30.',
    'Können wir nun bis 13 Uhr bleiben oder nicht? Wir müssen packen.',
    'Können wir morgen bis 12:30 auschecken? Unser Zug fährt erst um 14 Uhr.',
    'Ist ein später Check-out möglich?',
    'Could we check out a bit later, around 1 pm?',
    'Is a late checkout possible tomorrow? Our flight is in the evening.',
    'Can we stay in the apartment until 2pm on our last day?',
    'Possiamo fare il check-out più tardi?',
    '¿Podemos salir más tarde el último día?',
    'Est-ce qu’on peut partir plus tard le jour du départ ?',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: REQUESTED,
      type: 'text',
      description: 'Local time (HH:mm, 24 hours) until which the guest wants to stay on the departure day.',
      source: 'guest',
      askGuest: { en: 'Until what time would you like to stay?', de: 'Bis wann möchten Sie gern bleiben?' },
      summary: { en: 'Check-out at {{value}} instead of the regular time', de: 'Check-out um {{value}} Uhr statt zur regulären Zeit' },
      requiredFor: ['plan'],
    },
    {
      key: EXTENT,
      type: 'enum',
      options: ['within_two_hours', 'afternoon'],
      description:
        'How far past the regular check-out time of THIS apartment (fact checkout.time: 10:00 in Vienna, 11:00 in Berlin) the guest wants to stay. within_two_hours: at most two hours after that time (13:00 is three hours after 10:00, so not within two hours there). afternoon: later than that. Leave unset if the check-out time of the apartment is not known.',
      source: 'guest',
      summary: { en: 'How much later: {{value}}', de: 'Wie viel später: {{value}}' },
      optionLabels: {
        within_two_hours: { en: 'up to two hours later', de: 'bis zu zwei Stunden später' },
        afternoon: { en: 'into the afternoon', de: 'bis in den Nachmittag' },
      },
      requiredFor: [],
    },
    {
      key: CLEANING_OK,
      type: 'boolean',
      description: 'Reported by the cleaning partner: true if the departure cleaning can start after the later check-out and still finish in time; false if not.',
      source: 'contractor',
      summary: { en: 'Cleaning can move: {{value}}', de: 'Reinigung kann verschoben werden: {{value}}' },
      requiredFor: [],
    },
    checkoutTimeFact,
    sameDayArrivalFact,
    smallChildFact,
    {
      key: TOO_EARLY,
      type: 'boolean',
      description: 'From the job plan and the booking: true if a later check-out was granted but the departure cleaning still starts before it.',
      source: 'reservation',
      requiredFor: [],
    },
  ],

  selfHelp: [
    {
      // HOW_WE_WORK #1: the guest gets an answer the same day, also when it is no.
      id: 'late_checkout_declined',
      when: is(CLEANING_OK, false),
      instruction: {
        en: 'I am sorry, a later check-out does not work this time: the cleaning team cannot move the cleaning of your apartment. Please check out at the regular time. If it helps, I can tell you where you can leave your bags until you travel on.',
        de: 'Es tut mir leid, ein späterer Check-out klappt diesmal nicht: Das Reinigungsteam kann die Reinigung Ihrer Wohnung nicht verschieben. Bitte checken Sie zur regulären Zeit aus. Wenn es hilft, sage ich Ihnen gern, wo Sie Ihr Gepäck bis zur Weiterreise lassen können.',
      },
      requiresAttributes: [],
      maxAttempts: 1,
      liveCoachable: false,
    },
    {
      id: 'luggage_after_checkout',
      // Offered when the answer is no, so that the guest is not stuck with the bags until the train.
      when: anyOf(is(CLEANING_OK, false), allOf(is(EXTENT, 'afternoon'), is(SAME_DAY_ARRIVAL, true))),
      instruction: {
        en: 'If it helps: you can leave your bags close by until your departure: {{unit.luggage.nearby}}',
        de: 'Falls es hilft: Bis zu Ihrer Abreise können Sie Ihr Gepäck in der Nähe abgeben: {{unit.luggage.nearby}}',
      },
      requiresAttributes: ['luggage.nearby'],
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [],

  work: [
    {
      id: 'ask_cleaning_partner',
      when: allOf(known(REQUESTED), unknown(CLEANING_OK)),
      team: 'cleaning',
      skill: 'cleaning_plan',
      scopeLevel: 'reservation',
      title: {
        en: 'Departing guest asks for a later check-out at the stated time – can the departure cleaning start after that and still be finished before the next check-in? Answer within the hour; the guest gets an answer today, also a no.',
        de: 'Abreisender Gast bittet um späteren Check-out zur angegebenen Uhrzeit – kann die Abreisereinigung danach beginnen und trotzdem vor dem nächsten Check-in fertig sein? Innerhalb einer Stunde antworten; der Gast bekommt heute eine Antwort, auch ein Nein.',
      },
      guestLabel: {
        en: 'We ask the cleaning team whether your check-out can move, and answer you today',
        de: 'Wir fragen das Reinigungsteam, ob Ihr Check-out verschoben werden kann, und antworten Ihnen heute',
      },
      priority: 'high',
      due: { kind: 'within_hours', hours: 1 },
      needsAccess: false,
      actFirst: false,
      equipment: ['checkout.time'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'move_cleaning_time',
      when: is(CLEANING_OK, true),
      team: 'cleaning',
      skill: 'cleaning_plan',
      scopeLevel: 'reservation',
      title: {
        en: 'Later check-out agreed – move the departure cleaning in the plan to after the new check-out time so the cleaner does not arrive while the guest is still there.',
        de: 'Späterer Check-out vereinbart – Abreisereinigung im Plan auf nach der neuen Check-out-Zeit verschieben, damit die Reinigungskraft nicht kommt, während der Gast noch da ist.',
      },
      guestLabel: { en: 'The cleaning moves to after your new check-out time', de: 'Die Reinigung wird auf nach Ihrem neuen Check-out verschoben' },
      priority: 'high',
      due: { kind: 'before_checkout' },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'cleaning_follows_late_checkout',
      when: is(TOO_EARLY, true),
      team: 'cleaning',
      skill: 'cleaning_plan',
      scopeLevel: 'reservation',
      title: {
        en: 'A later check-out was granted, but the departure cleaning still starts before it – move the cleaning to after the new check-out time now, and make sure it is still done before the next check-in; otherwise tell Guest Communication at once.',
        de: 'Ein späterer Check-out wurde zugesagt, die Abreisereinigung beginnt aber noch davor – Reinigung jetzt auf nach der neuen Check-out-Zeit verschieben und sicherstellen, dass sie vor dem nächsten Check-in fertig ist; sonst sofort Guest Communication Bescheid geben.',
      },
      guestLabel: { en: 'The cleaning moves to after your new check-out time', de: 'Die Reinigung wird auf nach Ihrem neuen Check-out verschoben' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 1 },
      needsAccess: false,
      actFirst: true,
      equipment: ['checkout.time'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'block_day_and_payment_link',
      when: allOf(is(EXTENT, 'afternoon'), is(CLEANING_OK, true), is(SAME_DAY_ARRIVAL, false)),
      team: 'central_ops',
      skill: 'calendar',
      scopeLevel: 'reservation',
      title: {
        en: 'Check-out into the afternoon, no arrival that day – block the day in the calendar, confirm the moved cleaning, send the guest the payment link for the late check-out.',
        de: 'Check-out bis in den Nachmittag, an dem Tag keine Anreise – Tag im Kalender blocken, verschobene Reinigung bestätigen, Gast den Zahlungslink für den späten Check-out schicken.',
      },
      guestLabel: {
        en: 'We block the apartment for you and send you a payment link for the later check-out',
        de: 'Wir blocken die Wohnung für Sie und schicken Ihnen einen Zahlungslink für den späteren Check-out',
      },
      priority: 'normal',
      due: { kind: 'before_checkout' },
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
      id: 'grant_late_checkout',
      when: allOf(is(EXTENT, 'within_two_hours'), is(CLEANING_OK, true)),
      action: 'grant_late_checkout',
      precondition: { kind: 'gap_to_next_checkin_hours_gte', hours: MIN_GAP_HOURS },
      confirmation: {
        en: 'Good news: you can stay until the time you asked for. The cleaning team comes after that, and your code keeps working until then.',
        de: 'Gute Nachricht: Sie können bis zur gewünschten Uhrzeit bleiben. Das Reinigungsteam kommt erst danach, und Ihr Code funktioniert bis dahin.',
      },
      refusal: {
        en: 'I am sorry, a later check-out does not work this time: new guests arrive soon after you and the apartment has to be ready for them. Please check out at the regular time. If it helps, I can tell you where you can leave your bags until your train.',
        de: 'Es tut mir leid, ein späterer Check-out klappt diesmal nicht: Kurz nach Ihnen reisen neue Gäste an und die Wohnung muss für sie bereit sein. Bitte checken Sie zur regulären Zeit aus. Wenn es hilft, sage ich Ihnen gern, wo Sie Ihr Gepäck bis zur Abfahrt lassen können.',
      },
    },
  ],

  media: { purpose: 'general', request: 'never', offerLiveSessionWhenUnclear: false },

  guestMessaging: {
    neverSay: [
      ...NEVER_SAY_STAY,
      'a yes before the cleaning partner has agreed to move the cleaning',
      'anything about the next guests beyond "new guests arrive"',
      'the price of a late check-out before the payment link exists',
    ],
    tone: 'clear and quick; the guest is packing and needs a yes or no today',
  },

  // Into the afternoon while new guests arrive the same day cannot be granted: a person says no and offers what is possible.
  // The cleaning partner agreed but nobody could tell how far past the check-out it is: a person decides, the
  // system neither grants nor sends a payment link on a guess.
  handoverWhen: [allOf(is(EXTENT, 'afternoon'), is(SAME_DAY_ARRIVAL, true)), allOf(is(CLEANING_OK, true), unknown(EXTENT))],
}

