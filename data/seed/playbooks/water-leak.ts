import type { Condition, Playbook } from '@core/contracts'
import {
  allOf,
  anyOf,
  BOOKED_OWN_STAY,
  bookedOwnStayFact,
  callBuildingManagement,
  is,
  isOneOf,
  neverSayAnywhere,
  NIGHTS_AFFECTED,
  not,
  OTHERS_AFFECTED,
  othersAffectedFact,
  ownerMatter,
  unknown,
  WATER_ON_FLOOR,
  waterOnFloorFact,
} from './shared'

/**
 * Water where it does not belong: an emergency. Act first, summarise afterwards.
 *
 * HOW_WE_WORK #11, step 2: work out within minutes whether it is the building (water from the ceiling,
 * neighbours affected) or only this flat. Only this flat goes the normal repair way, but as an emergency:
 * the plumber is dispatched before the guest confirms a plan. Water from the ceiling comes from above: the
 * building management and the neighbours above, never our technician in someone else's flat. The main valve
 * location comes from the unit data (water.main_valve_location, e.g. Garden Flat 02: under the kitchen sink).
 */

const SOURCE = 'water.leak_source'
const STILL_RUNNING = 'water.still_running'
const STOPPED = 'water.stopped'
const NEAR_ELECTRICS = 'water.near_electrics'
/** Unit data. Only one flat of the pack records it (Garden Flat 02), so the playbook needs a fallback. */
const MAIN_VALVE = 'water.main_valve_location'

const mayCloseMainValve: Condition = allOf(is(STILL_RUNNING, true), not(is(SOURCE, 'ceiling')), not(is(NEAR_ELECTRICS, true)))

const fromAbove: Condition = anyOf(is(SOURCE, 'ceiling'), is(OTHERS_AFFECTED, true))
const inThisFlat: Condition = allOf(isOneOf(SOURCE, ['pipe_or_fitting', 'appliance', 'toilet', 'drain_overflow', 'not_sure']), not(is(OTHERS_AFFECTED, true)))
const leaking: Condition = anyOf(is(WATER_ON_FLOOR, true), is(STILL_RUNNING, true))

