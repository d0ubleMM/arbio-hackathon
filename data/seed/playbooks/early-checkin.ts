import type { Playbook } from '@core/contracts'
import {
  allOf,
  anyOf,
  arrivesTodayFact,
  bringingPetFact,
  fact,
  is,
  known,
  NEVER_SAY_STAY,
  not,
  smallChildFact,
  unknown,
} from './stay-facts'

/**
 * The arriving guest asks to get in before the regular check-in time (HOW_WE_WORK #2, situation S06).
 *
 * The flat is ready when the cleaner has closed the departure cleaning and no repair is planned; then the
 * system lets the guest in. Until then the cleaning partner gives a ready time, and the guest is told until
 * when they will hear from us. Arbio's own pages disagree on whether an early check-in is free or paid, so
 * the system grants it only once the back office has stated the rule (early_checkin.fee_rule).
 */

const REQUESTED = fact('early_checkin.requested_time')
const CLEANING_DONE = fact('early_checkin.cleaning_done')
const READY_TIME = fact('early_checkin.ready_time')
const REPAIR = fact('early_checkin.repair_planned')
const FEE_RULE = fact('early_checkin.fee_rule')
const TODAY = fact('stay.arrives_today')

/** Hours the departure cleaning needs after the previous guests have left (3 h in the family flat, plus buffer). */
const MIN_GAP_HOURS = 3

