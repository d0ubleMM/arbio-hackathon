import type { Condition, Playbook } from '@core/contracts'
import { allOf, anyOf, fact, freeCancellationFact, is, known, NEVER_SAY_STAY, not } from './stay-facts'

/**
 * Pets (situations S13 and S06; HOW_WE_WORK has no written process).
 *
 * The flat's maximum of pets and the building's own rules decide: Lindenhof allows no pets at all (owner's
 * lease), Hofgarten Top 7 allows one dog with a pet fee paid by payment link before arrival. When the
 * platform said "pets on request" but the house forbids them, the listing is wrong and Central Ops corrects
 * it; whether the guest may then cancel free of charge is a decision for a person, never for the agent.
 */

const KIND = fact('pets.kind')
const COUNT = fact('pets.count')
const ALLOWED = fact('pets.allowed')
const MAX = fact('pets.max')
const BUILDING_FORBIDS = fact('pets.building_forbidden')
const LISTING_SAID = fact('pets.listing_said_allowed')
const ALREADY = fact('pets.already_there')
const CANCEL = fact('guest.wants_free_cancellation')

const forbidden: Condition = anyOf(is(ALLOWED, false), is(BUILDING_FORBIDS, true))
const oneAnimalWelcome: Condition = allOf(is(ALLOWED, true), not(is(BUILDING_FORBIDS, true)), { fact: MAX, op: 'gte', value: 1 }, is(COUNT, 1))