export const waterLeakPlaybook: Playbook = {
  id: 'water_leak',
  version: 1,
  category: 'water_leak',
  title: { en: 'Water leak', de: 'Wasserschaden' },
  description:
    'Water is where it should not be: on the floor, running out of a pipe, a toilet, an appliance or a cabinet, or coming through the ceiling or a wall. An emergency. A tap that only drips into the basin is the tap playbook.',
  examples: [
    'Es läuft Wasser aus der Decke im Bad!',
    'Water is coming through the ceiling.',
    'The kitchen floor is flooded, water comes from under the sink.',
    'Die Waschmaschine läuft aus, alles ist nass.',
    'The toilet keeps overflowing.',
    'Unter dem Waschbecken tropft es aus dem Rohr, der Schrank ist voller Wasser.',
    'There is a wet patch on the wall that keeps growing.',
    'Hay agua por todo el suelo del baño.',
    "Il y a une fuite d'eau, le sol est inondé.",
    "C'è una perdita d'acqua dal soffitto.",
  ],
  safety: {
    emergency: true,
    alwaysHuman: false,
    guestSafetyNote: {
      en: 'Please stay away from sockets, lamps and devices that are wet or near the water, and do not touch the fuse box if you would have to stand in water. If anyone is in danger, call 112 first.',
      de: 'Bitte halten Sie Abstand zu Steckdosen, Lampen und Geräten, die nass sind oder nahe am Wasser liegen, und fassen Sie den Sicherungskasten nicht an, wenn Sie dafür im Wasser stehen müssten. Ist jemand in Gefahr, rufen Sie bitte zuerst 112 an.',
    },
  },

  facts: [
    {
      key: SOURCE,
      type: 'enum',
      options: ['ceiling', 'pipe_or_fitting', 'appliance', 'toilet', 'drain_overflow', 'not_sure'],
      description:
        'Where the water comes from. ceiling: through the ceiling or a wall from above or from a neighbour. pipe_or_fitting: a pipe, a hose or the connection under a basin. appliance: the washing machine or the dishwasher. toilet: the toilet or its cistern. drain_overflow: a basin, shower or bathtub overflows or its drain backs up. not_sure: the guest cannot tell.',
      source: 'guest',
      askGuest: { en: 'Where is the water coming from?', de: 'Woher kommt das Wasser?' },
      summary: { en: 'Water comes from: {{value}}', de: 'Das Wasser kommt: {{value}}' },
      optionLabels: {
        ceiling: { en: 'from the ceiling or a wall', de: 'aus der Decke oder Wand' },
        pipe_or_fitting: { en: 'from a pipe or connection', de: 'aus einem Rohr oder Anschluss' },
        appliance: { en: 'from an appliance', de: 'aus einem Gerät' },
        toilet: { en: 'from the toilet', de: 'aus der Toilette' },
        drain_overflow: { en: 'from an overflowing drain', de: 'aus einem überlaufenden Abfluss' },
        not_sure: { en: 'not sure yet', de: 'noch unklar' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    waterOnFloorFact([]),
    {
      key: STILL_RUNNING,
      type: 'boolean',
      description: 'true if water is still coming out right now. false if it has stopped. Leave unset if not said.',
      source: 'guest',
      askGuest: { en: 'Is water still coming out right now?', de: 'Kommt gerade noch Wasser nach?' },
      summary: { en: 'Water still running: {{value}}', de: 'Wasser läuft noch: {{value}}' },
      requiredFor: ['self_help'],
    },
    {
      key: STOPPED,
      type: 'boolean',
      description:
        'true if the guest closed a valve or the water stopped by itself and no more water comes. false if it keeps coming after the valve was closed. Leave unset otherwise.',
      source: 'guest',
      summary: { en: 'Water stopped: {{value}}', de: 'Wasser gestoppt: {{value}}' },
      requiredFor: [],
    },
    {
      key: NEAR_ELECTRICS,
      type: 'boolean',
      description:
        'true if water reaches or drips onto sockets, lamps, the fuse box or electric devices, or comes out of a ceiling light. false if the guest says it does not. Leave unset otherwise.',
      source: 'guest',
      askGuest: {
        en: 'Is the water anywhere near sockets, lamps or electric devices?',
        de: 'Ist das Wasser in der Nähe von Steckdosen, Lampen oder elektrischen Geräten?',
      },
      summary: { en: 'Water near electrics: {{value}}', de: 'Wasser in der Nähe von Elektrik: {{value}}' },
      requiredFor: ['self_help'],
    },
    {
      key: MAIN_VALVE,
      type: 'text',
      description: 'Where the main water valve of the apartment is, from the unit data.',
      source: 'unit_attribute',
      attributeKey: 'water.main_valve_location',
      summary: { en: 'Main water valve: {{value}}', de: 'Hauptwasserhahn: {{value}}' },
      requiredFor: [],
    },
    othersAffectedFact,
    bookedOwnStayFact,
  ],

  selfHelp: [
    {
      id: 'close_main_valve',
      when: mayCloseMainValve,
      instruction: {
        en: 'Please close the main water valve now: {{unit.water.main_valve_location}}. Turn it clockwise until it stops (a lever: turn it across the pipe). Water in the whole apartment is then off until the plumber has been.',
        de: 'Bitte schließen Sie jetzt den Hauptwasserhahn: {{unit.water.main_valve_location}}. Drehen Sie ihn im Uhrzeigersinn bis zum Anschlag (ein Hebel: quer zum Rohr stellen). Dann ist das Wasser in der ganzen Wohnung abgestellt, bis der Installateur da war.',
      },
      requiresAttributes: ['water.main_valve_location'],
      successCheck: { en: 'No more water comes out.', de: 'Es kommt kein Wasser mehr nach.' },
      resolves: { fact: STOPPED, value: true },
      maxAttempts: 1,
      liveCoachable: true,
    },
    {
      id: 'find_and_close_main_valve',
      // Nine of ten flats in the pack have no main valve location on record; the water must still be stopped.
      when: allOf(mayCloseMainValve, unknown(MAIN_VALVE)),
      instruction: {
        en: 'Please close the main water valve of the apartment now. It is usually under the kitchen sink, in the bathroom next to the water meter, or behind a small panel in the wall. Turn it clockwise until it stops (a lever: turn it across the pipe). If you cannot find it within a few minutes, tell me, and put towels and a bucket under the water.',
        de: 'Bitte schließen Sie jetzt den Hauptwasserhahn der Wohnung. Er sitzt meist unter der Küchenspüle, im Bad neben der Wasseruhr oder hinter einer kleinen Klappe in der Wand. Drehen Sie ihn im Uhrzeigersinn bis zum Anschlag (ein Hebel: quer zum Rohr stellen). Wenn Sie ihn nicht innerhalb weniger Minuten finden, sagen Sie mir Bescheid und legen Sie Handtücher und einen Eimer unter das Wasser.',
      },
      requiresAttributes: [],
      successCheck: { en: 'No more water comes out.', de: 'Es kommt kein Wasser mehr nach.' },
      resolves: { fact: STOPPED, value: true },
      maxAttempts: 1,
      liveCoachable: true,
    },
    {
      id: 'close_appliance_tap',
      when: allOf(is(STILL_RUNNING, true), is(SOURCE, 'appliance'), not(is(NEAR_ELECTRICS, true))),
      instruction: {
        en: 'Please switch the machine off at its button and close the small water tap on the wall behind or next to it (turn it clockwise or across the pipe).',
        de: 'Bitte schalten Sie das Gerät an seiner Taste aus und schließen Sie den kleinen Wasserhahn an der Wand dahinter oder daneben (im Uhrzeigersinn oder quer zum Rohr drehen).',
      },
      requiresAttributes: [],
      successCheck: { en: 'No more water comes out of the machine.', de: 'Aus dem Gerät kommt kein Wasser mehr.' },
      resolves: { fact: STOPPED, value: true },
      maxAttempts: 1,
      liveCoachable: true,
    },
    {
      id: 'close_toilet_valve',
      when: allOf(is(STILL_RUNNING, true), is(SOURCE, 'toilet')),
      instruction: {
        en: 'Behind or next to the toilet there is a small valve on the pipe to the cistern. Please turn it clockwise until it stops. Do not flush again for now.',
        de: 'Hinter oder neben der Toilette sitzt ein kleines Ventil an der Leitung zum Spülkasten. Bitte drehen Sie es im Uhrzeigersinn bis zum Anschlag zu. Bitte vorerst nicht mehr spülen.',
      },
      requiresAttributes: [],
      successCheck: { en: 'The cistern stops filling and no more water runs over.', de: 'Der Spülkasten füllt sich nicht mehr, und es läuft nichts mehr über.' },
      resolves: { fact: STOPPED, value: true },
      maxAttempts: 1,
      liveCoachable: true,
    },
    {
      id: 'catch_water_from_above',
      // Stops nothing: the source is above, where only the building management and the neighbours can act.
      when: allOf(is(SOURCE, 'ceiling'), not(is(NEAR_ELECTRICS, true))),
      instruction: {
        en: 'Please put a bucket or a pot under the spot, lay towels around it and move your belongings and any devices away from the wet area. We are taking care of the cause above you.',
        de: 'Bitte stellen Sie einen Eimer oder Topf unter die Stelle, legen Sie Handtücher darum und räumen Sie Ihre Sachen und Geräte aus dem nassen Bereich. Um die Ursache über Ihnen kümmern wir uns.',
      },
      requiresAttributes: [],
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [
    {
      id: 'leak_overview',
      description: { en: 'Overview of the wet area and where the water comes from', de: 'Überblick über die nasse Stelle und woher das Wasser kommt' },
      kind: 'still',
      required: false,
      hint: { en: 'One photo from a few steps away, with the light on.', de: 'Ein Foto aus ein paar Schritten Abstand, bei Licht.' },
    },
    {
      id: 'leak_clip',
      description: { en: 'Short video of the water running', de: 'Kurzes Video des laufenden Wassers' },
      kind: 'clip',
      required: false,
      hint: { en: 'Ten seconds are enough.', de: 'Zehn Sekunden genügen.' },
    },
  ],

  work: [
    {
      id: 'stop_leak_in_flat',
      when: allOf(leaking, inThisFlat),
      team: 'maintenance',
      skill: 'plumbing',
      scopeLevel: 'unit',
      title: {
        en: 'EMERGENCY: water leak inside the apartment – stop it and repair (main valve: see equipment; check whether the guest closed it)',
        de: 'NOTFALL: Wasserschaden in der Wohnung – stoppen und instand setzen (Hauptwasserhahn: siehe Ausstattung; prüfen, ob der Gast ihn geschlossen hat)',
      },
      guestLabel: { en: 'We are sending a plumber right away', de: 'Wir schicken sofort einen Installateur' },
      priority: 'emergency',
      due: { kind: 'asap' },
      needsAccess: true,
      actFirst: true,
      equipment: ['water.main_valve_location', 'water.description', 'fusebox.location'],
      blockOnMissingEquipment: false,
      evidence: ['leak_overview', 'leak_clip'],
    },
    callBuildingManagement({
      id: 'call_building_management_leak',
      when: allOf(leaking, fromAbove),
      what: {
        en: 'EMERGENCY: water comes from above or several flats are affected – also ring the neighbours above via the building management',
        de: 'NOTFALL: Wasser kommt von oben oder mehrere Wohnungen sind betroffen – über die Hausverwaltung auch die Nachbarn darüber erreichen',
      },
      guestLabel: { en: 'We are alerting the building management right away', de: 'Wir alarmieren sofort die Hausverwaltung' },
      priority: 'emergency',
      actFirst: true,
    }),
    {
      id: 'on_call_lead_leak',
      // HOW_WE_WORK #11, step 1: if anyone is in danger, Guest Communication calls the Property Management lead on duty.
      when: allOf(leaking, is(NEAR_ELECTRICS, true)),
      team: 'local_ops',
      skill: 'on_call_lead',
      scopeLevel: 'unit',
      title: {
        en: 'EMERGENCY: water near electrics – Property Management lead on duty calls the guest now and decides about switching off power and an emergency electrician',
        de: 'NOTFALL: Wasser an der Elektrik – diensthabende Leitung Property Management ruft den Gast sofort an und entscheidet über Stromabschaltung und Elektro-Notdienst',
      },
      guestLabel: { en: 'Someone from our team calls you right away', de: 'Jemand aus unserem Team ruft Sie sofort an' },
      priority: 'emergency',
      due: { kind: 'asap' },
      needsAccess: false,
      actFirst: true,
      equipment: ['fusebox.location', 'electrical.description'],
      blockOnMissingEquipment: false,
      evidence: ['leak_overview'],
    },
    {
      ...ownerMatter({
        id: 'assess_water_damage',
        when: is(WATER_ON_FLOOR, true),
        what: {
          en: 'After the water leak: check floors, walls and the ceiling below for damage, dry out, take photos for the insurance and inform the owner',
          de: 'Nach dem Wasserschaden: Böden, Wände und die Decke darunter auf Schäden prüfen, trocknen, Fotos für die Versicherung machen und den Eigentümer informieren',
        },
        equipment: ['water.description'],
      }),
      evidence: ['leak_overview'],
    },
  ],

  compensation: [
    {
      id: 'comp_water_leak',
      // Assumption to confirm with the mentors: 20 % per night while the flat is wet or without water.
      when: is(WATER_ON_FLOOR, true),
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 20, nightsFact: NIGHTS_AFFECTED },
      offer: 'on_request',
    },
  ],

  systemActions: [],

  media: { purpose: 'damage', request: 'when_unclear', offerLiveSessionWhenUnclear: true },

  guestMessaging: {
    neverSay: [
      ...neverSayAnywhere,
      'instructions to open walls, ceilings, panels or pipes, or to touch wet electrics',
      'that the guest or the neighbours caused the leak',
      'anything about insurance or who pays for the damage',
    ],
    tone: 'calm, short, one instruction at a time; first what keeps people safe, then what stops the water',
  },

  // Water and electricity together, or a guest arranging other accommodation: a person decides.
  handoverWhen: [is(NEAR_ELECTRICS, true), is(BOOKED_OWN_STAY, true)],

  incident: { mergeScope: 'building', minReports: 2, withinHours: 6 },
}
