import type { Condition, Playbook } from '@core/contracts'
import {
  allOf,
  anyOf,
  below,
  BOILER_DISPLAY,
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
  ERROR_CODE,
  errorCodeFact,
  EXPECTED_FIX,
  expectedFixFact,
  findReplacementFlat,
  HEALTH_RISK,
  healthRiskFact,
  HEATING_SCOPE,
  heatingScopeFact,
  is,
  isOneOf,
  neverSayAnywhere,
  NIGHTS_AFFECTED,
  not,
  othersAffectedFact,
  PRESSURE_CODES,
  readBoilerDisplayStep,
  resetBoilerOnceStep,
  RESET_TRIED_TODAY,
  resetTriedTodayFact,
  SMALL_CHILD,
  smallChildFact,
  unknown,
  WANTS_TO_MOVE,
  wantsToMoveFact,
} from './shared'

/**
 * Heating does not work as it should.
 *
 * Who runs the system decides the work (unit attribute heating.scope, derived from units.json):
 * - unit: the flat's own gas boiler (Lindenhof back building, S01) or electric heaters. The guest may read the
 *   display and reset once (knowledge "Gastherme Vaillant ecoTEC"); then our technician comes. A small child,
 *   someone ill or a cold flat raises the priority. The electric heater from the unit data bridges the time.
 * - building: central or district heating (Lindenhof front building, S04; Hofgarten; Kanalblick). HOW_WE_WORK
 *   #11: nobody from Arbio touches it; Guest Communication calls the building management's emergency line.
 * A part on order means a follow-up visit, and a flat that stays cold past today with a small child or a
 * guest who asks for it means a move per HOW_WE_WORK #10.
 */

const STATUS = 'heating.status'
const RESTORED = 'heating.restored'
const ROOM_TEMPERATURE = 'heating.room_temperature_c'
const INTERIM_ENOUGH = 'heating.interim_heat_enough'
const PART_ON_ORDER = 'heating.part_on_order'
/** Set by the proactive layer: the guest arrives while the heating problem of the building is still open (S02, S04). */
const OUTAGE_AT_ARRIVAL = 'heating.building_outage_at_arrival'

const apartmentCold: Condition = isOneOf(STATUS, ['all_cold', 'lukewarm'])
const stillCold: Condition = allOf(apartmentCold, is(RESTORED, false))
const ownSystem: Condition = is(HEATING_SCOPE, 'unit')
const buildingSystem: Condition = is(HEATING_SCOPE, 'building')
/** Who suffers most from a cold flat: the reason for urgent priority and for a move. */
const vulnerable: Condition = anyOf(is(SMALL_CHILD, true), is(HEALTH_RISK, true), below(ROOM_TEMPERATURE, 17))
const lowPressure: Condition = isOneOf(ERROR_CODE, PRESSURE_CODES)
const partOnOrder: Condition = is(PART_ON_ORDER, true)
/** The boiler itself needs our technician (not a pressure top-up, not a follow-up visit). */
const boilerRepair: Condition = allOf(stillCold, ownSystem, not(lowPressure), not(partOnOrder))

