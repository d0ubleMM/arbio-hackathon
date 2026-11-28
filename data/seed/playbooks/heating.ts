import type { Condition, Playbook } from '@core/contracts'
import { allOf, anyOf, below, boilerErrorCodeFact, is, isOneOf, neverSayAnywhere, NIGHTS_AFFECTED, not } from './shared'

/**
 * Heating does not work as it should.
 *
 * Most reports end at the thermostat. If not, who runs the system decides the work: the apartment's own
 * gas boiler is repaired by our technician, a central heating belongs to the building management. A cold
 * apartment also gets an electric heater from the local team, as a ticket that ends with the stay.
 */

const STATUS = 'heating.status'
const RESTORED = 'heating.restored'
const ROOM_TEMPERATURE = 'heating.room_temperature_c'
const TYPE = 'heating.type'

const apartmentCold: Condition = isOneOf(STATUS, ['all_cold', 'lukewarm'])
const ownBoiler: Condition = is(TYPE, 'gas_boiler')
const stillBroken: Condition = is(RESTORED, false)
const noHeatAtAll: Condition = allOf(stillBroken, is(STATUS, 'all_cold'))

export const heatingPlaybook: Playbook = {
  id: 'heating',
  version: 1,
  category: 'heating',
  title: { en: 'Heating not working', de: 'Heizung funktioniert nicht' },
  description:
    "The heating does not work as it should: radiators stay cold or only lukewarm, a room cannot be turned down, or the radiators gurgle or knock. Covers the apartment's own boiler and the central heating of the building.",
  examples: [
    'Die Heizung funktioniert nicht, es ist kalt in der Wohnung.',
    'The heating is not working and it is freezing in here.',
    'Die Heizkörper bleiben kalt, obwohl sie voll aufgedreht sind.',
    'The radiator in the bedroom stays cold.',
    'Die Therme zeigt F.28 und die Heizung ist aus.',
    'It is only 15 degrees in the apartment.',
    'Der Heizkörper gluckert die ganze Nacht.',
    'We cannot turn the heating down, it is far too hot.',
    'La calefacción no funciona.',
    'Le chauffage ne marche pas.',
    'Il riscaldamento non funziona.',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: STATUS,
      type: 'enum',
      options: ['all_cold', 'some_cold', 'lukewarm', 'too_hot', 'noisy'],
      description:
        'What is wrong with the heating. all_cold: no radiator in the apartment gets warm. some_cold: some radiators stay cold while others work. lukewarm: radiators get slightly warm but the rooms stay too cold. too_hot: it cannot be turned down. noisy: it heats but gurgles, knocks or whistles.',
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
        'true if the heating works as expected now. false if the problem is still there after the guest tried what was suggested, or the guest says so explicitly. Do not set from the first report alone.',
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
        de: 'Wissen Sie ungefähr, wie warm es in der Wohnung ist, in Grad?',
      },
      summary: { en: 'Room temperature: about {{value}} °C', de: 'Raumtemperatur: etwa {{value}} °C' },
      requiredFor: [],
    },
    {
      key: TYPE,
      type: 'enum',
      options: ['central', 'gas_boiler'],
      description:
        "How this apartment is heated, taken from the unit data. central: central heating of the building, run by the building management. gas_boiler: the apartment's own gas boiler.",
      source: 'unit_attribute',
      attributeKey: 'heating.type',
      summary: { en: 'Heating system: {{value}}', de: 'Heizungsart: {{value}}' },
      optionLabels: {
        central: { en: 'Central heating of the building', de: 'Zentralheizung des Hauses' },
        gas_boiler: { en: 'Gas boiler in the apartment', de: 'Gastherme in der Wohnung' },
      },
      requiredFor: [],
    },
    boilerErrorCodeFact,
  ],

  selfHelp: [
    {
      id: 'open_radiator_valve',
      // With an own boiler and no warm radiator at all, the wall thermostat and the boiler come first.
      when: anyOf(isOneOf(STATUS, ['some_cold', 'lukewarm']), allOf(is(STATUS, 'all_cold'), not(ownBoiler))),
      instruction: {
        en: 'Please turn the knob at the side of the radiator all the way up to 5 (anti-clockwise). The radiator then needs about 30 minutes to get properly warm. The snowflake or star symbol only protects against frost.',
        de: 'Bitte drehen Sie den Regler seitlich am Heizkörper ganz auf Stufe 5 (gegen den Uhrzeigersinn). Der Heizkörper braucht dann etwa 30 Minuten, bis er richtig warm ist. Das Schneeflocken- oder Sternsymbol ist nur der Frostschutz.',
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
    {
      id: 'set_room_thermostat',
      when: allOf(apartmentCold, ownBoiler),
      instruction: {
        en: 'The heating of this apartment is controlled by a thermostat. It is {{unit.heating.thermostat.location}}. Please set it to 22 °C and to heating mode (sun symbol). It can take up to an hour until you feel the difference.',
        de: 'Die Heizung dieser Wohnung wird über einen Thermostat geregelt. Er befindet sich hier: {{unit.heating.thermostat.location}}. Bitte stellen Sie ihn auf 22 °C und auf Heizbetrieb (Sonnensymbol). Es kann bis zu einer Stunde dauern, bis es spürbar wärmer wird.',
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
      id: 'reset_boiler_once',
      when: allOf(apartmentCold, ownBoiler),
      instruction: {
        en: 'Please have a look at the boiler. It is {{unit.boiler.location}}. If the display shows an F with a number or a light is flashing, press the reset button (the one with the flame symbol) for about three seconds and wait two minutes. Please do this only once. If you smell gas, do not touch the boiler and tell me right away.',
        de: 'Bitte schauen Sie sich die Therme an. Sie befindet sich hier: {{unit.boiler.location}}. Zeigt die Anzeige ein F mit einer Zahl oder blinkt eine Lampe, drücken Sie die Reset-Taste (die mit dem Flammensymbol) etwa drei Sekunden lang und warten Sie zwei Minuten. Bitte nur ein einziges Mal. Falls Sie Gas riechen, fassen Sie die Therme nicht an und sagen Sie mir sofort Bescheid.',
      },
      requiresAttributes: ['boiler.location'],
      successCheck: {
        en: 'The error disappears from the display and the radiators get warm again.',
        de: 'Die Fehleranzeige verschwindet und die Heizkörper werden wieder warm.',
      },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      liveCoachable: true,
    },
    {
      id: 'lower_radiator_valve',
      when: is(STATUS, 'too_hot'),
      instruction: {
        en: 'Please turn the knob on the radiator down to 2 – that is about 16 to 18 °C – and give the radiator half an hour to cool down.',
        de: 'Bitte drehen Sie den Regler am Heizkörper auf Stufe 2 herunter – das entspricht etwa 16 bis 18 °C – und geben Sie dem Heizkörper eine halbe Stunde zum Abkühlen.',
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
    {
      id: 'use_electric_heater',
      // Keeps the guest warm while the repair is arranged. It repairs nothing, so it resolves no fact.
      when: noHeatAtAll,
      instruction: {
        en: 'So that you are warm in the meantime: there is an electric heater in the apartment. It is {{unit.electric_heater.location}}. Please stand it on the floor with some space around it and do not cover it.',
        de: 'Damit Sie es in der Zwischenzeit warm haben: In der Wohnung gibt es ein elektrisches Heizgerät. Es befindet sich hier: {{unit.electric_heater.location}}. Bitte stellen Sie es frei auf den Boden und decken Sie es nicht ab.',
      },
      requiresAttributes: ['electric_heater.location'],
      successCheck: { en: 'The heater runs and the room gets warmer.', de: 'Das Heizgerät läuft und der Raum wird wärmer.' },
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [
    {
      id: 'radiator_valve',
      description: {
        en: 'Thermostat knob of the affected radiator with its number visible',
        de: 'Thermostatregler des betroffenen Heizkörpers mit sichtbarer Zahl',
      },
      kind: 'still',
      required: false,
    },
    {
      id: 'boiler_display',
      description: {
        en: 'Display of the boiler or the heating controller with any error code',
        de: 'Anzeige der Therme oder des Heizungsreglers mit eventuellem Fehlercode',
      },
      kind: 'still',
      required: false,
      hint: { en: 'Close enough that a code on the display can be read.', de: 'So nah, dass ein Code in der Anzeige lesbar ist.' },
    },
    {
      id: 'boiler_type_plate',
      description: { en: 'Type plate of the boiler with brand and model', de: 'Typenschild der Therme mit Marke und Modell' },
      kind: 'still',
      required: false,
      hint: {
        en: 'Usually a sticker on the front, on the side or underneath.',
        de: 'Meist ein Aufkleber vorn, an der Seite oder an der Unterseite.',
      },
    },
  ],

  work: [
    {
      id: 'repair_boiler',
      when: allOf(stillBroken, apartmentCold, ownBoiler),
      team: 'maintenance',
      skill: 'heating',
      scopeLevel: 'unit',
      title: {
        en: 'No heating in the apartment – check and repair the gas boiler',
        de: 'Heizung in der Wohnung ausgefallen – Gastherme prüfen und instand setzen',
      },
      guestLabel: { en: 'We send a heating technician for the boiler', de: 'Wir schicken einen Heizungstechniker für die Therme' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: true,
      actFirst: false,
      equipment: ['boiler.model', 'boiler.location'],
      blockOnMissingEquipment: false,
      evidence: ['boiler_display', 'boiler_type_plate', 'radiator_valve'],
    },
    {
      id: 'report_central_heating',
      // The central system is the building management's: our part is to chase them, not to send a technician.
      when: allOf(stillBroken, apartmentCold, is(TYPE, 'central')),
      team: 'local_ops',
      skill: 'on_site_check',
      scopeLevel: 'building',
      title: {
        en: 'Central heating of the building does not heat – call the building management, check notices in the staircase',
        de: 'Zentralheizung des Hauses heizt nicht – Hausverwaltung anrufen, Aushänge im Treppenhaus prüfen',
      },
      guestLabel: { en: 'We clarify the heating with the building management', de: 'Wir klären die Heizung mit der Hausverwaltung' },
      priority: 'high',
      due: { kind: 'asap' },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'check_heating_system',
      // Fallback while the unit data does not say how the apartment is heated.
      when: allOf(stillBroken, apartmentCold, not(isOneOf(TYPE, ['central', 'gas_boiler']))),
      team: 'maintenance',
      skill: 'heating',
      scopeLevel: 'unit',
      title: {
        en: 'No heating in the apartment – find the cause on site (type of heating not on record)',
        de: 'Heizung in der Wohnung ausgefallen – Ursache vor Ort klären (Heizungsart nicht hinterlegt)',
      },
      guestLabel: { en: 'We send a heating technician', de: 'Wir schicken einen Heizungstechniker' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: true,
      actFirst: false,
      equipment: ['boiler.model', 'boiler.location'],
      blockOnMissingEquipment: false,
      evidence: ['boiler_display', 'radiator_valve'],
    },
    {
      id: 'bring_electric_heater',
      when: noHeatAtAll,
      team: 'local_ops',
      skill: 'supplies',
      // For this guest only: the ticket ends with the stay, the repair ticket stays with the apartment.
      scopeLevel: 'reservation',
      title: {
        en: 'Bring an electric heater as a stopgap (heating is out)',
        de: 'Elektrisches Heizgerät als Überbrückung bringen (Heizung ausgefallen)',
      },
      guestLabel: {
        en: 'We bring you an electric heater for the meantime',
        de: 'Wir bringen Ihnen für die Zwischenzeit ein elektrisches Heizgerät',
      },
      priority: 'high',
      due: { kind: 'within_hours', hours: 4 },
      needsAccess: true,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'repair_radiator',
      when: allOf(stillBroken, isOneOf(STATUS, ['some_cold', 'too_hot', 'noisy'])),
      team: 'maintenance',
      skill: 'heating',
      scopeLevel: 'unit',
      title: {
        en: 'Single radiator stays cold, cannot be turned down or is noisy – free the valve pin, bleed',
        de: 'Einzelner Heizkörper bleibt kalt, lässt sich nicht regeln oder macht Geräusche – Ventilstift gängig machen, entlüften',
      },
      guestLabel: { en: 'We send a technician for the radiator', de: 'Wir schicken einen Techniker für den Heizkörper' },
      priority: 'normal',
      due: { kind: 'before_next_checkin', bufferHours: 4 },
      needsAccess: true,
      actFirst: false,
      equipment: ['heating.type'],
      blockOnMissingEquipment: false,
      evidence: ['radiator_valve'],
      likelyParts: [
        { en: 'Thermostat head and valve insert', de: 'Thermostatkopf und Ventileinsatz' },
        { en: 'Radiator bleed key', de: 'Entlüftungsschlüssel' },
      ],
    },
  ],

  compensation: [
    {
      id: 'comp_heating_cold_apartment',
      // A stated temperature below 18 °C is the evidence that makes the offer proactive.
      when: allOf(noHeatAtAll, below(ROOM_TEMPERATURE, 18)),
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 25, nightsFact: NIGHTS_AFFECTED },
      offer: 'proactive',
    },
    {
      id: 'comp_heating_out',
      when: allOf(noHeatAtAll, not(below(ROOM_TEMPERATURE, 18))),
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 20, nightsFact: NIGHTS_AFFECTED },
      offer: 'on_request',
    },
  ],

  systemActions: [],

  media: { purpose: 'device_error', request: 'when_unclear', offerLiveSessionWhenUnclear: true },

  guestMessaging: {
    neverSay: [
      ...neverSayAnywhere,
      'instructions to open the boiler, top up its water pressure or bleed a radiator',
      'when a central heating run by the building management will work again, unless they have confirmed it',
      'a promise of another apartment or a hotel before a person has decided',
    ],
    tone: 'warm and quick; a cold apartment is urgent for the guest even when the repair takes time',
  },

  // Below 16 °C the question is no longer the repair but where the guest sleeps tonight: a person decides.
  handoverWhen: [allOf(noHeatAtAll, below(ROOM_TEMPERATURE, 16))],

  incident: { mergeScope: 'building', minReports: 2, withinHours: 12 },
}
