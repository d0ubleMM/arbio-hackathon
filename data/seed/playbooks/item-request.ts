import type { Condition, FactSpec, Playbook } from '@core/contracts'
import { allOf, anyOf, fact, is, known, NEVER_SAY_STAY, not, smallChildFact, stayStatusFact } from './stay-facts'
import type { StayFactKey } from './stay-facts'

/**
 * The guest asks for an item the flat does not show by default: a baby cot or travel cot, a high chair,
 * extra bedding, an iron (HOW_WE_WORK #5, situation S14).
 *
 * There is no self service. If the guest is already in the flat and the unit data says where the item is,
 * the guest is told where to look. Otherwise the cleaning partner brings and sets it up: before the arrival
 * for an upcoming stay, during the stay when it is not where it should be. Not every building has a storage
 * room; when the item does not exist for this flat, Guest Communication answers the guest the same day.
 */

const ITEM = fact('item_request.item')
const FOUND = fact('item_request.found_in_flat')
const NEEDED_BY = fact('item_request.needed_by')
const STAY = fact('stay.status')

const TRAVEL_COT = fact('equipment.travel_cot.location')
const BABY_COT = fact('equipment.baby_cot.location')
const HIGH_CHAIR = fact('equipment.high_chair.location')

const inHouse: Condition = is(STAY, 'in_house')
/** Upcoming, or a stay whose status nobody filled in: the item is then prepared, not dropped. */
const beforeArrival: Condition = not(anyOf(inHouse, is(STAY, 'checked_out')))
/** The unit data says where this flat keeps the item, so the guest can be told where to look. */
const listedInFlat: Condition = anyOf(
  allOf(is(ITEM, 'baby_cot'), anyOf(known(TRAVEL_COT), known(BABY_COT))),
  allOf(is(ITEM, 'high_chair'), known(HIGH_CHAIR)),
)

function itemLocationFact(key: StayFactKey, item: string): FactSpec {
  return {
    key,
    type: 'text',
    description: `Where the apartment keeps its ${item}, from the unit data. Unset when the flat lists none.`,
    source: 'unit_attribute',
    attributeKey: key,
    requiredFor: [],
  }
}

