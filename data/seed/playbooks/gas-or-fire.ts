import type { Playbook } from '@core/contracts'
import { allOf, always, callBuildingManagement, HEATING_SCOPE, heatingScopeFact, is, isOneOf, neverSayAnywhere } from './shared'

/**
 * Smell of gas, smoke, fire or a carbon monoxide alarm. Safety first, always a person.
 *
 * The safety note goes out at once, before anything else: leave the flat, call 112 from outside, no switches,
 * no flames. 112 is the European emergency number and works in Berlin and Vienna. The agent only acknowledges
 * and gathers whether everyone is out; the Property Management lead on duty takes over (HOW_WE_WORK #11,
 * step 1), the building management is alerted, and a gas boiler in the flat is checked before it runs again.
 */

const KIND = 'gas_or_fire.kind'
const EVERYONE_OUT = 'gas_or_fire.everyone_out'
const EMERGENCY_CALLED = 'gas_or_fire.emergency_called'

export const gasOrFirePlaybook: Playbook = {
  id: 'gas_or_fire',
  version: 1,
  category: 'gas_or_fire',
  title: { en: 'Gas smell, smoke or fire', de: 'Gasgeruch, Rauch oder Feuer' },
  description:
    'The guest smells gas, sees smoke or fire, smells burning that does not go away, or a carbon monoxide or smoke alarm sounds continuously. Always an emergency and always a person.',
  examples: [
    'Es riecht nach Gas in der Wohnung!',
    'I smell gas in the kitchen.',
    'There is smoke coming out of the oven.',
    'Es brennt!',
    'The carbon monoxide alarm is going off.',
    'Something is burning, the fire alarm will not stop.',
    'Huele a gas.',
    'Ça sent le gaz.',
    "C'è puzza di gas.",
  ],
  safety: {
    emergency: true,
    alwaysHuman: true,
    guestSafetyNote: {
      en: 'Please leave the apartment now with everyone and close the door behind you. Do not use light switches, the doorbell or the lift, do not light anything and do not pull plugs. Once you are outside, call 112. Tell me when you are out – a colleague is taking over right away.',
      de: 'Bitte verlassen Sie jetzt mit allen die Wohnung und ziehen Sie die Tür hinter sich zu. Benutzen Sie keine Lichtschalter, keine Klingel und keinen Aufzug, zünden Sie nichts an und ziehen Sie keine Stecker. Rufen Sie draußen 112 an. Sagen Sie mir, wenn Sie draußen sind – eine Kollegin oder ein Kollege übernimmt sofort.',
    },
  },

  facts: [
    {
      key: KIND,
      type: 'enum',
      options: ['gas_smell', 'smoke', 'fire', 'co_alarm', 'burning_smell'],
      description:
        'What the guest notices. gas_smell: smell of gas (rotten eggs). smoke: visible smoke. fire: open flames. co_alarm: a carbon monoxide detector sounds. burning_smell: smell of burning without visible smoke.',
      source: 'guest',
      summary: { en: 'Reported: {{value}}', de: 'Gemeldet: {{value}}' },
      optionLabels: {
        gas_smell: { en: 'Smell of gas', de: 'Gasgeruch' },
        smoke: { en: 'Smoke', de: 'Rauch' },
        fire: { en: 'Fire', de: 'Feuer' },
        co_alarm: { en: 'Carbon monoxide alarm', de: 'Kohlenmonoxid-Alarm' },
        burning_smell: { en: 'Smell of burning', de: 'Brandgeruch' },
      },
      requiredFor: [],
    },
    {
      key: EVERYONE_OUT,
      type: 'boolean',
      description: 'true if the guest says everyone is outside the apartment. false if someone is still inside. Leave unset otherwise.',
      source: 'guest',
      askGuest: { en: 'Is everyone outside the apartment now?', de: 'Sind jetzt alle außerhalb der Wohnung?' },
      summary: { en: 'Everyone outside: {{value}}', de: 'Alle draußen: {{value}}' },
      requiredFor: ['plan'],
    },
    {
      key: EMERGENCY_CALLED,
      type: 'boolean',
      description: 'true if the guest says they called 112, the fire brigade or the gas emergency service. false if they have not. Leave unset otherwise.',
      source: 'guest',
      askGuest: { en: 'Have you been able to call 112?', de: 'Konnten Sie schon 112 anrufen?' },
      summary: { en: 'Emergency services called: {{value}}', de: 'Notruf gewählt: {{value}}' },
      requiredFor: [],
    },
    heatingScopeFact,
  ],

  selfHelp: [],

  evidence: [],

  work: [
    {
      id: 'on_call_lead_gas_or_fire',
      when: always,
      team: 'local_ops',
      skill: 'on_call_lead',
      scopeLevel: 'unit',
      title: {
        en: 'EMERGENCY: gas smell, smoke or fire reported – the Property Management lead on duty calls the guest now, makes sure 112 was called and everyone is out, and goes or sends someone on site',
        de: 'NOTFALL: Gasgeruch, Rauch oder Feuer gemeldet – die diensthabende Leitung Property Management ruft den Gast sofort an, stellt sicher, dass 112 gerufen wurde und alle draußen sind, und fährt selbst hin oder schickt jemanden',
      },
      guestLabel: { en: 'A colleague calls you right away', de: 'Eine Kollegin oder ein Kollege ruft Sie sofort an' },
      priority: 'emergency',
      due: { kind: 'asap' },
      needsAccess: false,
      actFirst: true,
      equipment: ['safety.fire', 'safety.first_aid', 'heating.description', 'boiler.description'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
    callBuildingManagement({
      id: 'alert_building_management',
      when: always,
      what: { en: 'EMERGENCY: gas smell, smoke or fire in the building', de: 'NOTFALL: Gasgeruch, Rauch oder Feuer im Haus' },
      guestLabel: { en: 'We alert the building management', de: 'Wir alarmieren die Hausverwaltung' },
      priority: 'emergency',
      actFirst: true,
    }),
    {
      id: 'check_gas_boiler_after_alarm',
      when: allOf(isOneOf(KIND, ['gas_smell', 'co_alarm']), is(HEATING_SCOPE, 'unit')),
      team: 'maintenance',
      skill: 'heating',
      scopeLevel: 'unit',
      title: {
        en: 'Gas smell or CO alarm in a flat with its own gas boiler – the boiler stays off until a gas technician has checked it, after the emergency services released the flat',
        de: 'Gasgeruch oder CO-Alarm in einer Wohnung mit eigener Gastherme – die Therme bleibt aus, bis ein Gastechniker sie geprüft hat, nachdem die Einsatzkräfte die Wohnung freigegeben haben',
      },
      guestLabel: { en: 'We have the gas boiler checked before it is used again', de: 'Wir lassen die Gastherme prüfen, bevor sie wieder benutzt wird' },
      priority: 'emergency',
      due: { kind: 'asap' },
      needsAccess: true,
      actFirst: true,
      equipment: ['heating.description', 'boiler.description'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
  ],

  compensation: [],

  systemActions: [],

  media: { purpose: 'general', request: 'never', offerLiveSessionWhenUnclear: false },

  guestMessaging: {
    neverSay: [
      ...neverSayAnywhere,
      'to look for the source of the gas, open the boiler or try to put out a fire',
      'to go back into the apartment before the emergency services allowed it',
      'that it is probably nothing',
      'to send a photo or a video',
    ],
    tone: 'very short sentences; safety first; no questions before the safety note',
  },

  handoverWhen: [always],
}