export const heatingPlaybook: Playbook = {
  id: 'heating',
  version: 2,
  category: 'heating',
  title: { en: 'Heating not working', de: 'Heizung funktioniert nicht' },
  description:
    "The heating does not work as it should: radiators or floor heating stay cold or only lukewarm, the gas boiler shows an error (for example F.28), a room cannot be turned down, or the radiators gurgle or knock. Covers the apartment's own boiler or heaters and the central heating of the building. If the gas boiler is out, hot water is usually out too; this playbook covers both.",
  examples: [
    'Die Heizung funktioniert nicht, es ist kalt in der Wohnung.',
    'The heating is not working and it is freezing in here.',
    'Since the night the boiler shows F.28: no heating, no hot water, 15 degrees in the flat.',
    'The reset helped for a while, then F.28 came back.',
    'One heater is not enough for the bedroom under the roof.',
    'Die Heizkörper bleiben kalt, obwohl sie voll aufgedreht sind.',
    'The radiators are cold too.',
    'Der Heizkörper gluckert die ganze Nacht.',
    'We cannot turn the heating down, it is far too hot.',
    'La calefacción no funciona.',
    'Le chauffage ne marche pas.',
    'Il riscaldamento non funziona.',
    'Ogrzewanie nie działa.',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    ...heatingNoticeFacts,
    {
      key: STATUS,
      type: 'enum',
      options: ['all_cold', 'some_cold', 'lukewarm', 'too_hot', 'noisy'],
      description:
        'What is wrong with the heating. all_cold: no radiator or floor heating in the apartment gets warm. some_cold: some radiators stay cold while others work. lukewarm: radiators get slightly warm but the rooms stay too cold. too_hot: it cannot be turned down. noisy: it heats but gurgles, knocks or whistles.',
      source: 'guest',
      askGuest: { en: 'What is the heating doing?', de: 'Was genau ist mit der Heizung?' },
      summary: { en: 'Heating: {{value}}', de: 'Heizung: {{value}}' },
      optionLabels: {
        all_cold: { en: 'No radiator gets warm', de: 'Kein Heizkörper wird warm' },
        some_cold: { en: 'Some radiators stay cold', de: 'Einzelne Heizkörper bleiben kalt' },
        lukewarm: { en: 'Only lukewarm', de: 'Nur lauwarm' },
        too_hot: { en: 'Too hot, cannot be turned down', de: 'Zu heiß, lässt sich nicht herunterregeln' },
        noisy: { en: 'Gurgling or knocking', de: 'Gluckern oder Klopfen' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    {
      key: RESTORED,
      type: 'boolean',
      description:
        'true if the heating works as expected now. false if the problem is still there after what was tried (also when a reset helped only for a while and the error came back), or the guest says so explicitly. Do not set from the first report alone.',
      source: 'guest',
      askGuest: { en: 'Is the heating working properly at the moment?', de: 'Funktioniert die Heizung im Moment richtig?' },
      summary: { en: 'Heating works again: {{value}}', de: 'Heizung funktioniert wieder: {{value}}' },
      requiredFor: ['plan'],
    },
    {
      key: ROOM_TEMPERATURE,
      type: 'number',
      description:
        'Room temperature in degrees Celsius, if the guest gives a number from a thermometer or a thermostat display. Convert Fahrenheit to Celsius. Leave unset if no number is given.',
      source: 'guest',
      askGuest: {
        en: 'Do you know roughly how warm it is in the apartment, in degrees?',
        de: 'Weißt du ungefähr, wie warm es in der Wohnung ist, in Grad?',
      },
      summary: { en: 'Room temperature: about {{value}} °C', de: 'Raumtemperatur: etwa {{value}} °C' },
      requiredFor: [],
    },
    heatingScopeFact,
    boilerDisplayFact,
    errorCodeFact,
    resetTriedTodayFact,
    {
      key: INTERIM_ENOUGH,
      type: 'boolean',
      description:
        'true if the electric heater or other interim heating keeps the rooms the guests use warm enough. false if the guest says it is not enough, for example it only warms one room. Leave unset otherwise.',
      source: 'guest',
      summary: { en: 'The electric heater is enough: {{value}}', de: 'Das Heizgerät reicht aus: {{value}}' },
      requiredFor: [],
    },
    {
      key: PART_ON_ORDER,
      type: 'boolean',
      description:
        'true if the technician reports that a spare part has to be ordered before the heating can be repaired, so a second visit is needed. false if the technician repaired it on the spot. Only from a technician report.',
      source: 'contractor',
      summary: { en: 'A spare part is on order: {{value}}', de: 'Ein Ersatzteil ist bestellt: {{value}}' },
      requiredFor: [],
    },
    expectedFixFact,
    {
      key: OUTAGE_AT_ARRIVAL,
      type: 'boolean',
      description:
        'From the open tickets of the building: true if the guest arrives while a known heating problem of the building or the flat is still open.',
      source: 'reservation',
      requiredFor: [],
    },
    othersAffectedFact,
    smallChildFact,
    healthRiskFact,
    wantsToMoveFact,
    bookedOwnStayFact,
  ],

  selfHelp: [
    {
      id: 'set_room_thermostat',
      // Loft 31's own FAQ: "Check the thermostat on the wall in the living room. It should be on the sun symbol."
      when: allOf(apartmentCold, ownSystem, unknown(ERROR_CODE), not(is(BOILER_DISPLAY, 'error_code'))),
      instruction: {
        en: 'The heating of this apartment is controlled by a thermostat: {{unit.heating.thermostat.location}}. Please set it to 22 °C and to heating mode (sun symbol). It can take up to an hour until you feel the difference.',
        de: 'Die Heizung dieser Wohnung wird über einen Thermostat geregelt: {{unit.heating.thermostat.location}}. Stell ihn bitte auf 22 °C und auf Heizbetrieb (Sonnensymbol). Es kann bis zu einer Stunde dauern, bis es spürbar wärmer wird.',
      },
      requiresAttributes: ['heating.thermostat.location'],
      successCheck: {
        en: 'The thermostat shows 22 °C in heating mode and the radiators get warm.',
        de: 'Der Thermostat zeigt 22 °C im Heizbetrieb und die Heizkörper werden warm.',
      },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      liveCoachable: true,
    },
    {
      id: 'open_radiator_valve',
      when: isOneOf(STATUS, ['some_cold', 'lukewarm']),
      instruction: {
        en: 'Please turn the knob at the side of the radiator all the way up to 5 (anti-clockwise). The radiator then needs about 30 minutes to get properly warm. The snowflake or star symbol only protects against frost.',
        de: 'Dreh bitte den Regler seitlich am Heizkörper ganz auf Stufe 5 (gegen den Uhrzeigersinn). Der Heizkörper braucht dann etwa 30 Minuten, bis er richtig warm ist. Das Schneeflocken- oder Sternsymbol ist nur der Frostschutz.',
      },
      requiresAttributes: [],
      successCheck: {
        en: 'After about 30 minutes the radiator is clearly warm at the top.',
        de: 'Nach etwa 30 Minuten ist der Heizkörper oben deutlich warm.',
      },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      liveCoachable: false,
    },
    readBoilerDisplayStep(allOf(apartmentCold, ownSystem)),
    resetBoilerOnceStep({
      when: apartmentCold,
      ownSystem,
      restoredFact: RESTORED,
      successCheck: {
        en: 'The error disappears from the display and after about 30 minutes the radiators are warm and stay warm.',
        de: 'Die Fehleranzeige verschwindet und nach etwa 30 Minuten sind die Heizkörper warm und bleiben es.',
      },
    }),
    boilerFuseStep({ when: apartmentCold, ownSystem, restoredFact: RESTORED }),
    {
      id: 'use_electric_heater',
      // Bridges the time until the repair. It repairs nothing, so it resolves no fact. Once the guest has said
      // whether the heater is enough they already use it (S01: "one heater is not enough"): not offered again.
      when: allOf(
        apartmentCold,
        unknown(INTERIM_ENOUGH),
        anyOf(is(RESTORED, false), is(RESET_TRIED_TODAY, true), lowPressure, buildingSystem),
      ),
      instruction: {
        en: 'So that you are warm in the meantime: there is an electric heater in the apartment, here: {{unit.equipment.electric_heater.location}}. Please stand it freely on the floor in the room where you sleep, keep a little space around it and do not cover it.',
        de: 'Damit du es in der Zwischenzeit warm hast: In der Wohnung gibt es ein elektrisches Heizgerät, hier: {{unit.equipment.electric_heater.location}}. Stell es bitte frei auf den Boden in dem Raum, in dem du schläfst, mit etwas Abstand ringsum, und deck es nicht ab.',
      },
      requiresAttributes: ['equipment.electric_heater.location'],
      successCheck: { en: 'The heater runs and the room gets warmer.', de: 'Das Heizgerät läuft und der Raum wird wärmer.' },
      maxAttempts: 1,
      liveCoachable: false,
    },
    {
      id: 'lower_radiator_valve',
      when: is(STATUS, 'too_hot'),
      instruction: {
        en: 'Please turn the knob on the radiator down to 2, that is about 16 to 18 °C, and give the radiator half an hour to cool down.',
        de: 'Dreh bitte den Regler am Heizkörper auf Stufe 2 herunter, das entspricht etwa 16 bis 18 °C, und gib dem Heizkörper eine halbe Stunde zum Abkühlen.',
      },
      requiresAttributes: [],
      successCheck: {
        en: 'After half an hour the radiator is noticeably cooler.',
        de: 'Nach einer halben Stunde ist der Heizkörper spürbar kühler.',
      },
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
      id: 'radiator_valve',
      description: {
        en: 'Thermostat knob of the affected radiator with its number visible',
        de: 'Thermostatregler des betroffenen Heizkörpers mit sichtbarer Zahl',
      },
      kind: 'still',
      required: false,
    },
  ],

  work: [
    {
      id: 'repair_boiler',
      when: allOf(boilerRepair, not(vulnerable)),
      team: 'maintenance',
      skill: 'heating',
      scopeLevel: 'unit',
      title: {
        en: 'No heating in the apartment: check and repair the flat’s own heating (gas boiler or electric heaters: see equipment; what was tried: see facts; the reset is allowed once only)',
        de: 'Heizung in der Wohnung ausgefallen: eigene Heizung der Wohnung prüfen und instand setzen (Gastherme oder Elektroheizung: siehe Ausstattung; Versuche: siehe Fakten; Reset nur einmal erlaubt)',
      },
      guestLabel: { en: 'We send a heating technician', de: 'Wir schicken einen Heizungstechniker' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: true,
      actFirst: false,
      equipment: BOILER_EQUIPMENT,
      blockOnMissingEquipment: false,
      evidence: ['boiler_display', 'pressure_gauge', 'boiler_type_plate'],
      likelyParts: [
        { en: 'Ignition electrode', de: 'Zündelektrode' },
        { en: 'Ionisation electrode', de: 'Ionisationselektrode' },
      ],
    },
    {
      id: 'repair_boiler_urgent',
      // Same work as repair_boiler; a small child, someone ill or a cold flat makes it urgent (weekend emergency service).
      when: allOf(boilerRepair, vulnerable),
      team: 'maintenance',
      skill: 'heating',
      scopeLevel: 'unit',
      title: {
        en: 'URGENT: no heating with a small child, someone ill or below 17 °C: check and repair the flat’s own heating today (gas boiler or electric heaters: see equipment; weekend: emergency service; cost approval by Property Management)',
        de: 'DRINGEND: keine Heizung mit kleinem Kind, kranker Person oder unter 17 °C: eigene Heizung der Wohnung heute prüfen und instand setzen (Gastherme oder Elektroheizung: siehe Ausstattung; Wochenende: Notdienst; Kostenfreigabe durch Property Management)',
      },
      guestLabel: { en: 'We send a heating technician as a priority', de: 'Wir schicken vorrangig einen Heizungstechniker' },
      priority: 'emergency',
      due: { kind: 'asap' },
      needsAccess: true,
      actFirst: true,
      equipment: BOILER_EQUIPMENT,
      blockOnMissingEquipment: false,
      evidence: ['boiler_display', 'pressure_gauge', 'boiler_type_plate'],
      likelyParts: [
        { en: 'Ignition electrode', de: 'Zündelektrode' },
        { en: 'Ionisation electrode', de: 'Ionisationselektrode' },
      ],
    },
    boilerPressureWork({ id: 'refill_boiler_pressure', when: allOf(stillCold, ownSystem) }),
    {
      id: 'boiler_follow_up_visit',
      when: allOf(ownSystem, partOnOrder, not(is(RESTORED, true))),
      team: 'maintenance',
      skill: 'heating',
      scopeLevel: 'unit',
      title: {
        en: 'Spare part for the gas boiler is on order: book the follow-up visit for the day the part arrives and report the date to Guest Communication',
        de: 'Ersatzteil für die Gastherme ist bestellt: Folgetermin für den Tag der Lieferung vereinbaren und den Termin an Guest Communication melden',
      },
      guestLabel: { en: 'The technician comes back once the spare part is there', de: 'Der Techniker kommt wieder, sobald das Ersatzteil da ist' },
      priority: 'high',
      due: { kind: 'asap' },
      needsAccess: true,
      actFirst: false,
      equipment: BOILER_EQUIPMENT,
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'check_heating_on_site',
      // Fallback while the unit data does not say who runs the heating (e.g. floor heating with AC units).
      when: allOf(stillCold, unknown(HEATING_SCOPE)),
      team: 'maintenance',
      skill: 'heating',
      scopeLevel: 'unit',
      title: {
        en: 'No heating in the apartment: find the cause on site (who runs the heating is not on record; add it to the unit data)',
        de: 'Heizung in der Wohnung ausgefallen: Ursache vor Ort klären (wer die Heizung betreibt, ist nicht hinterlegt; in den Wohnungsdaten ergänzen)',
      },
      guestLabel: { en: 'We send a heating technician', de: 'Wir schicken einen Heizungstechniker' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: true,
      actFirst: false,
      equipment: ['heating.description'],
      blockOnMissingEquipment: false,
      evidence: ['boiler_display', 'radiator_valve'],
    },
    {
      id: 'bring_extra_heater',
      // For this guest only: the ticket ends with the stay; the repair ticket stays with the apartment.
      when: allOf(stillCold, anyOf(is(INTERIM_ENOUGH, false), vulnerable)),
      team: 'local_ops',
      skill: 'supplies',
      scopeLevel: 'reservation',
      title: {
        en: 'Bring (another) electric heater as a stopgap: the heating is out and the heater in the flat is missing or not enough',
        de: '(Weiteres) elektrisches Heizgerät als Überbrückung bringen: Heizung ausgefallen, Heizgerät in der Wohnung fehlt oder reicht nicht',
      },
      guestLabel: {
        en: 'We bring you an additional electric heater for the meantime',
        de: 'Wir bringen dir für die Zwischenzeit ein zusätzliches elektrisches Heizgerät',
      },
      priority: 'high',
      due: { kind: 'within_hours', hours: 3 },
      needsAccess: true,
      actFirst: false,
      equipment: ['equipment.electric_heater.location'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'repair_radiator',
      when: allOf(is(RESTORED, false), isOneOf(STATUS, ['some_cold', 'too_hot', 'noisy'])),
      team: 'maintenance',
      skill: 'heating',
      scopeLevel: 'unit',
      title: {
        en: 'Single radiator stays cold, cannot be turned down or is noisy: free the valve pin, bleed the radiator',
        de: 'Einzelner Heizkörper bleibt kalt, lässt sich nicht regeln oder macht Geräusche: Ventilstift gängig machen, entlüften',
      },
      guestLabel: { en: 'We send a technician for the radiator', de: 'Wir schicken einen Techniker für den Heizkörper' },
      priority: 'normal',
      due: { kind: 'before_next_checkin', bufferHours: 4 },
      needsAccess: true,
      actFirst: false,
      equipment: ['heating.description'],
      blockOnMissingEquipment: false,
      evidence: ['radiator_valve'],
      likelyParts: [
        { en: 'Thermostat head and valve insert', de: 'Thermostatkopf und Ventileinsatz' },
        { en: 'Radiator bleed key', de: 'Entlüftungsschlüssel' },
      ],
    },
    callBuildingManagement({
      id: 'call_building_management_heating',
      // C: calling the building management needs no entry and no approval by the guest, so it starts at once.
      actFirst: true,
      when: anyOf(allOf(stillCold, buildingSystem), allOf({ fact: 'building.heating_notice', op: 'known' }, not(is(RESTORED, true)))),
      what: { en: 'Central heating of the building is out', de: 'Zentralheizung des Hauses ausgefallen' },
      guestLabel: { en: 'We are in contact with the building management about the heating', de: 'Wir sind wegen der Heizung mit der Hausverwaltung in Kontakt' },
    }),
    buildingEscalation({
      id: 'escalate_building_heating',
      when: anyOf(allOf(stillCold, buildingSystem, is(EXPECTED_FIX, 'not_today')), allOf(is('building.heating_notice_overrun', true), not(is(RESTORED, true)))),
      what: { en: 'Central heating of the building is out', de: 'Zentralheizung des Hauses ausgefallen' },
    }),
    {
      id: 'tell_arriving_guest_heating',
      when: is(OUTAGE_AT_ARRIVAL, true),
      team: 'guest_comms',
      skill: 'guest_support',
      scopeLevel: 'reservation',
      title: {
        en: 'Guest arrives while a heating problem of the building or the flat is still open: tell them before they travel: what is going on, what we do, what to expect tonight (no end time that the building management or the technician has not confirmed), how to reach us at night; add the stay to the open repair or building case instead of a new repair job.',
        de: 'Gast reist an, während ein Heizungsproblem des Hauses oder der Wohnung noch offen ist: vor der Anreise sagen, was los ist, was wir tun, womit heute Nacht zu rechnen ist (keine Uhrzeit, die Hausverwaltung oder Techniker nicht bestätigt haben) und wie man uns nachts erreicht; den Aufenthalt dem offenen Reparatur- oder Hausfall zuordnen statt einen neuen Reparaturauftrag anzulegen.',
      },
      guestLabel: {
        en: 'We tell you before you arrive what is going on with the heating',
        de: 'Wir sagen dir vor deiner Ankunft, was mit der Heizung los ist',
      },
      priority: 'high',
      due: { kind: 'within_hours', hours: 2 },
      needsAccess: false,
      actFirst: true,
      equipment: ['heating.description', 'boiler.description'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    findReplacementFlat({
      when: allOf(stillCold, is(EXPECTED_FIX, 'not_today'), anyOf(vulnerable, is(WANTS_TO_MOVE, true))),
      reason: { en: 'no heating before tomorrow', de: 'keine Heizung vor morgen' },
    }),
  ],

  compensation: [
    {
      id: 'comp_heating_per_night',
      // Assumption to confirm with the mentors: 25 % of the nightly rate per night without heating.
      when: allOf(is(STATUS, 'all_cold'), is(RESTORED, false)),
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 25, nightsFact: NIGHTS_AFFECTED },
      offer: 'on_request',
    },
    {
      id: 'comp_heating_partial',
      // Assumption: 10 % per night when it is only lukewarm or a single room stays cold.
      when: allOf(isOneOf(STATUS, ['lukewarm', 'some_cold']), is(RESTORED, false)),
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 10, nightsFact: NIGHTS_AFFECTED },
      offer: 'on_request',
    },
  ],

  systemActions: [],

  media: { purpose: 'device_error', request: 'when_unclear', offerLiveSessionWhenUnclear: true },

  guestMessaging: {
    neverSay: [
      ...neverSayAnywhere,
      'instructions to open the boiler, top up its water pressure or bleed a radiator',
      'to press the reset button a second time',
      'when a central heating run by the building management will work again, unless they have confirmed it',
      'a promise of another apartment or a hotel before a person has decided and a replacement is held',
    ],
    tone: 'warm and quick; a cold apartment is urgent for the guest even when the repair takes time, and a family with a small child is told first what keeps them warm now',
  },

  // A person decides once health is at stake in a cold flat, or the guest arranges a hotel on our account.
  handoverWhen: [is(BOOKED_OWN_STAY, true), allOf(is(HEALTH_RISK, true), stillCold), below(ROOM_TEMPERATURE, 14)],

  incident: { mergeScope: 'building', minReports: 2, withinHours: 12 },
}
