import type { Condition, Playbook } from '@core/contracts'
import {
  allOf,
  anyOf,
  BOILER_EQUIPMENT,
  boilerDisplayFact,
  boilerEvidence,
  boilerFuseStep,
  boilerPressureWork,
  BOOKED_OWN_STAY,
  bookedOwnStayFact,
  buildingEscalation,
  callBuildingManagement,
  heatingNoticeFacts,
  errorCodeFact,
  EXPECTED_FIX,
  expectedFixFact,
  HOT_WATER_SCOPE,
  hotWaterScopeFact,
  is,
  isOneOf,
  neverSayAnywhere,
  NIGHTS_AFFECTED,
  not,
  othersAffectedFact,
  readBoilerDisplayStep,
  resetBoilerOnceStep,
  resetTriedTodayFact,
  smallChildFact,
  unknown,
} from './shared'

/**
 * No or too little hot water, where the heating is not the main complaint.
 *
 * Who runs the hot water decides the work (unit attribute hot_water.scope from units.json "boiler"):
 * - unit: the flat's own gas boiler (Lindenhof back building) or electric water heater (Stadtbahn Studio,
 *   80 l). Our technician repairs it; a Vaillant may be reset once by the guest.
 * - building: central hot water (Lindenhof front building, S04 and S02). The knowledge entry "Lindenhof:
 *   heating and hot water" says the long pipes need about a minute; after that HOW_WE_WORK #11 applies and
 *   nobody from Arbio touches the system. Reports from several flats of the building merge into one incident.
 */

const STATUS = 'hot_water.status'
const WHERE = 'hot_water.where'
const RESTORED = 'hot_water.restored'
const RAN_LONG_ENOUGH = 'hot_water.ran_long_enough'

const missing: Condition = allOf(isOneOf(STATUS, ['none', 'lukewarm', 'runs_out', 'fluctuates']), is(RESTORED, false))
const everywhere: Condition = is(WHERE, 'everywhere')
const ownSystem: Condition = is(HOT_WATER_SCOPE, 'unit')
const buildingSystem: Condition = is(HOT_WATER_SCOPE, 'building')
const noHotWater: Condition = isOneOf(STATUS, ['none', 'lukewarm'])

