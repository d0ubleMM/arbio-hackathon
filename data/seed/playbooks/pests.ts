import type { Condition, Playbook } from '@core/contracts'
import {
  allOf,
  anyOf,
  BOOKED_OWN_STAY,
  bookedOwnStayFact,
  findReplacementFlat,
  is,
  isOneOf,
  neverSayAnywhere,
  NIGHTS_AFFECTED,
  ownerMatter,
  WANTS_TO_MOVE,
  wantsToMoveFact,
} from './shared'

/**
 * Pests: bed bugs, cockroaches, mice, ants, wasps. HOW_WE_WORK has no written process ("Not covered here").
 *
 * Bed bugs (S11, Stadtbahn Studio, Vienna) are the hard case: pest control needs two visits 14 days apart
 * (people.json, the Vienna pest control company), the flat is blocked for the next guests until the first
 * treatment, the guest is moved or refunded, and the cleaner must not carry anything to other flats. The
 * owner of that flat wants to decide himself who comes and insists that nobody enters without him
 * (knowledge "Stadtbahn Studio: working with the owner"; the mattress is his): Property Management agrees it
 * with him. A guest who booked a hotel herself and asks us to pay for it (S11) is a person's decision.
 */

const KIND = 'pests.kind'
const SEEN = 'pests.seen'
const BITES = 'pests.bites'
const OWNER_CONDITIONS = 'pests.owner_conditions'

const bedBugs: Condition = allOf(is(KIND, 'bed_bugs'), anyOf(is(SEEN, true), is(BITES, true)))
const otherInsects: Condition = allOf(isOneOf(KIND, ['cockroaches', 'mice_or_rats']), is(SEEN, true))
const minorPests: Condition = allOf(isOneOf(KIND, ['ants', 'wasps', 'other']), is(SEEN, true))

