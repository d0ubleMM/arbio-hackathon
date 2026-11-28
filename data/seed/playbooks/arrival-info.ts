import type { Condition, Playbook } from '@core/contracts'
import {
  allOf,
  anyOf,
  arrivalTimeFact,
  fact,
  is,
  isOneOf,
  lateArrivalFact,
  lockKeyStorageFact,
  lockTypeFact,
  NEVER_SAY_STAY,
  not,
  smallChildFact,
} from './stay-facts'

/**
 * Questions before or on the way to the arrival: how the self check-in works, whether a late arrival is
 * fine, what time check-in starts, how to get there, and what to do if a code does not work on the day.
 *
 * Most flats have self check-in at any hour (a personal code, or a key in a key box). A flat without it
 * (Stadtbahn Studio: keys in a kiosk locker that closes at 19:00 and on Sundays) needs a key handover,
 * which the local team arranges for a late arrival.
 */

const TOPIC = fact('arrival_info.topic')
const LATE = fact('stay.late_arrival')
const LOCK = fact('lock.type')
const KEY_STORAGE = fact('lock.key_storage')

/** Self check-in at any hour: a smart lock, or a key waiting in a key box. */
const selfCheckIn: Condition = anyOf(is(LOCK, 'smart_lock'), is(KEY_STORAGE, 'keybox'))