export const hotWaterPlaybook: Playbook = {
  id: 'hot_water',
  version: 2,
  category: 'hot_water',
  title: { en: 'No hot water', de: 'Kein warmes Wasser' },
  description:
    'No hot water, only lukewarm water, or hot water that runs out or keeps changing temperature, at every tap or only at one such as the shower. Covers the boiler or water heater of the apartment and the central hot water of the building. If the radiators are cold as well and the flat has its own gas boiler, the heating playbook fits better.',
  examples: [
    'Wir haben kein warmes Wasser.',
    'There is no hot water in the apartment.',
    'The shower is ice cold.',
    'I let it run for five minutes and it is still cold.',
    'Das Wasser wird nur lauwarm.',
    'After one shower the hot water is gone.',
    'The shower has no hot water.',
    'Die Dusche wird nicht warm, das Waschbecken schon.',
    'No hay agua caliente.',
    "Il n'y a pas d'eau chaude.",
    "Non c'è acqua calda.",
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    ...heatingNoticeFacts,
    {
      key: STATUS,
      type: 'enum',
      options: ['none', 'lukewarm', 'runs_out', 'fluctuates'],
      description:
        'What is wrong with the hot water. none: only cold water comes. lukewarm: it never gets properly hot. runs_out: hot at first, then cold after a short time. fluctuates: keeps switching between hot and cold.',
      source: 'guest',
      askGuest: { en: 'What exactly happens with the hot water?', de: 'Was genau passiert mit dem warmen Wasser?' },
      summary: { en: 'Hot water: {{value}}', de: 'Warmes Wasser: {{value}}' },
      optionLabels: {
        none: { en: 'Only cold water', de: 'Nur kaltes Wasser' },
        lukewarm: { en: 'Only lukewarm', de: 'Nur lauwarm' },
        runs_out: { en: 'Runs out quickly', de: 'Ist schnell aufgebraucht' },
        fluctuates: { en: 'Keeps changing between hot and cold', de: 'Wechselt ständig zwischen warm und kalt' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    {
      key: WHERE,
      type: 'enum',
      options: ['everywhere', 'one_fixture'],
      description:
        'Where hot water is missing. everywhere: at every tap and the shower. one_fixture: only at one place (for example the shower) while other taps get hot.',
      source: 'guest',
      askGuest: {
        en: 'Is it like this at every tap, or only at one, for example the shower?',
        de: 'Ist das an allen Wasserhähnen so oder nur an einem, zum Beispiel an der Dusche?',
      },
      summary: { en: 'Where: {{value}}', de: 'Wo: {{value}}' },
      optionLabels: {
        everywhere: { en: 'At every tap', de: 'An allen Wasserhähnen' },
        one_fixture: { en: 'Only at one place', de: 'Nur an einer Stelle' },
      },
      requiredFor: ['plan'],
    },
    {
      key: RESTORED,
      type: 'boolean',
      description:
        'true if hot water works as expected now. false if it is still missing after what was tried, or the guest says so explicitly. Do not set from the first report alone.',
      source: 'guest',
      askGuest: { en: 'Is there hot water at the moment?', de: 'Gibt es im Moment warmes Wasser?' },
      summary: { en: 'Hot water works again: {{value}}', de: 'Warmes Wasser funktioniert wieder: {{value}}' },
      requiredFor: ['plan'],
    },
    {
      key: RAN_LONG_ENOUGH,
      type: 'boolean',
      description:
        'true if the guest let the hot water run for at least one minute before reporting (for example "I let it run for five minutes"). false if they say they did not. Leave unset otherwise.',
      source: 'guest',
      summary: { en: 'Let the water run for a while: {{value}}', de: 'Wasser eine Weile laufen lassen: {{value}}' },
      requiredFor: [],
    },
    hotWaterScopeFact,
    boilerDisplayFact,
    errorCodeFact,
    resetTriedTodayFact,
    expectedFixFact,
    othersAffectedFact,
    smallChildFact,
    bookedOwnStayFact,
  ],

  selfHelp: [
    {
      id: 'run_hot_tap',
      // Knowledge "Lindenhof: heating and hot water": in the front building it takes about a minute, the pipes are long.
      when: allOf(noHotWater, not(is(RAN_LONG_ENOUGH, true))),
      instruction: {
        en: 'Please open the hot water fully at the kitchen or bathroom tap and let it run for two minutes. In some buildings the pipes are long and it takes a while until warm water arrives.',
        de: 'Dreh bitte das warme Wasser am Wasserhahn in Küche oder Bad ganz auf und lass es zwei Minuten laufen. In manchen Häusern sind die Leitungen lang, und es dauert eine Weile, bis warmes Wasser ankommt.',
      },
      requiresAttributes: [],
      successCheck: { en: 'After two minutes the water is clearly hot.', de: 'Nach zwei Minuten ist das Wasser deutlich warm.' },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      liveCoachable: false,
    },
    {
      id: 'check_shower_mixer',
      when: allOf(is(WHERE, 'one_fixture'), noHotWater),
      instruction: {
        en: 'Please turn the shower mixer all the way to the warm side. Many thermostatic mixers stop at 38 °C: to go further, press the small button on the handle while turning.',
        de: 'Dreh bitte die Duscharmatur ganz auf die warme Seite. Viele Thermostatarmaturen stoppen bei 38 °C: Um weiterzudrehen, drück beim Drehen den kleinen Knopf am Griff.',
      },
      requiresAttributes: [],
      successCheck: { en: 'The shower gets hot.', de: 'Die Dusche wird warm.' },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      liveCoachable: true,
    },
    readBoilerDisplayStep(allOf(everywhere, ownSystem)),
    resetBoilerOnceStep({
      when: everywhere,
      ownSystem,
      restoredFact: RESTORED,
      successCheck: {
        en: 'The error disappears from the display and after two minutes the water at the tap is hot.',
        de: 'Die Fehleranzeige verschwindet und nach zwei Minuten kommt warmes Wasser aus dem Hahn.',
      },
    }),
    boilerFuseStep({ when: everywhere, ownSystem, restoredFact: RESTORED }),
    {
      id: 'wait_for_reheat',
      // An electric water heater holds a fixed amount (Stadtbahn Studio: 80 l) and needs hours to heat it again.
      when: allOf(is(STATUS, 'runs_out'), ownSystem),
      instruction: {
        en: 'The apartment has its own water heater with a limited tank. After a long shower or several showers in a row it needs about two to three hours to heat up again. Please try again in about three hours and tell me if the water is still cold then.',
        de: 'Die Wohnung hat einen eigenen Warmwasserspeicher mit begrenztem Inhalt. Nach einer langen Dusche oder mehreren Duschen hintereinander braucht er etwa zwei bis drei Stunden, um wieder aufzuheizen. Versuch es bitte in etwa drei Stunden noch einmal und sag mir, ob das Wasser dann noch kalt ist.',
      },
      requiresAttributes: [],
      successCheck: { en: 'Three hours later the water is hot again.', de: 'Drei Stunden später ist das Wasser wieder warm.' },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [
    boilerEvidence.display,
    boilerEvidence.pressure,
    boilerEvidence.typePlate,
    {
      id: 'shower_mixer',
      description: { en: 'The shower mixer with its handle', de: 'Die Duscharmatur mit Griff' },
      kind: 'still',
      required: false,
    },
  ],

  work: [
    {
      id: 'repair_water_heater',
      when: allOf(missing, everywhere, ownSystem),
      team: 'maintenance',
      skill: 'heating',
      scopeLevel: 'unit',
      title: {
        en: 'No hot water in the apartment: check and repair the boiler or water heater of the flat',
        de: 'Kein Warmwasser in der Wohnung: Therme bzw. Warmwasserbereiter der Wohnung prüfen und instand setzen',
      },
      guestLabel: { en: 'We send a technician for the hot water', de: 'Wir schicken einen Techniker für das Warmwasser' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: true,
      actFirst: false,
      equipment: BOILER_EQUIPMENT,
      blockOnMissingEquipment: false,
      evidence: ['boiler_display', 'pressure_gauge', 'boiler_type_plate'],
      likelyParts: [
        { en: 'Heating element and thermostat (electric water heater)', de: 'Heizstab und Thermostat (Elektrospeicher)' },
        { en: 'Ignition electrode (gas boiler)', de: 'Zündelektrode (Gastherme)' },
      ],
    },
    boilerPressureWork({ id: 'refill_boiler_pressure', when: allOf(missing, everywhere, ownSystem) }),
    {
      id: 'repair_shower_mixer',
      when: allOf(missing, is(WHERE, 'one_fixture')),
      team: 'maintenance',
      skill: 'plumbing',
      scopeLevel: 'unit',
      title: {
        en: 'Only one fixture gets no hot water: check the mixer cartridge and its non-return valves',
        de: 'Nur eine Entnahmestelle wird nicht warm: Kartusche und Rückflussverhinderer der Armatur prüfen',
      },
      guestLabel: { en: 'We send a plumber for the shower', de: 'Wir schicken einen Installateur für die Dusche' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: true,
      actFirst: false,
      equipment: ['equipment.shower_mixer.brand', 'equipment.shower_mixer.model'],
      blockOnMissingEquipment: false,
      evidence: ['shower_mixer'],
      likelyParts: [{ en: 'Thermostat cartridge matching the mixer', de: 'Thermostatkartusche passend zur Armatur' }],
    },
    {
      id: 'check_hot_water_on_site',
      when: allOf(missing, everywhere, unknown(HOT_WATER_SCOPE)),
      team: 'maintenance',
      skill: 'heating',
      scopeLevel: 'unit',
      title: {
        en: 'No hot water in the apartment: find the cause on site (who runs the hot water is not on record; add it to the unit data)',
        de: 'Kein Warmwasser in der Wohnung: Ursache vor Ort klären (wer das Warmwasser betreibt, ist nicht hinterlegt; in den Wohnungsdaten ergänzen)',
      },
      guestLabel: { en: 'We send a technician for the hot water', de: 'Wir schicken einen Techniker für das Warmwasser' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: true,
      actFirst: false,
      equipment: ['heating.description', 'water.description'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    callBuildingManagement({
      id: 'call_building_management_hot_water',
      // C: calling the building management needs no entry and no approval by the guest, so it starts at once.
      actFirst: true,
      when: anyOf(allOf(missing, everywhere, buildingSystem), allOf({ fact: 'building.heating_notice', op: 'known' }, not(is(RESTORED, true)))),
      what: { en: 'Central hot water of the building is out', de: 'Zentrales Warmwasser des Hauses ausgefallen' },
      guestLabel: { en: 'We are in contact with the building management about the hot water', de: 'Wir sind wegen des Warmwassers mit der Hausverwaltung in Kontakt' },
    }),
    buildingEscalation({
      id: 'escalate_building_hot_water',
      when: anyOf(allOf(missing, everywhere, buildingSystem, is(EXPECTED_FIX, 'not_today')), allOf(is('building.heating_notice_overrun', true), not(is(RESTORED, true)))),
      what: { en: 'Central hot water of the building is out', de: 'Zentrales Warmwasser des Hauses ausgefallen' },
    }),
  ],

  compensation: [
    {
      id: 'comp_no_hot_water_per_night',
      // Assumption to confirm with the mentors: 15 % of the nightly rate per night without any hot water.
      when: allOf(missing, everywhere, is(STATUS, 'none')),
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 15, nightsFact: NIGHTS_AFFECTED },
      offer: 'on_request',
    },
    {
      id: 'comp_hot_water_partial',
      // Assumption: 5 % per night when hot water is weak, runs out or one fixture is affected.
      when: allOf(missing, not(allOf(everywhere, is(STATUS, 'none')))),
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 5, nightsFact: NIGHTS_AFFECTED },
      offer: 'on_request',
    },
  ],

  systemActions: [],

  media: { purpose: 'device_error', request: 'when_unclear', offerLiveSessionWhenUnclear: true },

  guestMessaging: {
    neverSay: [
      ...neverSayAnywhere,
      'instructions to open the boiler or water heater, change its temperature setting inside, or top up its pressure',
      'to press the reset button a second time',
      'when the central hot water will work again, unless the building management has confirmed it',
      'that the guest should "just let the water run" again once they said they already did',
    ],
    tone: 'practical and quick; the guest wants to shower now, so say what happens next and when they will hear from us',
  },

  handoverWhen: [is(BOOKED_OWN_STAY, true)],

  // S04 and S02: two flats in the Lindenhof front building report the same central system within hours.
  incident: { mergeScope: 'building', minReports: 2, withinHours: 12 },
}