export const itemRequestPlaybook: Playbook = {
  id: 'item_request',
  version: 1,
  category: 'item_request',
  title: { en: 'Request for an item', de: 'Wunsch nach einem Gegenstand' },
  description:
    'The guest asks for an extra item for the stay or asks where it is: a baby cot or travel cot, a high chair, extra pillows or blankets, an iron, a hair dryer, a kettle or another household item.',
  examples: [
    'Avete un lettino da campeggio?',
    'E sarebbe possibile avere anche un seggiolone? Grazie!',
    'Where is the travel cot?',
    'Do you have a baby cot for our daughter?',
    'Could we get a high chair for our baby?',
    'Can we have two extra pillows and a blanket?',
    'Is there an iron in the apartment?',
    'Haben Sie ein Babybett und einen Hochstuhl?',
    'Wo finden wir das Reisebett?',
    'Können wir noch eine zusätzliche Decke bekommen?',
    '¿Tienen una cuna de viaje y una trona?',
    'Avez-vous un lit bébé et une chaise haute ?',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: ITEM,
      type: 'enum',
      options: ['baby_cot', 'high_chair', 'extra_bedding', 'iron', 'household_item'],
      description:
        'The item the guest asks for. baby_cot: baby cot, travel cot, crib (lettino, Reisebett). high_chair: high chair (seggiolone, Hochstuhl). extra_bedding: extra pillows, blankets or bed linen. iron: iron and ironing board. household_item: anything else for the household (hair dryer, kettle, extra glasses).',
      source: 'guest',
      askGuest: { en: 'Which item would you like to have?', de: 'Welchen Gegenstand möchten Sie gern haben?' },
      summary: { en: 'You would like: {{value}}', de: 'Sie möchten: {{value}}' },
      optionLabels: {
        baby_cot: { en: 'a baby cot', de: 'ein Babybett' },
        high_chair: { en: 'a high chair', de: 'einen Hochstuhl' },
        extra_bedding: { en: 'extra pillows or blankets', de: 'zusätzliche Kissen oder Decken' },
        iron: { en: 'an iron', de: 'ein Bügeleisen' },
        household_item: { en: 'a household item', de: 'einen Haushaltsgegenstand' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    {
      key: FOUND,
      type: 'boolean',
      description: 'true if the guest found the item where they were told to look; false if it is not there.',
      source: 'guest',
      askGuest: { en: 'Did you find it there?', de: 'Haben Sie es dort gefunden?' },
      summary: { en: 'Found in the apartment: {{value}}', de: 'In der Wohnung gefunden: {{value}}' },
      requiredFor: [],
    },
    {
      key: NEEDED_BY,
      type: 'text',
      description: 'Local date and time by which the guest needs the item (YYYY-MM-DD HH:mm), for example the arrival evening. Leave unset if not said.',
      source: 'guest',
      summary: { en: 'Needed by {{value}}', de: 'Gebraucht bis {{value}}' },
      requiredFor: [],
    },
    itemLocationFact(TRAVEL_COT, 'travel cot'),
    itemLocationFact(BABY_COT, 'baby cot'),
    itemLocationFact(HIGH_CHAIR, 'high chair'),
    stayStatusFact,
    smallChildFact,
  ],

  selfHelp: [
    {
      id: 'show_travel_cot',
      when: allOf(is(ITEM, 'baby_cot'), inHouse),
      instruction: {
        en: 'There is a travel cot in your apartment: {{unit.equipment.travel_cot.location}}.',
        de: 'In Ihrer Wohnung gibt es ein Reisebett: {{unit.equipment.travel_cot.location}}.',
      },
      requiresAttributes: ['equipment.travel_cot.location'],
      successCheck: { en: 'The guest has the travel cot.', de: 'Der Gast hat das Reisebett.' },
      resolves: { fact: FOUND, value: true },
      maxAttempts: 1,
      liveCoachable: false,
    },
    {
      id: 'show_baby_cot',
      when: allOf(is(ITEM, 'baby_cot'), inHouse),
      instruction: {
        en: 'There is a baby cot for your apartment: {{unit.equipment.baby_cot.location}}.',
        de: 'Für Ihre Wohnung gibt es ein Babybett: {{unit.equipment.baby_cot.location}}.',
      },
      requiresAttributes: ['equipment.baby_cot.location'],
      successCheck: { en: 'The guest has the baby cot.', de: 'Der Gast hat das Babybett.' },
      resolves: { fact: FOUND, value: true },
      maxAttempts: 1,
      liveCoachable: false,
    },
    {
      id: 'show_high_chair',
      when: allOf(is(ITEM, 'high_chair'), inHouse),
      instruction: {
        en: 'There is a high chair in your apartment: {{unit.equipment.high_chair.location}}.',
        de: 'In Ihrer Wohnung gibt es einen Hochstuhl: {{unit.equipment.high_chair.location}}.',
      },
      requiresAttributes: ['equipment.high_chair.location'],
      successCheck: { en: 'The guest has the high chair.', de: 'Der Gast hat den Hochstuhl.' },
      resolves: { fact: FOUND, value: true },
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [],

  work: [
    {
      id: 'set_up_before_arrival',
      when: allOf(known(ITEM), beforeArrival),
      team: 'cleaning',
      skill: 'supplies',
      scopeLevel: 'reservation',
      title: {
        en: 'Arriving guest asks for the item named in the case – check that the flat or the building has it (not every building has a storage room) and set it up at the departure cleaning before the arrival. Not available: tell Guest Communication today.',
        de: 'Anreisender Gast wünscht den im Fall genannten Gegenstand – prüfen, ob Wohnung oder Haus ihn hat (nicht jedes Haus hat einen Abstellraum), und bei der Abreisereinigung vor der Anreise aufstellen. Nicht vorhanden: heute Guest Communication Bescheid geben.',
      },
      guestLabel: {
        en: 'We check that it is ready in the apartment when you arrive',
        de: 'Wir sorgen dafür, dass er bei Ihrer Ankunft in der Wohnung bereitsteht',
      },
      priority: 'normal',
      due: { kind: 'before_next_checkin', bufferHours: 1 },
      needsAccess: true,
      actFirst: false,
      equipment: ['equipment.travel_cot.location', 'equipment.baby_cot.location', 'equipment.high_chair.location', 'storage.description'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'bring_during_stay',
      // In the flat and either not found where the data says, or the flat lists no such item (also bedding, iron).
      when: allOf(known(ITEM), inHouse, anyOf(is(FOUND, false), not(listedInFlat))),
      team: 'cleaning',
      skill: 'supplies',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest in the flat needs the item named in the case and it is not there – bring it (from the building storage or the partner’s stock) and set it up; announce the visit. Not available at all: tell Guest Communication today.',
        de: 'Gast in der Wohnung braucht den im Fall genannten Gegenstand und er ist nicht da – bringen (aus dem Abstellraum des Hauses oder vom Lager des Partners) und aufstellen; Besuch ankündigen. Gar nicht vorhanden: heute Guest Communication Bescheid geben.',
      },
      guestLabel: { en: 'Our cleaning team brings it to you', de: 'Unser Reinigungsteam bringt ihn Ihnen' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 8 },
      needsAccess: true,
      actFirst: false,
      equipment: ['storage.description'],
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
      'that the item is there before the unit data or the cleaning partner says so',
      'a delivery time the cleaning partner has not confirmed',
    ],
    tone: 'warm; families with small children plan their arrival around this',
  },

  handoverWhen: [],
}
