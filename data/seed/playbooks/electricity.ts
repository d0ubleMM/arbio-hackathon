import type { Condition, Playbook } from '@core/contracts'
import {
  allOf,
  callBuildingManagement,
  EXPECTED_FIX,
  expectedFixFact,
  is,
  isOneOf,
  neverSayAnywhere,
  NIGHTS_AFFECTED,
  not,
  OTHERS_AFFECTED,
  othersAffectedFact,
  SMALL_CHILD,
  smallChildFact,
  buildingEscalation,
} from './shared'

/**
 * No power in the whole apartment, in some rooms, or at one socket.
 *
 * The fuse box location comes from the unit data (fusebox.location, e.g. "in the hallway above the door").
 * A tripped switch is the guest's to push up once. If the staircase or the neighbours are dark too, it is the
 * building or the grid: HOW_WE_WORK #11 says nobody from Arbio touches the building's wiring, so Guest
 * Communication calls the building management. Inside the flat, our electrician comes.
 */

const EXTENT = 'electricity.extent'
const RESTORED = 'electricity.restored'
const KEEPS_TRIPPING = 'electricity.keeps_tripping'
const BURNING_SMELL = 'electricity.burning_smell'

const outage: Condition = isOneOf(EXTENT, ['whole_flat', 'some_rooms'])
const stillOff: Condition = is(RESTORED, false)
const onlyThisFlat: Condition = not(is(OTHERS_AFFECTED, true))