export const earlyCheckinPlaybook: Playbook = {
  id: 'early_checkin',
  version: 1,
  category: 'early_checkin',
  title: { en: 'Earlier check-in', de: 'Früherer Check-in' },
  description:
    'The arriving guest asks to get into the apartment before the regular check-in time, for example after a night train or an early flight, or asks whether the apartment is ready yet.',
  examples: [
    'Wir kommen mit dem Nachtzug um 08:30 am Hauptbahnhof an, mit unserer Tochter und unserem Hund. Können wir schon um 9 Uhr in die Wohnung? Sonst wissen wir nicht wohin mit Kind, Hund und Gepäck.',
    'Wir sind schon in der Stadt, dürfen wir früher in die Wohnung?',
    'Mit Hund und Kind 6 Stunden warten ist schwierig. Gibt es keine Möglichkeit, früher rein?',
    'Können wir früher einchecken?',
    'Ist die Wohnung schon fertig? Wir sind schon da.',
    'Our flight lands at 7 in the morning, can we check in early?',
    'Is an early check-in possible? We arrive at 10am.',
    'Is the apartment ready? We are already in town.',
    'Possiamo entrare nell’appartamento prima delle 15?',
    '¿Es posible hacer el check-in antes?',
    'Pouvons-nous arriver plus tôt dans l’appartement ?',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: REQUESTED,
      type: 'text',
      description: 'Local time (HH:mm, 24 hours) at which the guest would like to get into the apartment.',
      source: 'guest',
      askGuest: { en: 'At what time would you like to get into the apartment?', de: 'Um wie viel Uhr möchten Sie gern in die Wohnung?' },
      summary: { en: 'Check-in wanted from {{value}}', de: 'Check-in gewünscht ab {{value}} Uhr' },
      requiredFor: ['plan'],
    },
    {
      key: CLEANING_DONE,
      type: 'boolean',
      description: 'Reported by the cleaning partner or the cleaning plan: true once the departure cleaning of the apartment is closed; false while it is not.',
      source: 'contractor',
      summary: { en: 'Apartment cleaned: {{value}}', de: 'Wohnung gereinigt: {{value}}' },
      requiredFor: [],
    },
    {
      key: READY_TIME,
      type: 'text',
      description: 'Reported by the cleaning partner: local time (HH:mm) from which the apartment will be ready.',
      source: 'contractor',
      summary: { en: 'Ready from {{value}}', de: 'Fertig ab {{value}} Uhr' },
      requiredFor: [],
    },
    {
      key: REPAIR,
      type: 'boolean',
      description: 'true if the job plan has a repair in the apartment before this arrival that is not finished yet.',
      source: 'reservation',
      summary: { en: 'Repair planned before arrival: {{value}}', de: 'Reparatur vor der Anreise geplant: {{value}}' },
      requiredFor: [],
    },
    {
      key: FEE_RULE,
      type: 'text',
      description: 'Back-office knowledge for this apartment: whether an early check-in is free or paid. Never guessed.',
      source: 'unit_attribute',
      attributeKey: 'early_checkin.fee_rule',
      requiredFor: [],
    },
    arrivesTodayFact,
    smallChildFact,
    bringingPetFact,
  ],

  selfHelp: [
    {
      id: 'luggage_while_waiting',
      when: allOf(not(is(CLEANING_DONE, true)), is(TODAY, true)),
      instruction: {
        en: 'Until the apartment is ready you can leave your bags close by: {{unit.luggage.nearby}}',
        de: 'Bis die Wohnung fertig ist, können Sie Ihr Gepäck in der Nähe abgeben: {{unit.luggage.nearby}}',
      },
      requiresAttributes: ['luggage.nearby'],
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [],

  work: [
    {
      id: 'ready_time_today',
      when: allOf(known(REQUESTED), is(TODAY, true), unknown(CLEANING_DONE)),
      team: 'cleaning',
      skill: 'cleaning_plan',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest arrives TODAY and asks to get in early – when will the departure cleaning be finished? Give a ready time within the hour; can the cleaning start earlier?',
        de: 'Gast reist HEUTE an und möchte früher hinein – wann ist die Abreisereinigung fertig? Innerhalb einer Stunde eine Fertig-Uhrzeit nennen; kann die Reinigung früher beginnen?',
      },
      guestLabel: {
        en: 'We ask the cleaning team when your apartment is ready and tell you within the hour',
        de: 'Wir fragen das Reinigungsteam, wann Ihre Wohnung fertig ist, und sagen Ihnen innerhalb einer Stunde Bescheid',
      },
      priority: 'high',
      due: { kind: 'within_hours', hours: 1 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'ready_time_later_day',
      when: allOf(known(REQUESTED), not(is(TODAY, true)), unknown(CLEANING_DONE)),
      team: 'cleaning',
      skill: 'cleaning_plan',
      scopeLevel: 'reservation',
      title: {
        en: 'Arriving guest asks for an early check-in on the arrival day – check the cleaning plan and say from when the flat can be ready. Answer today.',
        de: 'Anreisender Gast bittet um frühen Check-in am Anreisetag – Reinigungsplan prüfen und sagen, ab wann die Wohnung fertig sein kann. Heute antworten.',
      },
      guestLabel: {
        en: 'We check the cleaning plan for your arrival day and answer you today',
        de: 'Wir prüfen den Reinigungsplan für Ihren Anreisetag und antworten Ihnen heute',
      },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 8 },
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
      id: 'grant_early_checkin',
      when: allOf(is(CLEANING_DONE, true), is(REPAIR, false), known(FEE_RULE)),
      action: 'grant_early_checkin',
      precondition: { kind: 'gap_from_previous_checkout_hours_gte', hours: MIN_GAP_HOURS },
      confirmation: {
        en: 'Good news: your apartment is ready and you can go in now. Your personal code works from now on.',
        de: 'Gute Nachricht: Ihre Wohnung ist fertig und Sie können jetzt hinein. Ihr persönlicher Code funktioniert ab sofort.',
      },
      refusal: {
        en: 'Your apartment is not ready yet: the cleaning team still needs time after the previous guests. I will write to you as soon as it is ready, at the latest at the regular check-in time.',
        de: 'Ihre Wohnung ist noch nicht fertig: Das Reinigungsteam braucht nach den vorherigen Gästen noch etwas Zeit. Ich schreibe Ihnen, sobald sie fertig ist, spätestens zur regulären Check-in-Zeit.',
      },
    },
  ],

  media: { purpose: 'general', request: 'never', offerLiveSessionWhenUnclear: false },

  guestMessaging: {
    neverSay: [
      ...NEVER_SAY_STAY,
      'that an early check-in is free or that it costs something, before the back office has stated the rule',
      'a ready time the cleaning partner has not given',
      'anything about the previous guests, their check-out time or a repair in the flat',
    ],
    tone: 'warm; the guest is tired and waiting, often with children or a dog, so always say until when they will hear from us',
  },

  // A small child or a dog waiting for hours with no ready time: a person looks for a way (another flat that is ready).
  handoverWhen: [allOf(is(TODAY, true), is(CLEANING_DONE, false), anyOf(is(fact('household.small_child'), true), is(fact('pets.bringing'), true)), unknown(READY_TIME))],
}