export const pestsPlaybook: Playbook = {
  id: 'pests',
  version: 1,
  category: 'pests',
  title: { en: 'Pests in the apartment', de: 'Ungeziefer in der Wohnung' },
  description:
    'Insects or animals in the apartment: bed bugs (bites after the night, small brown bugs at the mattress seams), cockroaches, mice or rats, ants, wasps. Also when the guest will not sleep there again because of them.',
  examples: [
    'I woke up with itchy red bites and saw small brown bugs at the seam of the mattress.',
    'I think these are bed bugs, I will not sleep there another night.',
    'Here are photos of the bites and the bugs.',
    'Wir haben Kakerlaken in der Küche gesehen.',
    'There is a mouse in the apartment.',
    'Überall in der Küche sind Ameisen.',
    'Hay chinches en la cama.',
    'Il y a des punaises de lit.',
    'Ci sono cimici nel letto.',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: KIND,
      type: 'enum',
      options: ['bed_bugs', 'cockroaches', 'mice_or_rats', 'ants', 'wasps', 'other'],
      description:
        'Which pest. bed_bugs: bites after sleeping and/or small flat brown bugs or dark spots at mattress seams or the bed frame. cockroaches. mice_or_rats: animals, droppings or gnawed food. ants. wasps (a nest). other: any other insect.',
      source: 'guest',
      askGuest: { en: 'What exactly did you see?', de: 'Was genau haben Sie gesehen?' },
      summary: { en: 'Pest: {{value}}', de: 'Ungeziefer: {{value}}' },
      optionLabels: {
        bed_bugs: { en: 'Bed bugs', de: 'Bettwanzen' },
        cockroaches: { en: 'Cockroaches', de: 'Kakerlaken' },
        mice_or_rats: { en: 'Mice or rats', de: 'Mäuse oder Ratten' },
        ants: { en: 'Ants', de: 'Ameisen' },
        wasps: { en: 'Wasps', de: 'Wespen' },
        other: { en: 'Other insects', de: 'Andere Insekten' },
      },
      requiredFor: ['plan'],
    },
    {
      key: SEEN,
      type: 'boolean',
      description: 'true if the guest saw the animals or insects themselves, or a photo shows them. Leave unset otherwise.',
      source: 'media',
      askGuest: {
        en: 'Could you send me a photo of what you found, if you can do so without touching it?',
        de: 'Könnten Sie mir ein Foto davon schicken, wenn das geht, ohne es anzufassen?',
      },
      summary: { en: 'Seen: {{value}}', de: 'Gesehen: {{value}}' },
      requiredFor: [],
    },
    {
      key: BITES,
      type: 'boolean',
      description: 'true if the guest has bites or itchy red marks after sleeping in the apartment. Leave unset otherwise.',
      source: 'guest',
      summary: { en: 'Bites after the night: {{value}}', de: 'Stiche nach der Nacht: {{value}}' },
      requiredFor: [],
    },
    {
      key: OWNER_CONDITIONS,
      type: 'text',
      description: 'Conditions the owner sets for anyone entering the apartment (e.g. "call him first, he wants to decide who comes"), from the unit data or the knowledge store.',
      source: 'unit_attribute',
      attributeKey: 'owner.entry_conditions',
      summary: { en: 'Owner’s conditions: {{value}}', de: 'Bedingungen des Eigentümers: {{value}}' },
      requiredFor: [],
    },
    wantsToMoveFact,
    bookedOwnStayFact,
  ],

  selfHelp: [
    {
      id: 'contain_bed_bugs',
      when: is(KIND, 'bed_bugs'),
      instruction: {
        en: 'Please do not take bedding, pillows or towels from the apartment with you. Pack your own clothes in closed bags; as soon as you can, wash them at 60 °C or put them in a dryer on hot for half an hour. Please keep your suitcase off the bed and the floor near the bed.',
        de: 'Bitte nehmen Sie keine Bettwäsche, Kissen oder Handtücher aus der Wohnung mit. Packen Sie Ihre eigene Kleidung in geschlossene Beutel; waschen Sie sie, sobald Sie können, bei 60 °C oder geben Sie sie eine halbe Stunde heiß in einen Trockner. Bitte stellen Sie Ihren Koffer nicht aufs Bett und nicht auf den Boden neben dem Bett.',
      },
      requiresAttributes: [],
      maxAttempts: 1,
      liveCoachable: false,
    },
    {
      id: 'store_food_closed',
      when: isOneOf(KIND, ['ants', 'cockroaches', 'mice_or_rats']),
      instruction: {
        en: 'Until the pest control has been, please keep food in closed containers or the fridge and take the rubbish out in the evening.',
        de: 'Bis die Schädlingsbekämpfung da war, bewahren Sie Lebensmittel bitte in geschlossenen Behältern oder im Kühlschrank auf und bringen Sie den Müll abends hinaus.',
      },
      requiresAttributes: [],
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [
    {
      id: 'pest_photos',
      description: { en: 'Photos of the insects or animals, their traces and where they were found', de: 'Fotos der Tiere, ihrer Spuren und wo sie gefunden wurden' },
      kind: 'still',
      required: true,
      hint: { en: 'For bed bugs: the mattress seam and the bed frame, close up.', de: 'Bei Bettwanzen: Matratzennaht und Bettrahmen, aus der Nähe.' },
    },
    {
      id: 'bite_photos',
      description: { en: 'Photos of the bites (optional)', de: 'Fotos der Stiche (freiwillig)' },
      kind: 'still',
      required: false,
    },
  ],

  work: [
    {
      id: 'bed_bug_treatment',
      when: bedBugs,
      team: 'maintenance',
      skill: 'pest_control',
      scopeLevel: 'unit',
      title: {
        en: 'Bed bugs – pest control in two visits about 14 days apart; first visit as soon as possible, second booked at the same time. Report both dates to Guest Communication and Central Ops. Only after Property Management agreed the company and the dates with the owner.',
        de: 'Bettwanzen – Schädlingsbekämpfung in zwei Einsätzen im Abstand von etwa 14 Tagen; erster Einsatz so bald wie möglich, zweiter gleich mitbuchen. Beide Termine an Guest Communication und Central Ops melden. Erst nachdem Property Management Firma und Termine mit dem Eigentümer abgestimmt hat.',
      },
      guestLabel: { en: 'We have the apartment treated by pest control', de: 'Wir lassen die Wohnung von einer Schädlingsbekämpfung behandeln' },
      priority: 'high',
      due: { kind: 'asap' },
      needsAccess: true,
      actFirst: false,
      equipment: ['owner.entry_conditions'],
      blockOnMissingEquipment: false,
      evidence: ['pest_photos', 'bite_photos'],
      likelyParts: [{ en: 'Mattress and bed linen may have to be replaced (they belong to the owner in some flats)', de: 'Matratze und Bettwäsche müssen eventuell ersetzt werden (gehören in manchen Wohnungen dem Eigentümer)' }],
    },
    {
      id: 'block_unit_for_pests',
      when: bedBugs,
      team: 'central_ops',
      skill: 'calendar',
      scopeLevel: 'unit',
      title: {
        en: 'Bed bugs – block the calendar from now until the first treatment is confirmed done; move or rebook the next guests in time and tell Guest Communication who is affected',
        de: 'Bettwanzen – Kalender ab sofort bis zur bestätigten ersten Behandlung sperren; die nächsten Gäste rechtzeitig umbuchen und Guest Communication sagen, wer betroffen ist',
      },
      guestLabel: { en: 'No new guests stay in this apartment until it is treated', de: 'Bis zur Behandlung wohnen keine neuen Gäste in dieser Wohnung' },
      priority: 'high',
      due: { kind: 'asap' },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'cleaning_bed_bug_precautions',
      when: bedBugs,
      team: 'cleaning',
      skill: 'pest_precautions',
      scopeLevel: 'unit',
      title: {
        en: 'Bed bugs – no regular cleaning before the treatment. Do not take linen, towels or equipment from this flat to any other flat; bag everything that leaves the flat, wash at 60 °C',
        de: 'Bettwanzen – keine reguläre Reinigung vor der Behandlung. Keine Wäsche, Handtücher oder Geräte aus dieser Wohnung in andere Wohnungen bringen; alles, was die Wohnung verlässt, in Säcken, bei 60 °C waschen',
      },
      guestLabel: { en: 'Our cleaning team takes special precautions', de: 'Unser Reinigungsteam trifft besondere Vorkehrungen' },
      priority: 'high',
      due: { kind: 'asap' },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    ownerMatter({
      id: 'agree_pest_control_with_owner',
      when: anyOf(bedBugs, otherInsects),
      what: {
        en: 'Pests in the apartment – agree the pest control company, the dates and access with the owner (some owners want to choose the company and be present), and about replacing the owner’s mattress or linen',
        de: 'Ungeziefer in der Wohnung – Schädlingsbekämpfer, Termine und Zutritt mit dem Eigentümer abstimmen (manche Eigentümer wollen die Firma selbst wählen und dabei sein), ebenso den Ersatz von Matratze oder Bettwäsche des Eigentümers',
      },
      equipment: ['owner.entry_conditions'],
    }),
    findReplacementFlat({
      when: allOf(bedBugs, is(WANTS_TO_MOVE, true)),
      reason: { en: 'bed bugs', de: 'Bettwanzen' },
    }),
    {
      id: 'pest_control',
      when: otherInsects,
      team: 'maintenance',
      skill: 'pest_control',
      scopeLevel: 'unit',
      title: {
        en: 'Cockroaches, mice or rats – pest control inspection and treatment; check whether neighbouring flats are affected',
        de: 'Kakerlaken, Mäuse oder Ratten – Begutachtung und Behandlung durch Schädlingsbekämpfung; prüfen, ob Nachbarwohnungen betroffen sind',
      },
      guestLabel: { en: 'We have the apartment treated by pest control', de: 'Wir lassen die Wohnung von einer Schädlingsbekämpfung behandeln' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 48 },
      needsAccess: true,
      actFirst: false,
      equipment: ['owner.entry_conditions'],
      blockOnMissingEquipment: false,
      evidence: ['pest_photos'],
    },
    {
      id: 'minor_pest_check',
      when: minorPests,
      team: 'local_ops',
      skill: 'on_site_check',
      scopeLevel: 'unit',
      title: {
        en: 'Ants, wasps or other insects – check on site, set bait or remove a nest, call pest control if needed',
        de: 'Ameisen, Wespen oder andere Insekten – vor Ort prüfen, Köder auslegen oder Nest entfernen lassen, bei Bedarf Schädlingsbekämpfung rufen',
      },
      guestLabel: { en: 'Someone from our local team takes care of it', de: 'Jemand aus unserem Team vor Ort kümmert sich darum' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: true,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: ['pest_photos'],
    },
  ],

  compensation: [
    {
      id: 'comp_bed_bugs',
      // Assumption to confirm with the mentors: the affected nights back in full. A move or a cancellation is decided separately.
      when: bedBugs,
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 100, nightsFact: NIGHTS_AFFECTED },
      offer: 'proactive',
    },
    {
      id: 'comp_pests',
      // Assumption: 20 % per affected night for cockroaches or mice.
      when: otherInsects,
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 20, nightsFact: NIGHTS_AFFECTED },
      offer: 'on_request',
    },
  ],

  systemActions: [],

  media: { purpose: 'damage', request: 'always', offerLiveSessionWhenUnclear: false },

  guestMessaging: {
    neverSay: [
      ...neverSayAnywhere,
      'that the guest brought the bed bugs',
      'what the owner said or wants, or any dispute about entering the flat',
      'that we will pay for a hotel the guest booked, before a person has decided',
      'medical advice beyond seeing a doctor or a pharmacy for the bites',
    ],
    tone: 'take it seriously and believe the guest; no doubt about what they saw',
  },

  handoverWhen: [is(BOOKED_OWN_STAY, true)],
}