export const electricityPlaybook: Playbook = {
  id: 'electricity',
  version: 1,
  category: 'electricity',
  title: { en: 'No power', de: 'Kein Strom' },
  description:
    'No electricity in the whole apartment, in some rooms, or at one socket; the fuse keeps tripping; lights do not work. Covers the fuse box of the flat and outages of the whole building or street. A burning smell, sparks or smoke is a safety matter.',
  examples: [
    'Wir haben keinen Strom in der Wohnung.',
    'The power is out in the whole apartment.',
    'In der Küche funktionieren die Steckdosen nicht mehr.',
    'The lights in the bedroom stopped working.',
    'Die Sicherung fliegt immer wieder raus.',
    'Every time we use the kettle the power goes off.',
    'The staircase is dark too, I think the whole building has no power.',
    'This socket does not work.',
    'No hay luz en el apartamento.',
    "Il n'y a plus d'électricité.",
    "Non c'è corrente.",
  ],
  safety: {
    emergency: false,
    alwaysHuman: false,
    guestSafetyNote: {
      en: 'If you smell burning or see sparks or smoke, please do not touch the fuse box or the socket, unplug nothing that is hot, leave the room and tell me right away. If there is fire or smoke, leave the apartment and call 112.',
      de: 'Wenn Sie Brandgeruch bemerken oder Funken oder Rauch sehen, fassen Sie bitte weder den Sicherungskasten noch die Steckdose an, ziehen Sie keinen heißen Stecker, verlassen Sie den Raum und sagen Sie mir sofort Bescheid. Bei Feuer oder Rauch verlassen Sie die Wohnung und rufen 112 an.',
    },
  },

  facts: [
    {
      key: EXTENT,
      type: 'enum',
      options: ['whole_flat', 'some_rooms', 'one_socket'],
      description:
        'How much is without power. whole_flat: nothing electric works in the apartment. some_rooms: some rooms, lights or a group of sockets are dead, the rest works. one_socket: a single socket or switch does not work.',
      source: 'guest',
      askGuest: {
        en: 'Is the whole apartment without power, or only some rooms or one socket?',
        de: 'Ist die ganze Wohnung ohne Strom oder nur einzelne Räume oder eine Steckdose?',
      },
      summary: { en: 'Without power: {{value}}', de: 'Ohne Strom: {{value}}' },
      optionLabels: {
        whole_flat: { en: 'the whole apartment', de: 'die ganze Wohnung' },
        some_rooms: { en: 'some rooms', de: 'einzelne Räume' },
        one_socket: { en: 'one socket or switch', de: 'eine Steckdose oder ein Schalter' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    {
      key: RESTORED,
      type: 'boolean',
      description:
        'true if the power works again where it was missing. false if it is still off after what was tried, or the guest says so explicitly. Do not set from the first report alone.',
      source: 'guest',
      askGuest: { en: 'Is the power back now?', de: 'Ist der Strom jetzt wieder da?' },
      summary: { en: 'Power back: {{value}}', de: 'Strom wieder da: {{value}}' },
      requiredFor: ['plan'],
    },
    {
      key: KEEPS_TRIPPING,
      type: 'boolean',
      description:
        'true if a switch in the fuse box jumps down again right after it was pushed up, or every time a certain device is used. false if it stays up. Leave unset otherwise.',
      source: 'guest',
      summary: { en: 'The fuse keeps tripping: {{value}}', de: 'Die Sicherung fliegt immer wieder raus: {{value}}' },
      requiredFor: [],
    },
    {
      key: BURNING_SMELL,
      type: 'boolean',
      description:
        'true if the guest mentions a burning smell, sparks, smoke, a hot or blackened socket or crackling from the fuse box. Leave unset otherwise.',
      source: 'guest',
      summary: { en: 'Burning smell or sparks: {{value}}', de: 'Brandgeruch oder Funken: {{value}}' },
      requiredFor: [],
    },
    othersAffectedFact,
    expectedFixFact,
    smallChildFact,
  ],

  selfHelp: [
    {
      id: 'check_fuse_box',
      when: allOf(outage, onlyThisFlat, not(is(BURNING_SMELL, true))),
      instruction: {
        en: 'The fuse box is here: {{unit.fusebox.location}}. Please look for a switch that points down, also the wider one marked FI or RCD. Push it up once, firmly. If it jumps down again at once, leave it down and tell me.',
        de: 'Der Sicherungskasten ist hier: {{unit.fusebox.location}}. Bitte suchen Sie einen Schalter, der nach unten zeigt, auch den breiteren mit der Aufschrift FI. Drücken Sie ihn einmal kräftig nach oben. Springt er sofort wieder herunter, lassen Sie ihn unten und sagen Sie mir Bescheid.',
      },
      requiresAttributes: ['fusebox.location'],
      successCheck: { en: 'The switch stays up and the lights work again.', de: 'Der Schalter bleibt oben und das Licht geht wieder.' },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      liveCoachable: true,
    },
    {
      id: 'unplug_and_retry',
      when: allOf(is(KEEPS_TRIPPING, true), onlyThisFlat, not(is(BURNING_SMELL, true))),
      instruction: {
        en: 'Something plugged in may be making the switch trip. Please unplug the devices in the rooms without power (kettle, heater, hair dryer, lamps), then push the switch up once more. If it stays up, plug the devices back in one by one and tell me which one makes it trip.',
        de: 'Vielleicht löst ein eingestecktes Gerät die Sicherung aus. Bitte ziehen Sie in den Räumen ohne Strom die Stecker (Wasserkocher, Heizgerät, Föhn, Lampen) und drücken Sie den Schalter noch einmal nach oben. Bleibt er oben, stecken Sie die Geräte einzeln wieder ein und sagen Sie mir, bei welchem er herausspringt.',
      },
      requiresAttributes: [],
      successCheck: { en: 'The switch stays up with the devices unplugged.', de: 'Der Schalter bleibt oben, wenn die Geräte ausgesteckt sind.' },
      resolves: { fact: RESTORED, value: true },
      maxAttempts: 1,
      liveCoachable: true,
    },
    {
      id: 'try_other_socket',
      when: is(EXTENT, 'one_socket'),
      instruction: {
        en: 'Please try the device in another socket for now. If the other socket works, only this one is faulty – please do not use it until it has been checked.',
        de: 'Bitte probieren Sie das Gerät vorerst an einer anderen Steckdose. Funktioniert es dort, ist nur diese eine Steckdose defekt – bitte benutzen Sie sie nicht, bis sie geprüft ist.',
      },
      requiresAttributes: [],
      successCheck: { en: 'The device works at another socket.', de: 'Das Gerät funktioniert an einer anderen Steckdose.' },
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [
    {
      id: 'fuse_box',
      description: { en: 'The open fuse box with all switches visible', de: 'Der geöffnete Sicherungskasten mit allen Schaltern' },
      kind: 'still',
      required: false,
      hint: { en: 'Use the phone light if it is dark.', de: 'Bei Dunkelheit mit der Handylampe.' },
    },
    {
      id: 'faulty_socket',
      description: { en: 'The socket or switch that does not work', de: 'Die Steckdose bzw. der Schalter, der nicht funktioniert' },
      kind: 'still',
      required: false,
    },
  ],

  work: [
    {
      id: 'electrician_whole_flat',
      when: allOf(is(EXTENT, 'whole_flat'), stillOff, onlyThisFlat),
      team: 'maintenance',
      skill: 'electrical',
      scopeLevel: 'unit',
      title: {
        en: 'No power in the whole apartment although the building has power – find and fix the fault (fuse box: see equipment)',
        de: 'Kein Strom in der ganzen Wohnung, das Haus hat Strom – Fehler finden und beheben (Sicherungskasten: siehe Ausstattung)',
      },
      guestLabel: { en: 'We send an electrician', de: 'Wir schicken einen Elektriker' },
      priority: 'high',
      due: { kind: 'asap' },
      needsAccess: true,
      actFirst: false,
      equipment: ['electrical.description', 'fusebox.location'],
      blockOnMissingEquipment: false,
      evidence: ['fuse_box'],
    },
    {
      id: 'electrician_partial',
      when: allOf(is(EXTENT, 'some_rooms'), stillOff, onlyThisFlat),
      team: 'maintenance',
      skill: 'electrical',
      scopeLevel: 'unit',
      title: {
        en: 'Some rooms without power or a fuse that keeps tripping – find the faulty circuit or device',
        de: 'Einzelne Räume ohne Strom oder Sicherung fliegt immer wieder – fehlerhaften Stromkreis oder Gerät finden',
      },
      guestLabel: { en: 'We send an electrician', de: 'Wir schicken einen Elektriker' },
      priority: 'normal',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: true,
      actFirst: false,
      equipment: ['electrical.description', 'fusebox.location'],
      blockOnMissingEquipment: false,
      evidence: ['fuse_box'],
    },
    {
      id: 'repair_socket',
      when: is(EXTENT, 'one_socket'),
      team: 'maintenance',
      skill: 'electrical',
      scopeLevel: 'unit',
      title: { en: 'Single socket or switch does not work – check and replace', de: 'Einzelne Steckdose oder Schalter defekt – prüfen und tauschen' },
      guestLabel: { en: 'We have the socket checked', de: 'Wir lassen die Steckdose prüfen' },
      priority: 'low',
      due: { kind: 'before_next_checkin', bufferHours: 4 },
      needsAccess: true,
      actFirst: false,
      equipment: ['electrical.description'],
      blockOnMissingEquipment: false,
      evidence: ['faulty_socket'],
    },
    {
      id: 'electrician_burning_smell',
      when: is(BURNING_SMELL, true),
      team: 'maintenance',
      skill: 'electrical',
      scopeLevel: 'unit',
      title: {
        en: 'URGENT: burning smell, sparks or a hot socket – emergency electrician; the circuit stays off until checked',
        de: 'DRINGEND: Brandgeruch, Funken oder heiße Steckdose – Elektro-Notdienst; der Stromkreis bleibt bis zur Prüfung aus',
      },
      guestLabel: { en: 'We send an electrician right away', de: 'Wir schicken sofort einen Elektriker' },
      priority: 'emergency',
      due: { kind: 'asap' },
      needsAccess: true,
      actFirst: true,
      equipment: ['electrical.description', 'fusebox.location'],
      blockOnMissingEquipment: false,
      evidence: ['fuse_box', 'faulty_socket'],
    },
    callBuildingManagement({
      id: 'call_building_management_power',
      when: allOf(outage, is(OTHERS_AFFECTED, true)),
      what: {
        en: 'Power out in the building or the street – also check the grid operator’s outage map',
        de: 'Stromausfall im Haus oder in der Straße – auch die Störungskarte des Netzbetreibers prüfen',
      },
      guestLabel: { en: 'We are in contact with the building management about the power', de: 'Wir sind wegen des Stroms mit der Hausverwaltung in Kontakt' },
    }),
    buildingEscalation({
      id: 'escalate_building_power',
      when: allOf(outage, is(OTHERS_AFFECTED, true), stillOff, is(EXPECTED_FIX, 'not_today')),
      what: { en: 'Power out in the building', de: 'Stromausfall im Haus' },
    }),
  ],

  compensation: [
    {
      id: 'comp_power_out',
      // Assumption to confirm with the mentors: 20 % per night without power in the whole apartment.
      when: allOf(is(EXTENT, 'whole_flat'), stillOff),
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
      'instructions to open the fuse box cover, change fuses with tools, or touch wires',
      'to push a switch up more than once after it tripped again',
      'when the power of the building or the street will be back, unless the building management or the grid operator said so',
    ],
    tone: 'calm and concrete; in the dark one short step at a time',
  },

  // Burning smell or sparks: a person takes over at once. A small child in a flat without any power: too.
  handoverWhen: [is(BURNING_SMELL, true), allOf(is(EXTENT, 'whole_flat'), stillOff, is(SMALL_CHILD, true))],

  incident: { mergeScope: 'building', minReports: 2, withinHours: 6 },
}
