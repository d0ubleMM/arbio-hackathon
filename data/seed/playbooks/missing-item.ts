import type { Playbook } from '@core/contracts'
import { allOf, fact, is, isOneOf, NEVER_SAY_STAY, not } from './stay-facts'

/**
 * Something that belongs in every stay is missing: towels, bed linen, made beds, basics (situation S05:
 * three towels for five people, beds and sofa bed not made, although the cleaner ticked the checklist).
 *
 * Spare towels in the flat come first where the unit data names a place. Otherwise the cleaning partner
 * brings what is missing, and the departure cleaning gets a note against the number of guests. When
 * something essential was missing, Guest Experience confirms it and decides about compensation on weekdays,
 * Guest Communication on weekends (HOW_WE_WORK #5, step 4).
 */

const ITEM = fact('missing_item.item')
const ESSENTIAL = fact('missing_item.essential')
const SOLVED = fact('missing_item.solved')

const linen = isOneOf(ITEM, ['towels', 'bed_linen', 'beds_not_made'])

export const missingItemPlaybook: Playbook = {
  id: 'missing_item',
  version: 1,
  category: 'missing_item',
  title: { en: 'Something is missing in the apartment', de: 'In der Wohnung fehlt etwas' },
  description:
    'On arrival or during the stay something that belongs to every stay is missing: not enough towels for the number of guests, no bed linen, beds or the sofa bed not made, no toilet paper, soap or kitchen basics.',
  examples: [
    'The beds in the second room are not made, only 3 towels for 5 people and the sofa bed is not made.',
    'There are not enough towels for all of us.',
    'There is no bed linen on the sofa bed.',
    'No toilet paper and no soap in the apartment.',
    'We are five people but there are towels for three.',
    'Es fehlen Handtücher, wir sind fünf Personen und haben nur drei.',
    'Die Betten sind nicht bezogen.',
    'Es gibt kein Toilettenpapier.',
    'Mancano gli asciugamani e le lenzuola.',
    'Faltan toallas y las camas no están hechas.',
    'Il manque des serviettes et les lits ne sont pas faits.',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: ITEM,
      type: 'enum',
      options: ['towels', 'bed_linen', 'beds_not_made', 'toiletries', 'kitchen_basics'],
      description:
        'What is missing. towels: not enough towels for the guests. bed_linen: no sheets, duvet covers or pillows. beds_not_made: beds or the sofa bed are not made up. toiletries: toilet paper, soap, shampoo. kitchen_basics: dish soap, sponge, coffee, salt. If several are missing, choose the one that matters most for the night.',
      source: 'guest',
      askGuest: { en: 'What exactly is missing?', de: 'Was genau fehlt?' },
      summary: { en: 'Missing: {{value}}', de: 'Es fehlt: {{value}}' },
      optionLabels: {
        towels: { en: 'towels', de: 'Handtücher' },
        bed_linen: { en: 'bed linen', de: 'Bettwäsche' },
        beds_not_made: { en: 'beds not made', de: 'Betten nicht bezogen' },
        toiletries: { en: 'toilet paper or soap', de: 'Toilettenpapier oder Seife' },
        kitchen_basics: { en: 'kitchen basics', de: 'Grundausstattung der Küche' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    {
      key: ESSENTIAL,
      type: 'boolean',
      description:
        'true if the guests cannot reasonably get through the night without it: towels or made beds missing for several guests, no bed linen. false for small things such as kitchen basics.',
      source: 'guest',
      summary: { en: 'Needed for tonight: {{value}}', de: 'Wird für heute Nacht gebraucht: {{value}}' },
      requiredFor: [],
    },
    {
      key: SOLVED,
      type: 'boolean',
      description: 'true once the guest says the missing things are there now (found in the flat or brought); false if still missing.',
      source: 'guest',
      askGuest: { en: 'Do you have everything you need now?', de: 'Haben Sie jetzt alles, was Sie brauchen?' },
      summary: { en: 'Everything there now: {{value}}', de: 'Jetzt alles da: {{value}}' },
      requiredFor: [],
    },
  ],

  selfHelp: [
    {
      id: 'spare_towels_in_flat',
      when: is(ITEM, 'towels'),
      instruction: {
        en: 'I am sorry about that. There should be spare towels in the apartment: {{unit.equipment.extra_towels.location}}. Could you have a look and tell me whether there are enough for everyone?',
        de: 'Das tut mir leid. In der Wohnung sollten Ersatzhandtücher sein: {{unit.equipment.extra_towels.location}}. Könnten Sie kurz nachsehen und mir sagen, ob es für alle reicht?',
      },
      requiresAttributes: ['equipment.extra_towels.location'],
      successCheck: { en: 'There are towels for every guest.', de: 'Für jeden Gast gibt es Handtücher.' },
      resolves: { fact: SOLVED, value: true },
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [
    {
      id: 'missing_photo',
      description: { en: 'Photo of the beds or the bathroom as you found them', de: 'Foto der Betten oder des Bads, so wie Sie sie vorgefunden haben' },
      kind: 'still',
      required: false,
    },
  ],

  work: [
    {
      id: 'bring_linen',
      when: allOf(linen, not(is(SOLVED, true))),
      team: 'cleaning',
      skill: 'linen',
      scopeLevel: 'reservation',
      title: {
        en: 'Towels or bed linen missing for the number of guests, or beds and sofa bed not made – bring the missing sets and make the beds; announce the visit to the guests.',
        de: 'Handtücher oder Bettwäsche fehlen für die Zahl der Gäste, oder Betten und Schlafsofa sind nicht bezogen – fehlende Sets bringen und Betten beziehen; Besuch bei den Gästen ankündigen.',
      },
      guestLabel: {
        en: 'Our cleaning team brings what is missing and makes the beds',
        de: 'Unser Reinigungsteam bringt, was fehlt, und bezieht die Betten',
      },
      priority: 'high',
      due: { kind: 'within_hours', hours: 2 },
      needsAccess: true,
      actFirst: false,
      equipment: ['occupancy.max', 'layout.beds'],
      blockOnMissingEquipment: false,
      evidence: ['missing_photo'],
    },
    {
      id: 'bring_basics',
      when: allOf(isOneOf(ITEM, ['toiletries', 'kitchen_basics']), not(is(SOLVED, true))),
      team: 'cleaning',
      skill: 'supplies',
      scopeLevel: 'reservation',
      title: {
        en: 'Basics missing in the flat (toilet paper, soap or kitchen basics) – bring them today; announce the visit.',
        de: 'Grundausstattung fehlt in der Wohnung (Toilettenpapier, Seife oder Küchenbasics) – heute bringen; Besuch ankündigen.',
      },
      guestLabel: { en: 'Our cleaning team brings it to you today', de: 'Unser Reinigungsteam bringt es Ihnen heute' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 8 },
      needsAccess: true,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'cleaning_check_feedback',
      when: linen,
      team: 'cleaning',
      skill: 'quality',
      scopeLevel: 'unit',
      title: {
        en: 'Departure cleaning left too few towel sets or beds unmade for the booked number of guests although the checklist was ticked – check the checklist against the guest count (one towel set per guest, sofa bed made when the booking needs it).',
        de: 'Abreisereinigung hat zu wenige Handtuchsets oder unbezogene Betten für die gebuchte Gästezahl hinterlassen, obwohl die Checkliste abgehakt war – Checkliste gegen die Gästezahl prüfen (ein Handtuchset pro Gast, Schlafsofa beziehen, wenn die Buchung es braucht).',
      },
      guestLabel: { en: 'We pass this on to the cleaning team', de: 'Wir geben das an das Reinigungsteam weiter' },
      priority: 'low',
      due: { kind: 'before_next_checkin', bufferHours: 0 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: ['missing_photo'],
    },
    {
      id: 'confirm_missing_essential',
      when: is(ESSENTIAL, true),
      team: 'guest_experience',
      skill: 'compensation',
      scopeLevel: 'reservation',
      title: {
        en: 'Something essential was missing on arrival – confirm it and decide about compensation (on weekends Guest Communication decides within its limits).',
        de: 'Bei der Ankunft fehlte etwas Wesentliches – bestätigen und über eine Entschädigung entscheiden (am Wochenende entscheidet Guest Communication im Rahmen ihrer Grenzen).',
      },
      guestLabel: { en: 'Our guest experience team looks at your arrival', de: 'Unser Guest-Experience-Team schaut sich Ihre Ankunft an' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: ['missing_photo'],
    },
  ],

  compensation: [
    {
      id: 'essential_missing_on_arrival',
      when: allOf(is(ESSENTIAL, true), is(SOLVED, true)),
      kind: 'discount',
      basis: { type: 'percent_of_nightly_rate', percent: 10 },
      offer: 'on_request',
    },
  ],

  systemActions: [],

  media: { purpose: 'general', request: 'when_unclear', offerLiveSessionWhenUnclear: false },

  guestMessaging: {
    neverSay: [...NEVER_SAY_STAY, 'that the cleaner ticked the checklist or did a bad job', 'a delivery time the cleaning partner has not confirmed'],
    tone: 'apologetic and practical; the guests want to sleep tonight',
  },

  handoverWhen: [],
}
