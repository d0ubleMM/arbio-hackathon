import type { Playbook } from '@core/contracts'
import { allOf, euros, is, neverSayAnywhere, SMALL_CHILD, smallChildFact } from './shared'

/**
 * A smoke detector beeps.
 *
 * A short beep every 30 to 60 seconds means a low battery or the end of the detector's life, never a fire.
 * The guest is never told to disable the detector, take it down or remove its battery: it is a legal duty
 * and it protects them. Knowledge "Hofgarten: smoke detectors" says the Ei Electronics detectors there have a
 * sealed 10-year battery that cannot be changed (the whole detector is replaced) and that guests may twist
 * the detector off its mount; we deliberately do not pass that on (assumption to confirm with the mentors).
 * Spares: Property Management keeps some (the Vienna office); the cleaner usually has none (S06).
 * A continuous loud alarm is a possible fire: safety note and a person.
 */

const SOUND = 'smoke_detector.sound'
const ROOM = 'smoke_detector.room'
const MODEL = 'smoke_detector.model_note'
const SPARE_ON_SITE = 'smoke_detector.spare_on_site'

export const smokeDetectorPlaybook: Playbook = {
  id: 'smoke_detector',
  version: 1,
  category: 'smoke_detector',
  title: { en: 'Smoke detector beeping', de: 'Rauchmelder piept' },
  description:
    'A smoke detector beeps or chirps at intervals (low battery or end of life), or sounds a continuous alarm. Also questions whether the battery may be removed. A continuous alarm with smoke or a burning smell is a fire: gas_or_fire.',
  examples: [
    'Der Rauchmelder im Kinderzimmer piept alle paar Sekunden und die Kinder können nicht schlafen.',
    'The smoke detector keeps beeping every few seconds.',
    'Der Rauchmelder piept immer noch. Dürfen wir die Batterie rausnehmen?',
    'Can we take the battery out of the smoke alarm?',
    'Something on the ceiling chirps every minute.',
    'Der Rauchmelder im Kinderzimmer piept. Das kann doch nicht sein.',
    'The fire alarm went off and will not stop.',
    'El detector de humo pita cada minuto.',
    'Le détecteur de fumée bipe sans arrêt.',
    'Il rilevatore di fumo continua a suonare.',
  ],
  safety: {
    emergency: false,
    alwaysHuman: false,
    guestSafetyNote: {
      en: 'If the alarm sounds loudly without stopping, or you smell smoke or burning, please leave the apartment with everyone and call 112.',
      de: 'Wenn der Alarm laut und ohne Pause ertönt oder Sie Rauch oder Brandgeruch bemerken, verlassen Sie bitte mit allen die Wohnung und rufen 112 an.',
    },
  },

  facts: [
    {
      key: SOUND,
      type: 'enum',
      options: ['short_beep', 'continuous_alarm'],
      description:
        'How the detector sounds. short_beep: a single short beep or chirp every few seconds to every minute. continuous_alarm: a loud alarm that does not stop.',
      source: 'guest',
      askGuest: {
        en: 'Is it a short beep every now and then, or a loud alarm that does not stop?',
        de: 'Ist es ein kurzer Piepton ab und zu oder ein lauter Alarm ohne Pause?',
      },
      summary: { en: 'The detector: {{value}}', de: 'Der Rauchmelder: {{value}}' },
      optionLabels: {
        short_beep: { en: 'beeps briefly at intervals', de: 'piept kurz in Abständen' },
        continuous_alarm: { en: 'sounds a continuous alarm', de: 'gibt Daueralarm' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    {
      key: ROOM,
      type: 'enum',
      options: ['hallway', 'bedroom', 'kids_room', 'living_room', 'kitchen', 'other'],
      description: 'Room in which the beeping detector hangs.',
      source: 'guest',
      askGuest: { en: 'In which room is the detector that beeps?', de: 'In welchem Raum hängt der Rauchmelder, der piept?' },
      summary: { en: 'Room: {{value}}', de: 'Raum: {{value}}' },
      optionLabels: {
        hallway: { en: 'Hallway', de: 'Flur' },
        bedroom: { en: 'Bedroom', de: 'Schlafzimmer' },
        kids_room: { en: 'Children’s room', de: 'Kinderzimmer' },
        living_room: { en: 'Living room', de: 'Wohnzimmer' },
        kitchen: { en: 'Kitchen', de: 'Küche' },
        other: { en: 'Another room', de: 'Anderer Raum' },
      },
      requiredFor: ['plan'],
    },
    {
      key: MODEL,
      type: 'text',
      description: 'What the unit data says about the smoke detectors (brand, battery type, e.g. "Battery smoke detectors, Ei Electronics, battery 10 years").',
      source: 'unit_attribute',
      attributeKey: 'equipment.smoke_detector.note',
      summary: { en: 'Detector type: {{value}}', de: 'Melder-Typ: {{value}}' },
      requiredFor: [],
    },
    {
      key: SPARE_ON_SITE,
      type: 'boolean',
      description:
        'true if the cleaner or field ops in the flat report that they have a spare battery or detector with them. false if they report they have none (S06: "He has no spare one"). Only from a contractor or staff report.',
      source: 'contractor',
      summary: { en: 'Spare on site: {{value}}', de: 'Ersatz vor Ort: {{value}}' },
      requiredFor: [],
    },
    smallChildFact,
  ],

  selfHelp: [
    {
      id: 'keep_detector_in_place',
      // Answers "may we take the battery out?" without disabling anything. Repairs nothing.
      when: is(SOUND, 'short_beep'),
      instruction: {
        en: 'A short beep at intervals means the detector needs a new battery or a replacement – there is no fire. Please leave it on the ceiling and keep the battery in: it still protects you. If the sound keeps someone awake, closing the door of that room helps until we have replaced it.',
        de: 'Ein kurzer Piepton in Abständen bedeutet, dass der Rauchmelder eine neue Batterie oder einen Ersatz braucht – es brennt nicht. Bitte lassen Sie ihn an der Decke und die Batterie drin: Er schützt Sie weiterhin. Wenn der Ton jemanden wach hält, hilft es, die Tür dieses Raums zu schließen, bis wir ihn ersetzt haben.',
      },
      requiresAttributes: [],
      maxAttempts: 1,
      liveCoachable: false,
    },
  ],

  evidence: [
    {
      id: 'detector_photo',
      description: { en: 'The beeping detector, with any label or blinking light', de: 'Der piepende Rauchmelder mit Aufschrift oder blinkendem Licht' },
      kind: 'still',
      required: false,
      hint: { en: 'From below is fine; no need to take it down.', de: 'Von unten genügt; bitte nicht abnehmen.' },
    },
  ],

  work: [
    {
      id: 'replace_smoke_detector',
      when: is(SOUND, 'short_beep'),
      team: 'local_ops',
      skill: 'smoke_detector',
      scopeLevel: 'unit',
      title: {
        en: 'Smoke detector beeps (low battery or end of life) – bring a spare and replace it today; sealed 10-year detectors are replaced whole. Do not count on the cleaner having a spare. Test the other detectors of the flat at the same visit.',
        de: 'Rauchmelder piept (Batterie schwach oder Lebensdauer erreicht) – Ersatz mitbringen und heute tauschen; versiegelte 10-Jahres-Melder werden komplett ersetzt. Nicht darauf verlassen, dass die Reinigung Ersatz dabei hat. Beim selben Besuch die übrigen Melder der Wohnung testen.',
      },
      guestLabel: { en: 'We replace the smoke detector', de: 'Wir tauschen den Rauchmelder aus' },
      priority: 'high',
      due: { kind: 'asap' },
      needsAccess: true,
      actFirst: false,
      equipment: ['equipment.smoke_detector.note', 'equipment.smoke_detector.location'],
      blockOnMissingEquipment: false,
      evidence: ['detector_photo'],
      likelyParts: [
        { en: 'Replacement detector of the same type (sealed 10-year battery)', de: 'Ersatzmelder gleichen Typs (fest verbaute 10-Jahres-Batterie)' },
        { en: '9 V battery for detectors with a changeable battery', de: '9-V-Batterie für Melder mit wechselbarer Batterie' },
      ],
    },
    {
      id: 'restock_spare_detectors',
      // S06: the cleaner in the flat had no spare. Future changeovers should not depend on a trip to the office.
      when: is(SPARE_ON_SITE, false),
      team: 'cleaning',
      skill: 'supplies',
      scopeLevel: 'building',
      title: {
        en: 'Cleaner had no spare smoke detector or battery – the cleaning partner keeps one spare for this building from now on (Property Management hands it over)',
        de: 'Reinigung hatte keinen Ersatz-Rauchmelder und keine Batterie – der Reinigungspartner hält ab jetzt einen Ersatz für dieses Haus bereit (Property Management übergibt ihn)',
      },
      guestLabel: { en: 'We restock spare parts for the building', de: 'Wir füllen Ersatzteile für das Haus auf' },
      priority: 'low',
      due: { kind: 'within_hours', hours: 72 },
      needsAccess: false,
      actFirst: false,
      equipment: ['equipment.smoke_detector.note'],
      blockOnMissingEquipment: false,
      evidence: [],
    },
  ],

  compensation: [
    {
      id: 'comp_sleepless_night',
      // Assumption to confirm with the mentors: a small voucher when a beeping detector cost the family a night.
      when: allOf(is(SOUND, 'short_beep'), is(SMALL_CHILD, true)),
      kind: 'voucher',
      basis: { type: 'fixed', amount: euros(15) },
      offer: 'on_request',
    },
  ],

  systemActions: [],

  media: { purpose: 'device_error', request: 'when_unclear', offerLiveSessionWhenUnclear: false },

  guestMessaging: {
    neverSay: [
      ...neverSayAnywhere,
      'that the guest may remove the battery, twist the detector off, cover it or disable it in any other way',
      'that a beeping detector can simply be ignored',
      'instructions to climb on furniture to reach the detector',
    ],
    tone: 'reassuring: say first that a short beep is not a fire, then what we do and by when',
  },

  // A continuous alarm may be a real fire: a person takes over at once.
  handoverWhen: [is(SOUND, 'continuous_alarm')],
}
