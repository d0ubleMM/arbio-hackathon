import type { Condition, FactSpec, Playbook, TicketPriority, WorkRule } from '@core/contracts'
import { allOf, always, anyOf, euros, is, isOneOf, known, neverSayAnywhere, not, unknown, WATER_ON_FLOOR, waterOnFloorFact } from './shared'

/**
 * A household appliance does not work: washing machine, dryer, dishwasher, oven or stove, fridge, coffee
 * machine.
 *
 * units.json keeps a status per equipment item (operational, out_of_order, maintenance, not_available,
 * to_be_replaced), mapped to equipment.<slug>.status. S05: the Kanalblick Loft's Miele washing machine has
 * been out of order since 20 November (spare part ordered, no date), there is a paper saying "defekt" on it,
 * and the automatic reply still told the arriving group there is one. So:
 * - a machine already out of order on record gets no second repair ticket; Property Management chases the
 *   open repair and its spare part, and Central Ops corrects what guests are told until it works again;
 * - a guest who was promised a working machine gets the laundromat alternative and a review if they request compensation;
 * - otherwise a technician at unit scope, with brand, model and error code on the ticket.
 * A machine that leaks onto the floor is a water leak: a person takes over.
 */

const KIND = 'appliance.kind'
const SYMPTOM = 'appliance.symptom'
const ERROR_CODE = 'appliance.error_code'
const RESTORED = 'appliance.restored'
const PROMISED = 'appliance.promised_to_guest'
/** Set by the proactive layer: the machine is out of order on record and this guest relies on it (S05). */
const NEEDED = 'appliance.broken_item_needed'

const NOT_WORKING_STATUSES = ['out_of_order', 'maintenance', 'not_available', 'to_be_replaced']
const EQUIPMENT_STATUSES = ['operational', ...NOT_WORKING_STATUSES]

/** Appliances whose status units.json records. Their slug is the equipment slug of to-reference.ts. */
/** English name, and the German name as subject (nominative) and after "für" (accusative). */
interface ApplianceName {
  en: string
  deNom: string
  deAcc: string
}

const RECORDED = {
  washing_machine: { en: 'washing machine', deNom: 'Die Waschmaschine', deAcc: 'die Waschmaschine' },
  dryer: { en: 'dryer', deNom: 'Der Trockner', deAcc: 'den Trockner' },
  dishwasher: { en: 'dishwasher', deNom: 'Der Geschirrspüler', deAcc: 'den Geschirrspüler' },
} as const satisfies Record<string, ApplianceName>
type RecordedKind = keyof typeof RECORDED

const statusFactKey = (kind: RecordedKind): string => `appliance.${kind}_status`

const reportedBroken: Condition = anyOf(is(RESTORED, false), is(SYMPTOM, 'marked_defect'))

function statusFact(kind: RecordedKind): FactSpec {
  return {
    key: statusFactKey(kind),
    type: 'enum',
    options: EQUIPMENT_STATUSES,
    description: `Status of the ${RECORDED[kind].en} in the unit data. out_of_order, maintenance, not_available or to_be_replaced mean it is already known not to work.`,
    source: 'unit_attribute',
    attributeKey: `equipment.${kind}.status`,
    summary: { en: `Status of the ${RECORDED[kind].en} on record: {{value}}`, de: `Hinterlegter Zustand (${RECORDED[kind].deAcc}): {{value}}` },
    optionLabels: {
      operational: { en: 'working', de: 'funktioniert' },
      out_of_order: { en: 'out of order', de: 'defekt' },
      maintenance: { en: 'being repaired', de: 'in Reparatur' },
      not_available: { en: 'not available', de: 'nicht vorhanden' },
      to_be_replaced: { en: 'to be replaced', de: 'wird ersetzt' },
    },
    requiredFor: [],
  }
}

const knownBroken = (kind: RecordedKind): Condition => isOneOf(statusFactKey(kind), NOT_WORKING_STATUSES)

