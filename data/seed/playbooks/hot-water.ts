import type { Condition, Playbook } from '@core/contracts'
import { allOf, boilerErrorCodeFact, is, isOneOf, neverSayAnywhere, NIGHTS_AFFECTED, not } from './shared'

/**
 * No or too little hot water.
 *
 * The first question is whether it is one fixture or the whole apartment, the second who runs the system:
 * a boiler in the apartment is ours to repair (and the guest may reset it once), a central system belongs
 * to the building management and nobody of ours touches it.
 */

const STATUS = 'hot_water.status'
const WHERE = 'hot_water.where'
const RESTORED = 'hot_water.restored'
const SUPPLY = 'hot_water.supply'

const wholeApartment: Condition = is(WHERE, 'everywhere')
const ownBoiler: Condition = allOf(wholeApartment, is(SUPPLY, 'boiler'))
const stillMissing: Condition = is(RESTORED, false)

export const hotWaterPlaybook: Playbook = {
  id: 'hot_water',
  version: 1,
  category: 'hot_water',
  title: { en: 'No hot water', de: 'Kein warmes Wasser' },
  description:
    'No hot water, only lukewarm water, or hot water that runs out or keeps changing temperature, at every tap or only at one such as the shower. Covers the boiler or water heater of the apartment and the central hot water of the building.',
  examples: [
    'Wir haben kein warmes Wasser.',
    'There is no hot water in the apartment.',
    'Die Dusche wird nur lauwarm.',
    'The shower is ice cold, even after running it for five minutes.',
    'Das Wasser ist erst heiß und nach zwei Minuten wieder kalt.',
    'The boiler shows an error and the water stays cold.',
    'Aus allen Hähnen kommt nur kaltes Wasser.',
    'The water in the shower keeps switching between hot and cold.',
    'No hay agua caliente.',
    "Il n'y a pas d'eau chaude.",
    "Non c'è acqua calda.",
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: STATUS,
      type: 'enum',
      options: ['none', 'lukewarm', 'runs_out', 'fluctuates'],
      description:
        'How the hot water fails. none: the water stays cold however long it runs. lukewarm: it gets warm but not hot. runs_out: hot at first, cold after a short time. fluctuates: it keeps switching between hot and cold.',
      source: 'guest',
      askGuest: { en: 'What is the hot water doing?', de: 'Was genau ist mit dem warmen Wasser?' },
      summary: { en: 'Hot water: {{value}}', de: 'Warmwasser: {{value}}' },
      optionLabels: {
        none: { en: 'Stays cold', de: 'Bleibt kalt' },
        lukewarm: { en: 'Only lukewarm', de: 'Nur lauwarm' },
        runs_out: { en: 'Hot at first, then cold', de: 'Erst heiß, dann kalt' },
        fluctuates: { en: 'Switches between hot and cold', de: 'Wechselt zwischen heiß und kalt' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    {
      key: WHERE,
      type: 'enum',
      options: ['everywhere', 'shower_or_bath', 'kitchen', 'bathroom_sink'],
      description:
        'Where hot water is missing. everywhere: at every tap. shower_or_bath: only at the shower or bathtub. kitchen: only at the kitchen sink. bathroom_sink: only at the bathroom washbasin. Leave unset if the guest tried one tap and does not know about the others.',
      source: 'guest',
      askGuest: { en: 'Is it at every tap, or only in one place?', de: 'Betrifft es alle Wasserhähne oder nur eine Stelle?' },
      summary: { en: 'Affected: {{value}}', de: 'Betroffen: {{value}}' },
      optionLabels: {
        everywhere: { en: 'Every tap', de: 'Alle Wasserhähne' },
        shower_or_bath: { en: 'Only shower or bath', de: 'Nur Dusche oder Badewanne' },
        kitchen: { en: 'Only the kitchen', de: 'Nur die Küche' },
        bathroom_sink: { en: 'Only the bathroom sink', de: 'Nur das Waschbecken im Bad' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    {
      key: RESTORED,
      type: 'boolean',
      description:
        'true if hot water is available again now. false if it is still missing after the guest tried what was suggested, or the guest says so explicitly. Do not set from the first report alone.',
      source: 'guest',
      askGuest: { en: 'Is the hot water working at the moment?', de: 'Funktioniert das warme Wasser im Moment?' },
      summary: { en: 'Hot water works again: {{value}}', de: 'Warmwasser funktioniert wieder: {{value}}' },
      requiredFor: ['plan'],
    },
    {
      key: SUPPLY,
      type: 'enum',
      options: ['central', 'boiler'],
      description:
        "How this apartment gets its hot water, taken from the unit data. central: central system of the building, run by the building management. boiler: the apartment's own boiler or water heater.",
      source: 'unit_attribute',
      attributeKey: 'hot_water.supply',
      summary: { en: 'Hot water supply: {{value}}', de: 'Warmwasserversorgung: {{value}}' },
      optionLabels: {
        central: { en: 'Central system of the building', de: 'Zentrale Anlage des Hauses' },
        boiler: { en: 'Boiler in the apartment', de: 'Therme in der Wohnung' },
      },
      requiredFor: [],
    },
    boilerErrorCodeFact,
  ],

  selfHelp: [
    {
      id: 'run_hot_tap',
      when: isOneOf(STATUS, ['none', 'lukewarm']),
      instruction: {
        en: 'Please turn one tap fully to hot and let it run for two full minutes. In some buildings the hot water has a long way to travel through the pipes.',
        de: 'Bitte drehen Sie einen Wasserhahn ganz auf heiß und lassen Sie das Wasser volle zwei Minuten laufen. In manchen Häusern hat das warme Wasser einen langen Weg durch die Leitungen.',
      },
      requiresAttributes: [],
      successCheck: { en: 'After two minutes the water is clearly hot.', de: 'Nach zwei Minuten ist das Wasser deutlich heiß.' },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      // A camera cannot see temperature.
      liveCoachable: false,
    },
    {
      id: 'release_shower_stop',
      when: is(WHERE, 'shower_or_bath'),
      instruction: {
        en: 'Many shower mixers have a safety stop at about 38 °C. Please press and hold the small button on the temperature handle and turn it further towards hot.',
        de: 'Viele Duscharmaturen haben eine Sicherheitssperre bei etwa 38 °C. Bitte halten Sie den kleinen Knopf am Temperaturgriff gedrückt und drehen Sie weiter in Richtung heiß.',
      },
      requiresAttributes: [],
      successCheck: { en: 'The water gets hotter than before.', de: 'Das Wasser wird heißer als zuvor.' },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      liveCoachable: true,
    },
    {
      id: 'reset_boiler_once',
      // Only where the boiler is the apartment's own. One reset is what the manufacturer allows a user to do.
      when: ownBoiler,
      instruction: {
        en: 'Please have a look at the boiler. It is {{unit.boiler.location}}. If the display shows an F with a number or a light is flashing, press the reset button (the one with the flame symbol) for about three seconds and wait two minutes. Please do this only once. If you smell gas, do not touch the boiler and tell me right away.',
        de: 'Bitte schauen Sie sich die Therme an. Sie befindet sich hier: {{unit.boiler.location}}. Zeigt die Anzeige ein F mit einer Zahl oder blinkt eine Lampe, drücken Sie die Reset-Taste (die mit dem Flammensymbol) etwa drei Sekunden lang und warten Sie zwei Minuten. Bitte nur ein einziges Mal. Falls Sie Gas riechen, fassen Sie die Therme nicht an und sagen Sie mir sofort Bescheid.',
      },
      requiresAttributes: ['boiler.location'],
      successCheck: {
        en: 'The error disappears from the display and the water gets hot again.',
        de: 'Die Fehleranzeige verschwindet und das Wasser wird wieder heiß.',
      },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      liveCoachable: true,
    },
    {
      id: 'check_boiler_fuse',
      when: ownBoiler,
      instruction: {
        en: 'If the display of the boiler is completely dark, it may have no power. The fuse box is {{unit.fusebox.location}}. If a switch there points down, push it up once.',
        de: 'Wenn die Anzeige der Therme ganz dunkel ist, hat sie vielleicht keinen Strom. Der Sicherungskasten befindet sich hier: {{unit.fusebox.location}}. Zeigt dort ein Schalter nach unten, drücken Sie ihn einmal nach oben.',
      },
      requiresAttributes: ['fusebox.location'],
      successCheck: {
        en: 'The display of the boiler lights up again and the water gets hot.',
        de: 'Die Anzeige der Therme leuchtet wieder und das Wasser wird heiß.',
      },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      liveCoachable: true,
    },
    {
      id: 'wait_for_reheat',
      when: is(STATUS, 'runs_out'),
      instruction: {
        en: 'If a lot of hot water was used shortly before – several showers or a bath – the system can need an hour or two to catch up. Please try again after such a break.',
        de: 'Wenn kurz zuvor viel warmes Wasser gebraucht wurde – mehrere Duschen oder ein Bad –, braucht die Anlage ein bis zwei Stunden zum Nachheizen. Bitte versuchen Sie es nach einer solchen Pause noch einmal.',
      },
      requiresAttributes: [],
      successCheck: {
        en: 'After the break the water stays hot for a normal shower.',
        de: 'Nach der Pause bleibt das Wasser für eine normale Dusche heiß.',
      },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [
    {
      id: 'boiler_display',
      description: {
        en: 'Display or indicator lights of the boiler or water heater',
        de: 'Anzeige oder Kontrolllampen der Therme bzw. des Warmwassergeräts',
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
      when: allOf(stillMissing, ownBoiler),
      team: 'maintenance',
      skill: 'heating',
      scopeLevel: 'unit',
      title: {
        en: 'No hot water in the apartment – check and repair the boiler',
        de: 'Kein Warmwasser in der Wohnung – Therme prüfen und instand setzen',
      },
      guestLabel: { en: 'We send a heating technician for the boiler', de: 'Wir schicken einen Heizungstechniker für die Therme' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: true,
      actFirst: false,
      equipment: ['boiler.model', 'boiler.location'],
      // A guest without hot water does not wait for a model number; the technician reports it afterwards.
      blockOnMissingEquipment: false,
      evidence: ['boiler_display', 'boiler_type_plate'],
    },
    {
      id: 'report_central_hot_water',
      // The central system is the building management's: our part is to chase them, not to send a technician.
      when: allOf(stillMissing, wholeApartment, is(SUPPLY, 'central')),
      team: 'local_ops',
      skill: 'on_site_check',
      scopeLevel: 'building',
      title: {
        en: "No hot water from the building's central system – call the building management, check notices in the staircase",
        de: 'Kein Warmwasser aus der Zentralanlage des Hauses – Hausverwaltung anrufen, Aushänge im Treppenhaus prüfen',
      },
      guestLabel: {
        en: 'We clarify the hot water supply with the building management',
        de: 'Wir klären die Warmwasserversorgung mit der Hausverwaltung',
      },
      priority: 'high',
      due: { kind: 'asap' },
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'check_hot_water_system',
      // Fallback while the unit data does not say how the apartment is supplied.
      when: allOf(stillMissing, wholeApartment, not(isOneOf(SUPPLY, ['central', 'boiler']))),
      team: 'maintenance',
      skill: 'heating',
      scopeLevel: 'unit',
      title: {
        en: 'No hot water in the apartment – find the cause on site (type of supply not on record)',
        de: 'Kein Warmwasser in der Wohnung – Ursache vor Ort klären (Art der Versorgung nicht hinterlegt)',
      },
      guestLabel: { en: 'We send a technician for the hot water', de: 'Wir schicken einen Techniker für das Warmwasser' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: true,
      actFirst: false,
      equipment: ['boiler.model', 'boiler.location'],
      blockOnMissingEquipment: false,
      evidence: ['boiler_display', 'boiler_type_plate'],
    },
    {
      id: 'repair_shower_hot_water',
      when: allOf(stillMissing, is(WHERE, 'shower_or_bath')),
      team: 'maintenance',
      skill: 'plumbing',
      scopeLevel: 'unit',
      title: {
        en: 'No hot water at the shower only – check the mixer and its thermostat cartridge',
        de: 'Nur an der Dusche kein Warmwasser – Armatur und Thermostatkartusche prüfen',
      },
      guestLabel: { en: 'We send a plumber for the shower', de: 'Wir schicken einen Installateur für die Dusche' },
      priority: 'high',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: true,
      actFirst: false,
      equipment: ['shower.fitting.model'],
      blockOnMissingEquipment: false,
      evidence: [],
      likelyParts: [{ en: 'Thermostat cartridge matching the fitting', de: 'Thermostatkartusche passend zur Armatur' }],
    },
    {
      id: 'repair_tap_hot_water',
      when: allOf(stillMissing, isOneOf(WHERE, ['kitchen', 'bathroom_sink'])),
      team: 'maintenance',
      skill: 'plumbing',
      scopeLevel: 'unit',
      title: {
        en: 'No hot water at one tap only – check the mixer or the water heater under the sink',
        de: 'Nur an einem Wasserhahn kein Warmwasser – Armatur oder Untertischgerät prüfen',
      },
      guestLabel: { en: 'We send a plumber for the tap', de: 'Wir schicken einen Installateur für den Wasserhahn' },
      priority: 'normal',
      due: { kind: 'before_next_checkin', bufferHours: 4 },
      needsAccess: true,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    {
      id: 'inspect_boiler_after_recovery',
      // It works again, but a boiler that needed a reset or lost its fuse will do so for the next guest too.
      when: allOf(is(RESTORED, true), ownBoiler),
      team: 'maintenance',
      skill: 'heating',
      scopeLevel: 'unit',
      title: {
        en: 'Hot water had failed and came back on its own or after a reset – check the boiler before the next check-in',
        de: 'Warmwasser war ausgefallen und lief von selbst oder nach einem Reset wieder – Therme vor dem nächsten Check-in prüfen',
      },
      guestLabel: {
        en: 'We have the boiler checked – nothing more for you to do',
        de: 'Wir lassen die Therme überprüfen – für Sie ist nichts weiter zu tun',
      },
      priority: 'low',
      due: { kind: 'before_next_checkin', bufferHours: 4 },
      needsAccess: false,
      actFirst: false,
      equipment: ['boiler.model', 'boiler.location'],
      blockOnMissingEquipment: false,
      evidence: ['boiler_display'],
    },
  ],

  compensation: [
    {
      id: 'comp_no_hot_water',
      when: allOf(stillMissing, wholeApartment, isOneOf(STATUS, ['none', 'runs_out'])),
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 15, nightsFact: NIGHTS_AFFECTED },
      offer: 'on_request',
    },
  ],

  systemActions: [],

  media: { purpose: 'device_error', request: 'when_unclear', offerLiveSessionWhenUnclear: true },

  guestMessaging: {
    neverSay: [
      ...neverSayAnywhere,
      'instructions to open the boiler, top up its water pressure or relight a flame',
      'when a central system run by the building management will work again, unless they have confirmed it',
    ],
    tone: 'practical; one check at a time, and say clearly when a technician is the next step',
  },

  handoverWhen: [],

  incident: { mergeScope: 'building', minReports: 2, withinHours: 12 },
}
