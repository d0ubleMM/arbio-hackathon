import type { Playbook } from '@core/contracts'
import { allOf, anyOf, arrivesTodayFact, fact, is, known, NEVER_SAY_STAY, not, sameDayArrivalFact, stayStatusFact, unknown } from './stay-facts'

/**
 * The guest wants to leave bags somewhere before check-in or after check-out.
 *
 * None of the buildings has a luggage room (knowledge "Luggage storage Vienna", Lindenhof house manual).
 * Leaving bags in the flat before check-in depends on the cleaning plan: only the cleaning partner can say
 * whether the departure cleaning is done by then, so the guest gets a yes only after their answer. Until
 * then, and after check-out, the guest gets the nearby options.
 */

const WHEN = fact('luggage.when')
const DROP_TIME = fact('luggage.drop_time')
const READY = fact('luggage.flat_ready')

export const luggageStoragePlaybook: Playbook = {
  id: 'luggage_storage',
  version: 1,
  category: 'luggage_storage',
  title: { en: 'Leaving luggage', de: 'Gepäck abstellen' },
  description:
    'The guest wants to leave bags or a suitcase before check-in or after check-out: drop the luggage in the apartment early, store it somewhere for the day, or keep it after leaving.',
  examples: [
    'Could we leave our bags in the apartment before check-in?',
    'Can I leave my luggage in the apartment before check-in?',
    'Can we drop our bags before 3pm?',
    'Is there a place to store our suitcases after check-out?',
    'Our flight is in the evening, can we keep our luggage somewhere?',
    'Können wir unser Gepäck schon vor dem Check-in abstellen?',
    'Gibt es eine Gepäckaufbewahrung?',
    'Können wir die Koffer nach dem Auschecken noch dalassen?',
    'Possiamo lasciare i bagagli prima del check-in?',
    '¿Podemos dejar las maletas antes del check-in?',
    'Peut-on déposer nos bagages avant l’arrivée ?',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: WHEN,
      type: 'enum',
      options: ['before_checkin', 'after_checkout'],
      description: 'When the guest wants to leave the luggage. before_checkin: on the arrival day before the flat is ready. after_checkout: after leaving the flat.',
      source: 'guest',
      askGuest: {
        en: 'Would you like to leave your bags before your check-in or after your check-out?',
        de: 'Möchten Sie Ihr Gepäck vor dem Check-in oder nach dem Check-out abstellen?',
      },
      summary: { en: 'Luggage: {{value}}', de: 'Gepäck: {{value}}' },
      optionLabels: {
        before_checkin: { en: 'before check-in', de: 'vor dem Check-in' },
        after_checkout: { en: 'after check-out', de: 'nach dem Check-out' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    {
      key: DROP_TIME,
      type: 'text',
      description: 'Local time (HH:mm) at which the guest wants to leave the bags. Leave unset if no time is given.',
      source: 'guest',
      askGuest: { en: 'At about what time would you like to drop the bags?', de: 'Um wie viel Uhr ungefähr möchten Sie das Gepäck abstellen?' },
      summary: { en: 'At about {{value}}', de: 'Gegen {{value}} Uhr' },
      requiredFor: ['plan'],
    },
    {
      key: READY,
      type: 'boolean',
      description:
        'Reported by the cleaning partner: true if the departure cleaning will be finished by the drop time and bags may be left inside; false if not.',
      source: 'contractor',
      summary: { en: 'Bags can go into the apartment: {{value}}', de: 'Gepäck kann in die Wohnung: {{value}}' },
      requiredFor: [],
    },
    stayStatusFact,
    arrivesTodayFact,
    sameDayArrivalFact,
  ],

  selfHelp: [
    {
      id: 'nearby_luggage_options',
      // After check-out, or before check-in while the cleaning partner has not said yes.
      when: anyOf(is(WHEN, 'after_checkout'), allOf(is(WHEN, 'before_checkin'), not(is(READY, true)))),
      instruction: {
        en: 'Our building has no luggage room, but you can leave your bags close by: {{unit.luggage.nearby}}',
        de: 'In unserem Haus gibt es leider keinen Gepäckraum, aber in der Nähe können Sie Ihr Gepäck abgeben: {{unit.luggage.nearby}}',
      },
      requiresAttributes: ['luggage.nearby'],
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [],

  work: [
    {
      id: 'ask_cleaning_bags_early',
      when: allOf(is(WHEN, 'before_checkin'), known(DROP_TIME), unknown(READY), not(is(fact('stay.arrives_today'), true))),
      team: 'cleaning',
      skill: 'cleaning_plan',
      scopeLevel: 'reservation',
      title: {
        en: 'Arriving guest asks to leave bags in the flat before check-in, at the stated time – will the departure cleaning be finished by then? Answer today with yes or no.',
        de: 'Anreisender Gast möchte vor dem Check-in zur angegebenen Uhrzeit Gepäck in der Wohnung abstellen – ist die Abreisereinigung bis dahin fertig? Heute mit Ja oder Nein antworten.',
      },
      guestLabel: {
        en: 'We check with the cleaning team whether your bags can go in early, and tell you today',
        de: 'Wir klären mit dem Reinigungsteam, ob Ihr Gepäck früher in die Wohnung kann, und sagen Ihnen heute Bescheid',
      },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 4 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'ask_cleaning_bags_today',
      // Same question when the guest is already on the way: the answer matters within the hour.
      when: allOf(is(WHEN, 'before_checkin'), is(fact('stay.arrives_today'), true), unknown(READY)),
      team: 'cleaning',
      skill: 'cleaning_plan',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest arrives TODAY and asks to leave bags before check-in – when is the departure cleaning finished? Answer within the hour.',
        de: 'Gast reist HEUTE an und möchte vor dem Check-in Gepäck abstellen – wann ist die Abreisereinigung fertig? Innerhalb einer Stunde antworten.',
      },
      guestLabel: {
        en: 'We check with the cleaning team whether your bags can go in early',
        de: 'Wir klären mit dem Reinigungsteam, ob Ihr Gepäck früher in die Wohnung kann',
      },
      priority: 'high',
      due: { kind: 'within_hours', hours: 1 },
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
      'that the bags can go into the apartment before the cleaning partner has said yes',
      'prices of luggage lockers or shops as if we set them',
      'that we are responsible for bags left outside the apartment',
    ],
    tone: 'helpful and concrete; the guest is planning the day',
  },

  handoverWhen: [],
}