const equipmentOf = (slug: string): string[] => [
  `equipment.${slug}.brand`,
  `equipment.${slug}.model`,
  `equipment.${slug}.location`,
  `equipment.${slug}.note`,
]

function repairRule(input: {
  slug: string
  kind: string
  name: ApplianceName
  when: Condition
  priority: TicketPriority
  due: WorkRule['due']
}): WorkRule {
  return {
    id: `repair_${input.slug}`,
    when: allOf(is(KIND, input.kind), reportedBroken, input.when),
    team: 'maintenance',
    skill: 'appliances',
    scopeLevel: 'unit',
    title: {
      en: `${capitalised(input.name.en)} does not work: diagnose and repair (brand, model and error code: see equipment and facts; set the equipment status if it cannot be fixed on the spot)`,
      de: `${input.name.deNom} funktioniert nicht: Fehler finden und instand setzen (Marke, Modell und Fehlercode: siehe Ausstattung und Fakten; Gerätestatus setzen, falls es nicht sofort zu beheben ist)`,
    },
    guestLabel: { en: `We send a technician for the ${input.name.en}`, de: `Wir schicken einen Techniker für ${input.name.deAcc}` },
    priority: input.priority,
    due: input.due,
    needsAccess: true,
    actFirst: false,
    equipment: equipmentOf(input.slug),
    blockOnMissingEquipment: false,
    evidence: ['appliance_display', 'appliance_type_plate'],
  }
}

/** A recorded appliance already known to be broken: chase the open repair instead of opening a second one. */
function chaseRule(kind: RecordedKind): WorkRule {
  const name = RECORDED[kind]
  return {
    id: `chase_${kind}_repair`,
    when: allOf(is(KIND, kind), knownBroken(kind)),
    team: 'local_ops',
    skill: 'repairs',
    scopeLevel: 'unit',
    title: {
      en: `${capitalised(name.en)} is already marked out of order and a guest needs it now: chase the open repair job and the spare part, get a date, tell Guest Communication`,
      de: `${name.deNom} ist bereits als defekt markiert und ein Gast braucht das Gerät jetzt: offenen Reparaturauftrag und Ersatzteil nachverfolgen, Termin einholen, Guest Communication informieren`,
    },
    guestLabel: { en: `We are pushing the repair of the ${name.en}`, de: `Wir treiben die Reparatur für ${name.deAcc} voran` },
    priority: 'normal',
    due: { kind: 'within_hours', hours: 24 },
    needsAccess: false,
    actFirst: false,
    equipment: equipmentOf(kind),
    blockOnMissingEquipment: false,
    evidence: [],
  }
}

/** S05: what guests were told did not match the unit data. Central Ops owns listings and channel texts. */
function correctListingRule(kind: RecordedKind): WorkRule {
  const name = RECORDED[kind]
  return {
    id: `correct_listing_${kind}`,
    when: allOf(is(KIND, kind), knownBroken(kind), is(PROMISED, true)),
    team: 'central_ops',
    skill: 'listings',
    scopeLevel: 'unit',
    title: {
      en: `Guests were told there is a working ${name.en}, but it is marked out of order: correct listing texts and automatic replies until it is repaired, and warn guests arriving before the repair`,
      de: `Gästen wurde ein funktionierendes Gerät zugesagt (${name.deAcc}), es ist aber als defekt markiert: Inseratstexte und automatische Antworten bis zur Reparatur korrigieren und Gäste vor der Reparatur vorwarnen`,
    },
    guestLabel: { en: 'We correct the apartment information', de: 'Wir korrigieren die Angaben zur Wohnung' },
    priority: 'high',
    due: { kind: 'asap' },
    needsAccess: false,
    actFirst: false,
    equipment: [`equipment.${kind}.status`, `equipment.${kind}.note`],
    blockOnMissingEquipment: false,
    evidence: [],
  }
}