export const petsPlaybook: Playbook = {
  id: 'pets',
  version: 1,
  category: 'pets',
  title: { en: 'Travelling with a pet', de: 'Mit Haustier reisen' },
  description:
    'The guest asks whether a dog, cat or another pet may come, travels with one, or a pet causes a complaint in the building; also a cancellation request because pets are not allowed.',
  examples: [
    'Darf ich meinen kleinen Hund mitbringen (6 kg, sehr ruhig)? Bei Booking stand Haustiere auf Anfrage.',
    'Falls kein Hund erlaubt ist, möchte ich kostenlos stornieren.',
    'A tenant saw a dog in the front building, dogs are not allowed in the house.',
    'Can I bring my dog?',
    'Are pets allowed in the apartment?',
    'We are travelling with our cat, is that OK?',
    'Sind Haustiere erlaubt? Wir haben einen Hund.',
    'Ist ein Hund in der Wohnung erlaubt?',
    'Posso portare il mio cane?',
    '¿Se admiten mascotas? Viajamos con un perro.',
    'Les animaux sont-ils acceptés ? Nous avons un chien.',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: KIND,
      type: 'enum',
      options: ['dog', 'cat', 'other'],
      description: 'The animal: dog, cat, or other (any other pet).',
      source: 'guest',
      askGuest: { en: 'Which animal would you like to bring?', de: 'Welches Tier möchten Sie mitbringen?' },
      summary: { en: 'Pet: {{value}}', de: 'Haustier: {{value}}' },
      optionLabels: {
        dog: { en: 'a dog', de: 'ein Hund' },
        cat: { en: 'a cat', de: 'eine Katze' },
        other: { en: 'another pet', de: 'ein anderes Haustier' },
      },
      requiredFor: ['plan'],
    },
    {
      key: COUNT,
      type: 'number',
      description: 'How many animals the guest wants to bring. "my dog" is 1.',
      source: 'guest',
      askGuest: { en: 'How many animals would come with you?', de: 'Wie viele Tiere würden mitkommen?' },
      summary: { en: 'Number of pets: {{value}}', de: 'Anzahl Haustiere: {{value}}' },
      requiredFor: ['plan'],
    },
    {
      key: ALLOWED,
      type: 'boolean',
      description: 'From the unit data: true if the apartment allows pets at all.',
      source: 'unit_attribute',
      attributeKey: 'pets.allowed',
      summary: { en: 'Pets allowed in this apartment: {{value}}', de: 'Haustiere in dieser Wohnung erlaubt: {{value}}' },
      requiredFor: [],
    },
    {
      key: MAX,
      type: 'number',
      description: 'From the unit data: the most pets the apartment allows.',
      source: 'unit_attribute',
      attributeKey: 'pets.max',
      requiredFor: [],
    },
    {
      key: BUILDING_FORBIDS,
      type: 'boolean',
      description: 'From the unit data or stored knowledge: true if the house rules or the owner’s lease forbid pets in the whole building.',
      source: 'unit_attribute',
      attributeKey: 'pets.building_forbidden',
      requiredFor: [],
    },
    {
      key: LISTING_SAID,
      type: 'boolean',
      description: 'true if the guest says the booking platform or listing said pets are allowed or "on request".',
      source: 'guest',
      summary: { en: 'The listing said pets on request: {{value}}', de: 'Im Inserat stand Haustiere auf Anfrage: {{value}}' },
      requiredFor: [],
    },
    {
      key: ALREADY,
      type: 'boolean',
      description: 'true if the animal is already in the apartment or the building, for example the building management reports a dog.',
      source: 'guest',
      summary: { en: 'The pet is already there: {{value}}', de: 'Das Tier ist schon da: {{value}}' },
      requiredFor: [],
    },
    freeCancellationFact,
  ],

  selfHelp: [
    {
      // The plain no, from the unit data and the building rules, so the guest is not left without an answer.
      id: 'pets_not_allowed',
      when: allOf(forbidden, known(KIND)),
      instruction: {
        en: 'I am sorry, but pets are not allowed in this apartment: the house rules do not permit them, so your pet cannot come along this time. I know this is not what you hoped for, especially if the booking page said something else. If you would like to cancel because of this, just tell me and a colleague will look at it personally.',
        de: 'Es tut mir leid, aber in dieser Wohnung sind Haustiere nicht erlaubt: Die Hausregeln lassen es nicht zu, Ihr Tier kann diesmal also leider nicht mitkommen. Ich weiß, dass Sie sich etwas anderes erhofft haben, gerade wenn auf der Buchungsseite etwas anderes stand. Wenn Sie deshalb stornieren möchten, sagen Sie es mir einfach, dann schaut sich eine Kollegin oder ein Kollege das persönlich an.',
      },
      requiresAttributes: [],
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],
  evidence: [],

  work: [
    {
      id: 'add_pet_to_booking',
      when: allOf(oneAnimalWelcome, known(KIND)),
      team: 'guest_comms',
      skill: 'pets',
      scopeLevel: 'reservation',
      title: {
        en: 'One pet allowed in this flat – add it to the booking, send the payment link for the pet fee before arrival, and put "pet" in the booking notes so the cleaner sets out bowl and blanket.',
        de: 'Ein Haustier in dieser Wohnung erlaubt – in die Buchung aufnehmen, Zahlungslink für die Haustiergebühr vor der Anreise schicken und „Haustier“ in die Buchungsnotiz schreiben, damit die Reinigung Napf und Decke bereitlegt.',
      },
      guestLabel: {
        en: 'We add your pet to the booking and send you a payment link for the pet fee',
        de: 'Wir nehmen Ihr Haustier in die Buchung auf und schicken Ihnen einen Zahlungslink für die Haustiergebühr',
      },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: false,
      actFirst: false,
      equipment: ['pets.max'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'correct_listing',
      when: allOf(is(LISTING_SAID, true), forbidden),
      team: 'central_ops',
      skill: 'listings',
      scopeLevel: 'unit',
      title: {
        en: 'The platform listing told the guest pets are allowed or on request, but this flat or building forbids pets – correct the pet setting on every channel.',
        de: 'Das Inserat auf der Plattform sagte dem Gast, Haustiere seien erlaubt oder auf Anfrage, aber Wohnung oder Haus verbieten Haustiere – Haustier-Einstellung auf allen Kanälen korrigieren.',
      },
      guestLabel: { en: 'We correct the information on the booking platform', de: 'Wir korrigieren die Angabe auf der Buchungsplattform' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: false,
      actFirst: false,
      equipment: ['pets.max'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'decide_free_cancellation',
      when: allOf(is(CANCEL, true), forbidden),
      team: 'guest_experience',
      skill: 'cancellations',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest asks to cancel free of charge because the pet is not allowed (the listing said "on request") – decide; check the platform’s rules for the channel first.',
        de: 'Gast möchte kostenlos stornieren, weil das Haustier nicht erlaubt ist (im Inserat stand „auf Anfrage“) – entscheiden; vorher die Regeln der Plattform für den Kanal prüfen.',
      },
      guestLabel: { en: 'Our guest experience team decides about your cancellation', de: 'Unser Guest-Experience-Team entscheidet über Ihre Stornierung' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 8 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'pet_in_building',
      when: allOf(is(ALREADY, true), forbidden),
      team: 'local_ops',
      skill: 'building_management',
      scopeLevel: 'unit',
      title: {
        en: 'A pet is in a building that forbids pets – answer the building management, agree with Guest Communication what the guest is told, inform the owner if needed.',
        de: 'Ein Haustier ist in einem Haus, das Haustiere verbietet – der Hausverwaltung antworten, mit Guest Communication abstimmen, was der Gast erfährt, bei Bedarf den Eigentümer informieren.',
      },
      guestLabel: { en: 'Our local team clarifies this with the building', de: 'Unser Team vor Ort klärt das mit dem Haus' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 8 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'more_pets_than_allowed',
      when: allOf(is(ALLOWED, true), not(is(BUILDING_FORBIDS, true)), { fact: COUNT, op: 'gte', value: 2 }),
      team: 'local_ops',
      skill: 'owner_relations',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest wants to bring more than one pet – check against the flat’s maximum and ask the owner if it is higher than listed.',
        de: 'Gast möchte mehr als ein Haustier mitbringen – mit dem Maximum der Wohnung abgleichen und beim Eigentümer nachfragen, wenn es über dem Inserat liegt.',
      },
      guestLabel: { en: 'We check whether all your pets can come', de: 'Wir prüfen, ob alle Ihre Tiere mitkommen können' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: false,
      actFirst: false,
      equipment: ['pets.max'],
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
      'that a free cancellation is possible before Guest Experience has decided',
      'that the pet may come before the unit data and the building rules allow it',
      'which neighbour or tenant reported the animal',
    ],
    tone: 'friendly and clear; say a no plainly and explain that it is the building’s rule',
  },

  handoverWhen: [is(CANCEL, true), allOf(is(ALREADY, true), forbidden)],
}
