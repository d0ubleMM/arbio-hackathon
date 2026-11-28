import type { Playbook } from '@core/contracts'
import { allOf, anyOf, fact, is, NEVER_SAY_STAY } from './stay-facts'

/**
 * Noise (situation S10; HOW_WE_WORK has no written process for it).
 *
 * Mostly a complaint about our guests, from the building management or neighbours: Guest Communication
 * talks to the guests about the house rules (quiet hours 22:00 to 06:00, the listing's maximum of guests,
 * no visitors after 22:00 where the owner says so), without accusing them and with their side written down.
 * Property Management answers the building management and informs the owner, because owners talk only to
 * Property Management; a statement may be due (S10: by Monday, third complaint this year, warning possible).
 * A repeat on the same evening escalates to the team on call. After the stay the cleaner checks for damage.
 * The other direction, a guest disturbed by noise from the building, goes to the building management.
 */

const DIRECTION = fact('noise.direction')
const POLICE = fact('noise.police_involved')
const ONGOING = fact('noise.ongoing')
const REPEAT = fact('noise.repeat_same_evening')
const TOO_MANY = fact('noise.too_many_people')
const OWNER = fact('noise.owner_involved')

const aboutOurGuests = is(DIRECTION, 'complaint_about_guests')

export const noisePlaybook: Playbook = {
  id: 'noise',
  version: 1,
  category: 'noise',
  title: { en: 'Noise', de: 'Lärm' },
  description:
    'Noise in or around the apartment: neighbours, the building management or the owner complain about loud music, a party, too many people or the police coming because of our guests; or our guest is disturbed by noise from neighbours, the street or building works.',
  examples: [
    'A police officer came last night because of noise. It was just a dinner for 6 people, nothing crazy. The neighbour was very rude.',
    'Loud music last night from 23:00 to 02:30, at least 10 people on the roof terrace and in the staircase, the neighbours called the police.',
    'It is loud again on the terrace.',
    'This is the third complaint about noise from this apartment this year.',
    'The neighbours above are very loud, we cannot sleep.',
    'There is construction noise from 7 in the morning.',
    'Die Nachbarn haben sich über Lärm beschwert, die Polizei war da.',
    'Laute Musik und Party in der Wohnung, die Nachbarn beschweren sich.',
    'Es ist sehr laut, wir können nicht schlafen.',
    'I vicini fanno molto rumore, non riusciamo a dormire.',
    'Hay mucho ruido de los vecinos.',
    'Les voisins font beaucoup de bruit.',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: DIRECTION,
      type: 'enum',
      options: ['complaint_about_guests', 'guest_disturbed'],
      description:
        'Who complains about whom. complaint_about_guests: neighbours, the building management, the owner or the police complain about noise from our apartment, or our guests mention such a complaint. guest_disturbed: our guest complains about noise from somewhere else.',
      source: 'guest',
      askGuest: {
        en: 'Is the noise bothering you, or has someone complained about noise from the apartment?',
        de: 'Stört Sie der Lärm, oder hat sich jemand über Lärm aus der Wohnung beschwert?',
      },
      summary: { en: 'Noise: {{value}}', de: 'Lärm: {{value}}' },
      optionLabels: {
        complaint_about_guests: { en: 'a complaint about noise from the apartment', de: 'eine Beschwerde über Lärm aus der Wohnung' },
        guest_disturbed: { en: 'you are disturbed by noise', de: 'Sie werden durch Lärm gestört' },
      },
      requiredFor: ['plan'],
    },
    {
      key: POLICE,
      type: 'boolean',
      description: 'true if the police came or were called because of the noise.',
      source: 'guest',
      summary: { en: 'Police involved: {{value}}', de: 'Polizei war beteiligt: {{value}}' },
      requiredFor: [],
    },
    {
      key: ONGOING,
      type: 'boolean',
      description: 'true if it is loud right now, at the time of the message.',
      source: 'guest',
      summary: { en: 'Loud right now: {{value}}', de: 'Gerade jetzt laut: {{value}}' },
      requiredFor: [],
    },
    {
      key: REPEAT,
      type: 'boolean',
      description: 'true if this is the second complaint about the same apartment on the same evening or night.',
      source: 'guest',
      summary: { en: 'Again the same evening: {{value}}', de: 'Am selben Abend erneut: {{value}}' },
      requiredFor: [],
    },
    {
      key: TOO_MANY,
      type: 'boolean',
      description: 'true if the complaint or the guest says there were more people in the apartment than the listing allows (for example 10 people in a flat for 4).',
      source: 'guest',
      summary: { en: 'More people than allowed: {{value}}', de: 'Mehr Personen als erlaubt: {{value}}' },
      requiredFor: [],
    },
    {
      key: OWNER,
      type: 'boolean',
      description: 'true if the owner of the apartment knows about the complaint or asks what happened.',
      source: 'guest',
      summary: { en: 'Owner involved: {{value}}', de: 'Eigentümer informiert: {{value}}' },
      requiredFor: [],
    },
  ],

  selfHelp: [],

  evidence: [],

  work: [
    {
      id: 'talk_to_guests',
      when: aboutOurGuests,
      team: 'guest_comms',
      skill: 'house_rules',
      scopeLevel: 'reservation',
      title: {
        en: 'Noise complaint about our guests – write to them now (call if it is loud right now): quiet hours 22:00 to 06:00, the listing’s maximum number of guests, house rules on visitors. No accusations; write down their side.',
        de: 'Lärmbeschwerde über unsere Gäste – jetzt anschreiben (anrufen, wenn es gerade laut ist): Ruhezeiten 22:00 bis 06:00, maximale Gästezahl laut Inserat, Hausregeln zu Besuch. Keine Vorwürfe; ihre Sicht festhalten.',
      },
      guestLabel: { en: 'We go through the house rules with you', de: 'Wir besprechen die Hausregeln mit Ihnen' },
      priority: 'high',
      due: { kind: 'asap' },
      needsAccess: false,
      actFirst: false,
      equipment: ['occupancy.max'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'answer_building_and_owner',
      when: allOf(aboutOurGuests, anyOf(is(POLICE, true), is(OWNER, true), is(TOO_MANY, true))),
      team: 'local_ops',
      skill: 'owner_relations',
      scopeLevel: 'unit',
      title: {
        en: 'Noise complaint with police, too many people or the owner asking – Property Management answers the building management (statement by their deadline) and informs the owner; owners talk only to Property Management. Note how many complaints there were this year.',
        de: 'Lärmbeschwerde mit Polizei, zu vielen Personen oder Nachfrage des Eigentümers – Property Management antwortet der Hausverwaltung (Stellungnahme bis zu deren Frist) und informiert den Eigentümer; Eigentümer sprechen nur mit Property Management. Festhalten, wie viele Beschwerden es dieses Jahr gab.',
      },
      guestLabel: { en: 'Our local team speaks with the building management', de: 'Unser Team vor Ort spricht mit der Hausverwaltung' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'repeat_same_evening',
      when: allOf(aboutOurGuests, is(REPEAT, true)),
      team: 'local_ops',
      skill: 'on_call',
      scopeLevel: 'reservation',
      title: {
        en: 'Second noise complaint the same evening – on call: call the guests, decide on a visit; ending the stay under the house rules is a decision for the lead on duty.',
        de: 'Zweite Lärmbeschwerde am selben Abend – Rufbereitschaft: Gäste anrufen, über einen Besuch entscheiden; ein Ende des Aufenthalts nach Hausordnung entscheidet die diensthabende Leitung.',
      },
      guestLabel: { en: 'Our team on call will contact you', de: 'Unser Bereitschaftsteam meldet sich bei Ihnen' },
      priority: 'emergency',
      due: { kind: 'asap' },
      needsAccess: false,
      actFirst: true,
      equipment: ['occupancy.max'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'damage_check_after_stay',
      when: allOf(aboutOurGuests, anyOf(is(POLICE, true), is(TOO_MANY, true))),
      team: 'cleaning',
      skill: 'damage_check',
      scopeLevel: 'unit',
      title: {
        en: 'After a party complaint – at the departure cleaning check for damage, broken items, stains and cigarette ends (also terrace and staircase) and send photos.',
        de: 'Nach einer Partybeschwerde – bei der Abreisereinigung auf Schäden, Kaputtes, Flecken und Zigarettenstummel prüfen (auch Terrasse und Treppenhaus) und Fotos schicken.',
      },
      guestLabel: { en: 'The apartment is checked as usual after your stay', de: 'Die Wohnung wird nach Ihrem Aufenthalt wie üblich geprüft' },
      priority: 'normal',
      due: { kind: 'before_next_checkin', bufferHours: 2 },
      needsAccess: true,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'report_noise_to_building',
      when: is(DIRECTION, 'guest_disturbed'),
      team: 'local_ops',
      skill: 'building_management',
      scopeLevel: 'building',
      title: {
        en: 'Guest is disturbed by noise from the building (neighbours or works) – ask the building management what is going on and how long it lasts.',
        de: 'Gast wird durch Lärm aus dem Haus gestört (Nachbarn oder Bauarbeiten) – bei der Hausverwaltung nachfragen, was los ist und wie lange es dauert.',
      },
      guestLabel: { en: 'We ask the building management about the noise', de: 'Wir fragen bei der Hausverwaltung nach dem Lärm' },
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
  systemActions: [],

  media: { purpose: 'general', request: 'never', offerLiveSessionWhenUnclear: false },

  guestMessaging: {
    neverSay: [
      ...NEVER_SAY_STAY,
      'who complained, which neighbour, or what the owner or the building management said about the guests',
      'threats of fines, a warning or ending the stay, unless a person has decided it',
      'that the guests are lying or exaggerating',
    ],
    tone: 'calm and respectful, no accusations; listen to the guests’ side and explain the house rules',
  },

  handoverWhen: [is(POLICE, true), is(REPEAT, true), is(OWNER, true)],
}