function capitalised(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

const recordedKinds = Object.keys(RECORDED) as RecordedKind[]
const notKnownBroken = (kind: RecordedKind): Condition => not(knownBroken(kind))
/**
 * The appliance the guest reports is not one already on record as broken. Only its own status counts: a
 * dishwasher that does not start still gets the self-help steps while the washing machine is out of order.
 */
const washingMachineUnusable: Condition = allOf(
  is(KIND, 'washing_machine'),
  anyOf(knownBroken('washing_machine'), is(RESTORED, false), is(SYMPTOM, 'marked_defect')),
)
const reportedNotBrokenOnRecord: Condition = allOf(...recordedKinds.map(kind => not(allOf(is(KIND, kind), knownBroken(kind)))))

export const appliancePlaybook: Playbook = {
  id: 'appliance',
  version: 1,
  category: 'appliance',
  title: { en: 'Appliance not working', de: 'Gerät funktioniert nicht' },
  description:
    'A household appliance in the apartment does not work: washing machine, dryer, dishwasher, oven or stove, fridge or coffee machine. It does not start, shows an error, stops in the middle, does not heat or cool, is noisy, or has a note saying it is broken. Also when the guest was told there is an appliance that turns out not to work.',
  examples: [
    'Die Waschmaschine funktioniert nicht, es klebt ein Zettel „defekt“ drauf.',
    'The washing machine does not work, there is a paper on it saying defekt. You told us there is one!',
    'The dishwasher shows an error and does not start.',
    'Der Kühlschrank kühlt nicht mehr.',
    'The oven does not heat up.',
    'Der Herd geht nicht an.',
    'The washing machine stops in the middle and the drum is full of water.',
    'The coffee machine does not work.',
    'La lavadora no funciona.',
    'Le lave-vaisselle ne marche pas.',
    'La lavatrice non funziona.',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: KIND,
      type: 'enum',
      options: ['washing_machine', 'dryer', 'dishwasher', 'oven_or_stove', 'fridge', 'coffee_machine', 'other'],
      description:
        'Which appliance has the problem. washing_machine also covers a washer-dryer. oven_or_stove covers the hob. other: any other electric device of the apartment (microwave, kettle, TV, air conditioning).',
      source: 'guest',
      askGuest: { en: 'Which appliance is it?', de: 'Um welches Gerät geht es?' },
      summary: { en: 'Appliance: {{value}}', de: 'Gerät: {{value}}' },
      optionLabels: {
        washing_machine: { en: 'Washing machine', de: 'Waschmaschine' },
        dryer: { en: 'Dryer', de: 'Trockner' },
        dishwasher: { en: 'Dishwasher', de: 'Geschirrspüler' },
        oven_or_stove: { en: 'Oven or stove', de: 'Backofen oder Herd' },
        fridge: { en: 'Fridge', de: 'Kühlschrank' },
        coffee_machine: { en: 'Coffee machine', de: 'Kaffeemaschine' },
        other: { en: 'Another device', de: 'Ein anderes Gerät' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    {
      key: SYMPTOM,
      type: 'enum',
      options: ['does_not_start', 'shows_error', 'stops_midway', 'leaks', 'not_heating_or_cooling', 'noisy', 'marked_defect'],
      description:
        'What the appliance does. does_not_start: nothing happens. shows_error: an error code or warning light. stops_midway: stops during the programme, water stays in the drum. leaks: water comes out. not_heating_or_cooling: runs but does not heat or cool. noisy: loud banging or grinding. marked_defect: a note or sticker says it is broken.',
      source: 'guest',
      askGuest: { en: 'What happens when you try to use it?', de: 'Was passiert, wenn du es benutzen willst?' },
      summary: { en: 'Problem: {{value}}', de: 'Problem: {{value}}' },
      optionLabels: {
        does_not_start: { en: 'Does not start', de: 'Startet nicht' },
        shows_error: { en: 'Shows an error', de: 'Zeigt einen Fehler' },
        stops_midway: { en: 'Stops in the middle', de: 'Bleibt mittendrin stehen' },
        leaks: { en: 'Leaks water', de: 'Verliert Wasser' },
        not_heating_or_cooling: { en: 'Does not heat or cool', de: 'Heizt oder kühlt nicht' },
        noisy: { en: 'Very loud', de: 'Sehr laut' },
        marked_defect: { en: 'Marked as broken', de: 'Als defekt markiert' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    {
      key: ERROR_CODE,
      type: 'text',
      description: 'Exact error code or message on this appliance display. Use a clear reading in a submitted image or a definite first-hand report from the guest. If the only information is a guess between alternatives, a manual example or a partial reading, leave this fact unset. Keep the spelling of a confirmed reading.',
      source: 'media',
      summary: { en: 'Display shows: {{value}}', de: 'Anzeige zeigt: {{value}}' },
      requiredFor: [],
    },
    {
      key: RESTORED,
      type: 'boolean',
      description:
        'true if the guest reports that the appliance works again. false if a check failed or the guest explicitly reports a continuing fault. For a dishwasher that stopped mid-cycle, water still pooled inside together with an error currently visible on the display, or a display that has stayed dark since the stop, describes an ongoing fault even on the first report. A past programme stop by itself, a quoted error example or an untested appliance does not establish its current state: leave it unset.',
      source: 'guest',
      askGuest: { en: 'Does it work now?', de: 'Funktioniert es jetzt?' },
      summary: { en: 'Works again: {{value}}', de: 'Funktioniert wieder: {{value}}' },
      requiredFor: ['plan'],
    },
    {
      key: PROMISED,
      type: 'boolean',
      description:
        'true if the guest says they were told (by an automatic reply, the listing or a colleague) that the apartment has this appliance, or the conversation history shows such an answer. Leave unset otherwise.',
      source: 'guest',
      summary: { en: 'We had said the appliance is there: {{value}}', de: 'Wir hatten das Gerät zugesagt: {{value}}' },
      requiredFor: [],
    },
    ...recordedKinds.map(statusFact),
    waterOnFloorFact([]),
    {
      key: NEEDED,
      type: 'boolean',
      description:
        'From the unit data and the booking: true if an appliance on record as out of order is one this guest relies on (they asked about it, or the stay makes it obvious).',
      source: 'reservation',
      requiredFor: [],
    },
  ],

  selfHelp: [
    {
      id: 'check_door_and_programme',
      when: allOf(isOneOf(SYMPTOM, ['does_not_start', 'shows_error']), isOneOf(KIND, ['washing_machine', 'dryer', 'dishwasher']), reportedNotBrokenOnRecord),
      instruction: {
        en: 'Please check three things: the plug is in, the door is pressed shut until it clicks, and the water tap behind the machine is open. Then switch it off and on again and start a programme once more.',
        de: 'Prüf bitte drei Dinge: Der Stecker steckt, die Tür ist zugedrückt, bis sie einrastet, und der Wasserhahn hinter dem Gerät ist offen. Schalte es dann aus und wieder ein und starte das Programm noch einmal.',
      },
      requiresAttributes: [],
      successCheck: { en: 'The programme starts and keeps running.', de: 'Das Programm startet und läuft weiter.' },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      liveCoachable: true,
    },
    {
      id: 'check_appliance_fuse',
      when: allOf(is(SYMPTOM, 'does_not_start'), reportedNotBrokenOnRecord),
      instruction: {
        en: 'If the appliance shows no light at all, its fuse may have tripped. The fuse box is here: {{unit.fusebox.location}}. If a switch points down, push it up once.',
        de: 'Wenn das Gerät gar nicht leuchtet, ist vielleicht seine Sicherung herausgesprungen. Der Sicherungskasten ist hier: {{unit.fusebox.location}}. Zeigt ein Schalter nach unten, drück ihn einmal nach oben.',
      },
      requiresAttributes: ['fusebox.location'],
      successCheck: { en: 'The appliance lights up again.', de: 'Das Gerät leuchtet wieder.' },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      liveCoachable: true,
    },
    {
      id: 'stop_leaking_machine',
      when: is(SYMPTOM, 'leaks'),
      instruction: {
        en: 'Please stop the programme, switch the machine off and close the small water tap on the wall behind it. Lay a towel in front of the door. Please do not open the door while there is water inside.',
        de: 'Brich bitte das Programm ab, schalte das Gerät aus und schließ den kleinen Wasserhahn an der Wand dahinter. Leg ein Handtuch vor die Tür. Öffne bitte die Tür nicht, solange Wasser darin steht.',
      },
      requiresAttributes: [],
      successCheck: { en: 'No more water comes out.', de: 'Es kommt kein Wasser mehr heraus.' },
      maxAttempts: 1,
      liveCoachable: true,
    },
    {
      id: 'use_laundromat',
      // Offered once the washing machine is known not to work; the laundromat comes from the unit data or the back office.
      when: washingMachineUnusable,
      instruction: {
        en: 'Until the washing machine works again, the nearest laundromat is: {{unit.laundry.nearby_laundromat}}.',
        de: 'Bis die Waschmaschine wieder funktioniert, ist der nächste Waschsalon: {{unit.laundry.nearby_laundromat}}.',
      },
      requiresAttributes: ['laundry.nearby_laundromat'],
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [
    {
      id: 'appliance_display',
      description: { en: 'Display or control panel of the appliance with any error', de: 'Anzeige bzw. Bedienfeld des Geräts mit eventuellem Fehler' },
      kind: 'still',
      required: false,
      hint: { en: 'Close enough that the code can be read.', de: 'So nah, dass der Code lesbar ist.' },
    },
    {
      id: 'appliance_type_plate',
      description: { en: 'Type plate with brand and model', de: 'Typenschild mit Marke und Modell' },
      kind: 'still',
      required: false,
      hint: {
        en: 'Usually inside the door frame or on the back.',
        de: 'Meist im Türrahmen oder auf der Rückseite.',
      },
    },
  ],

  work: [
    ...recordedKinds.map(kind =>
      repairRule({
        slug: kind,
        kind,
        name: RECORDED[kind],
        when: notKnownBroken(kind),
        priority: 'normal',
        due: { kind: 'within_hours', hours: 48 },
      }),
    ),
    ...recordedKinds.map(chaseRule),
    ...recordedKinds.map(correctListingRule),
    {
      // S05: warn before the guest counts on it, not after the paper saying "defekt" is found.
      id: 'warn_guest_broken_appliance',
      when: is(NEEDED, true),
      team: 'guest_comms',
      skill: 'guest_support',
      scopeLevel: 'reservation',
      title: {
        en: 'An appliance this guest relies on is out of order on record: tell the guest before they count on it, correct anything we told them that said it works, say what they can use instead, and say when they will hear about the repair',
        de: 'Ein Gerät, auf das dieser Gast angewiesen ist, ist als defekt erfasst: dem Gast Bescheid geben, bevor er damit rechnet, frühere gegenteilige Auskünfte richtigstellen, sagen, was er stattdessen nutzen kann, und wann er von der Reparatur hört',
      },
      guestLabel: { en: 'We tell you what you can use instead', de: 'Wir sagen dir, was du stattdessen nutzen kannst' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 6 },
      needsAccess: false,
      actFirst: true,
      equipment: ['laundry.description', 'laundry.nearby_laundromat'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'find_laundry_alternative',
      // The pack maps no laundromat per unit (laundry.nearby_laundromat), so use_laundromat stays hidden until
      // someone has stored one. S05: five guests need clean kits for a match the next day.
      when: washingMachineUnusable,
      team: 'guest_comms',
      skill: 'guest_support',
      scopeLevel: 'reservation',
      title: {
        en: 'The washing machine cannot be used during this stay: send the guest the nearest laundromat with its opening hours (also on Sundays) or arrange a wash through the cleaning partner, and store the laundromat as unit knowledge "laundry.nearby_laundromat"',
        de: 'Die Waschmaschine ist während dieses Aufenthalts nicht nutzbar: dem Gast den nächsten Waschsalon mit Öffnungszeiten (auch sonntags) schicken oder über den Reinigungspartner eine Wäsche organisieren, und den Waschsalon als Wohnungswissen „laundry.nearby_laundromat“ speichern',
      },
      guestLabel: { en: 'We find you the nearest place to do your laundry', de: 'Wir suchen dir die nächste Möglichkeit zum Wäschewaschen heraus' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 3 },
      needsAccess: false,
      actFirst: false,
      equipment: ['laundry.description', 'laundry.nearby_laundromat'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    // A fridge that does not cool spoils food: next day at the latest (HOW_WE_WORK #7: "urgent means the next day").
    repairRule({ slug: 'fridge', kind: 'fridge', name: { en: 'fridge', deNom: 'Der Kühlschrank', deAcc: 'den Kühlschrank' }, when: always, priority: 'high', due: { kind: 'within_hours', hours: 24 } }),
    repairRule({ slug: 'oven', kind: 'oven_or_stove', name: { en: 'oven or stove', deNom: 'Backofen oder Herd', deAcc: 'Backofen oder Herd' }, when: always, priority: 'normal', due: { kind: 'within_hours', hours: 48 } }),
    repairRule({ slug: 'coffee_machine', kind: 'coffee_machine', name: { en: 'coffee machine', deNom: 'Die Kaffeemaschine', deAcc: 'die Kaffeemaschine' }, when: always, priority: 'low', due: { kind: 'before_next_checkin', bufferHours: 4 } }),
    repairRule({ slug: 'other_device', kind: 'other', name: { en: 'device', deNom: 'Das Gerät', deAcc: 'das Gerät' }, when: unknown(ERROR_CODE), priority: 'low', due: { kind: 'before_next_checkin', bufferHours: 4 } }),
    repairRule({ slug: 'other_device_with_error', kind: 'other', name: { en: 'device', deNom: 'Das Gerät', deAcc: 'das Gerät' }, when: known(ERROR_CODE), priority: 'normal', due: { kind: 'before_next_checkin', bufferHours: 4 } }),
  ],

  compensation: [
    {
      id: 'comp_promised_washing_machine',
      // Assumption to confirm with the mentors: laundromat costs for a group that was promised a working machine.
      when: allOf(is(KIND, 'washing_machine'), knownBroken('washing_machine'), is(PROMISED, true)),
      kind: 'refund',
      basis: { type: 'fixed', amount: euros(25) },
      offer: 'on_request',
    },
    {
      id: 'comp_appliance_goodwill',
      // Assumption: a small voucher when an appliance stays broken during the stay.
      when: reportedBroken,
      kind: 'voucher',
      basis: { type: 'fixed', amount: euros(15) },
      offer: 'on_request',
    },
  ],

  systemActions: [],

  media: { purpose: 'device_error', request: 'when_unclear', offerLiveSessionWhenUnclear: true },

  guestMessaging: {
    neverSay: [
      ...neverSayAnywhere,
      'instructions to open the appliance, its pump, filter or back panel, or to tilt or move it',
      'that the appliance is broken because of how the guest used it',
      'a repair date for a spare part nobody has confirmed',
    ],
    tone: 'own the mistake plainly when the guest was told something that was not true; then say what they can do today',
  },

  handoverWhen: [allOf(is(SYMPTOM, 'leaks'), is(WATER_ON_FLOOR, true))],
}