export const arrivalInfoPlaybook: Playbook = {
  id: 'arrival_info',
  version: 1,
  category: 'arrival_info',
  title: { en: 'Arrival and check-in', de: 'Anreise und Check-in' },
  description:
    'Questions about the arrival before the guest is inside: how the self check-in works, how to get the keys, whether arriving late or after midnight is fine, a delayed flight or train, the check-in time, directions from the airport or station, or a missing check-in message.',
  examples: [
    'I will arrive late, maybe around 23:30. Is self check-in possible?',
    'Flight delayed, I will be there around 23:40.',
    'We land at 18:00, how do we get the keys?',
    'What time can we check in?',
    'How do we get from the airport to the apartment?',
    'I have not received the check-in instructions yet.',
    'Our train is late, we will arrive after midnight. Is that OK?',
    'Wir kommen erst spät in der Nacht an, ist das ein Problem?',
    'Wie bekommen wir die Schlüssel?',
    'Ab wann können wir einchecken?',
    'Il nostro volo è in ritardo, arriveremo verso l’una di notte. Va bene lo stesso?',
    'A che ora possiamo fare il check-in? Come prendiamo le chiavi?',
    'Llegamos tarde por la noche, ¿cómo recogemos las llaves?',
    'Nous arrivons tard, comment récupérer les clés ?',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: TOPIC,
      type: 'enum',
      options: ['self_check_in', 'late_arrival', 'check_in_time', 'directions', 'instructions_missing'],
      description:
        'What the guest wants to know. self_check_in: how getting in or getting the keys works. late_arrival: whether arriving late, after midnight or delayed is fine. check_in_time: from when they can check in. directions: how to get to the apartment. instructions_missing: the check-in message or code has not arrived.',
      source: 'guest',
      askGuest: { en: 'What would you like to know about your arrival?', de: 'Was möchtest du zu deiner Anreise wissen?' },
      summary: { en: 'Your question: {{value}}', de: 'Deine Frage: {{value}}' },
      optionLabels: {
        self_check_in: { en: 'how the check-in works', de: 'wie der Check-in funktioniert' },
        late_arrival: { en: 'arriving late', de: 'späte Anreise' },
        check_in_time: { en: 'check-in time', de: 'Check-in-Zeit' },
        directions: { en: 'how to get there', de: 'Anfahrt' },
        instructions_missing: { en: 'check-in details not received', de: 'Check-in-Infos nicht erhalten' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    arrivalTimeFact,
    lateArrivalFact,
    lockTypeFact,
    lockKeyStorageFact,
    smallChildFact,
  ],

  selfHelp: [
    {
      id: 'explain_self_check_in',
      when: allOf(isOneOf(TOPIC, ['self_check_in', 'late_arrival', 'instructions_missing']), selfCheckIn),
      instruction: {
        en: 'Your check-in works on your own, at any time of day or night. This is the way in: {{unit.checkin.instructions}} Your personal code comes in a separate secure message before your arrival; I never write it into the chat.',
        de: 'Dein Check-in funktioniert selbstständig, zu jeder Tages- und Nachtzeit. So kommst du hinein: {{unit.checkin.instructions}} Deinen persönlichen Code bekommst du vor der Anreise in einer separaten, sicheren Nachricht; in den Chat schreibe ich ihn nie.',
      },
      requiresAttributes: ['checkin.instructions'],
      // Twice: a guest who writes again before arriving ("Flight delayed, I will be there around 23:40") is told
      // once more that the way in works at any hour, instead of getting a holding message.
      maxAttempts: 2,
      liveCoachable: false,
    },
    {
      id: 'directions',
      when: is(TOPIC, 'directions'),
      instruction: {
        en: 'This is how you get to the apartment: {{unit.location.directions}}',
        de: 'So kommst du zur Wohnung: {{unit.location.directions}}',
      },
      requiresAttributes: ['location.directions'],
      maxAttempts: 1,
      liveCoachable: false,
    },
    {
      id: 'check_in_time',
      when: is(TOPIC, 'check_in_time'),
      instruction: {
        en: 'Check-in is possible from {{unit.checkin.time}}. If you arrive earlier, tell me and I will ask whether the apartment can be ready sooner.',
        de: 'Einchecken kannst du ab {{unit.checkin.time}} Uhr. Wenn du früher ankommst, sag mir Bescheid, dann frage ich nach, ob die Wohnung früher fertig sein kann.',
      },
      requiresAttributes: ['checkin.time'],
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [],

  work: [
    {
      id: 'late_key_handover',
      // Only when the unit data names no self check-in: then somebody has to hand the key over.
      when: allOf(is(LATE, true), not(selfCheckIn)),
      team: 'local_ops',
      skill: 'key_handover',
      scopeLevel: 'reservation',
      title: {
        en: 'Late arrival in a flat without self check-in (key pickup point may be closed): arrange the key handover for the stated arrival time and tell Guest Communication how it works.',
        de: 'Späte Anreise in eine Wohnung ohne Self-Check-in (Schlüssel-Abholstelle hat evtl. zu): Schlüsselübergabe für die angegebene Ankunftszeit organisieren und Guest Communication sagen, wie sie abläuft.',
      },
      guestLabel: {
        en: 'Our local team arranges how you get your key at that time',
        de: 'Unser Team vor Ort klärt, wie du zu dieser Uhrzeit deinen Schlüssel bekommst',
      },
      priority: 'high',
      due: { kind: 'before_next_checkin', bufferHours: 3 },
      needsAccess: false,
      actFirst: false,
      equipment: ['lock.type', 'lock.key_storage'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
  ],

  compensation: [],

  systemActions: [
    {
      id: 'send_arrival_guide',
      when: isOneOf(TOPIC, ['self_check_in', 'instructions_missing', 'directions', 'late_arrival']),
      action: 'send_unit_info',
      confirmation: {
        en: 'I have sent you the arrival guide for your apartment again: the address, the way in, step by step, and the house rules. Your code always comes separately.',
        de: 'Ich habe dir die Anreise-Infos zu deiner Wohnung noch einmal geschickt: Adresse, der Weg hinein Schritt für Schritt und die Hausregeln. Dein Code kommt immer separat.',
      },
    },
  ],

  media: { purpose: 'general', request: 'never', offerLiveSessionWhenUnclear: false },

  guestMessaging: {
    neverSay: [
      ...NEVER_SAY_STAY,
      'that someone will wait for the guest at a time the local team has not confirmed',
      'that a late arrival is fine in a flat without self check-in before the key handover is arranged',
    ],
    tone: 'friendly and calm; the guest is travelling and reads on a phone',
  },

  handoverWhen: [],
}
