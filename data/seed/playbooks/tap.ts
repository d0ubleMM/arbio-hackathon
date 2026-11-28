import type { Condition, LocalizedText, Playbook } from '@core/contracts'
import { allOf, anyOf, confirmed, euros, is, isOneOf, neverSayAnywhere, NIGHTS_AFFECTED, not, WATER_ON_FLOOR, waterOnFloorFact } from './shared'

/**
 * Dripping or leaking tap: not an emergency, and the showcase of the live video session.
 *
 * The guest first closes the tap fully (a live session can watch the spout). If it still drips, a plumber
 * is sent at unit scope before the next arrival, and the brief names the tap that is installed in that room
 * (equipment.<slug>.model from units.json), because the right cartridge depends on the model and the wrong
 * one means a second visit. A close-up and a photo of the connection under the basin go on the ticket.
 * Water on the floor is a leak: the case hands over (and belongs to the water_leak playbook).
 * Stadtbahn Studio: the owner does small things like a dripping tap himself and wants to be asked first
 * (knowledge "Stadtbahn Studio: working with the owner"); the reconciler's owner rules decide that.
 */

const LOCATION = 'tap.location'
const SYMPTOM = 'tap.symptom'
const DRIPS_AFTER_CLOSING = 'tap.drips_after_closing'

const BASIN_TAPS = ['kitchen', 'bathroom_sink']
const SHOWER_OR_BATH = ['shower', 'bathtub']

/** A defect that closing the tap does not cure. A tap that cannot be closed at all has its own, faster rule. */
const needsRepair: Condition = anyOf(
  allOf(is(SYMPTOM, 'drips'), is(DRIPS_AFTER_CLOSING, true)),
  isOneOf(SYMPTOM, ['leaks_at_base', 'sprays']),
)

const runsAndCannotBeClosed: Condition = allOf(is(SYMPTOM, 'does_not_close'), is(DRIPS_AFTER_CLOSING, true))

const basinTapParts: LocalizedText[] = [
  { en: 'Cartridge or valve insert matching the tap model', de: 'Kartusche bzw. Ventiloberteil passend zum Armaturenmodell' },
  { en: 'Set of seals and O-rings', de: 'Satz Dichtungen und O-Ringe' },
  { en: 'Aerator M22/M24', de: 'Strahlregler M22/M24' },
  { en: 'Flexible connection hoses 3/8"', de: 'Flexschläuche 3/8"' },
]

export const tapPlaybook: Playbook = {
  id: 'tap',
  version: 2,
  category: 'tap',
  title: { en: 'Dripping or leaking tap', de: 'Tropfender oder undichter Wasserhahn' },
  description:
    'A tap, shower mixer or other water fixture drips, will not turn off completely, leaks at its base or connection, or sprays. The water ends up in the basin, bathtub or shower tray: a nuisance and a repair, not an emergency. Water on the floor or from the ceiling is a water leak instead.',
  examples: [
    'Der Wasserhahn im Bad tropft die ganze Zeit.',
    'The tap in the bathroom keeps dripping.',
    'Der Hahn in der Küche lässt sich nicht ganz zudrehen.',
    'The kitchen faucet will not turn off completely.',
    'Die Dusche tropft nach, auch wenn sie zugedreht ist.',
    'Water sprays out at the side of the tap.',
    'Am Waschbecken tritt unten an der Armatur Wasser aus.',
    'The shower head drips all night and keeps us awake.',
    'El grifo del baño gotea todo el tiempo.',
    'Le robinet de la cuisine goutte sans arrêt.',
    'Il rubinetto del bagno perde.',
  ],
  safety: { emergency: false, alwaysHuman: false },

  facts: [
    {
      key: LOCATION,
      type: 'enum',
      options: ['kitchen', 'bathroom_sink', 'shower', 'bathtub', 'other'],
      description:
        'Which fixture has the problem. kitchen: kitchen sink tap. bathroom_sink: washbasin tap in the bathroom or guest toilet. shower: shower mixer, head or hose. bathtub: bathtub tap. other: any other tap or water connection. Only what the guest states or the media shows.',
      source: 'guest',
      askGuest: { en: 'Which tap is it?', de: 'Um welchen Wasserhahn geht es?' },
      summary: { en: 'Affected tap: {{value}}', de: 'Betroffener Wasserhahn: {{value}}' },
      optionLabels: {
        kitchen: { en: 'Kitchen', de: 'Küche' },
        bathroom_sink: { en: 'Bathroom sink', de: 'Waschbecken im Bad' },
        shower: { en: 'Shower', de: 'Dusche' },
        bathtub: { en: 'Bathtub', de: 'Badewanne' },
        other: { en: 'Somewhere else', de: 'Woanders' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    {
      key: SYMPTOM,
      type: 'enum',
      options: ['drips', 'does_not_close', 'leaks_at_base', 'sprays'],
      description:
        'What the fixture does. drips: single drops fall although it is turned off. does_not_close: it cannot be turned off, water keeps running in a stream or trickle. leaks_at_base: water escapes at the base, handle, hose or connection, not from the spout. sprays: water sprays sideways when open.',
      source: 'guest',
      askGuest: { en: 'What exactly is the tap doing?', de: 'Was genau macht der Wasserhahn?' },
      summary: { en: 'Problem: {{value}}', de: 'Problem: {{value}}' },
      optionLabels: {
        drips: { en: 'Drips', de: 'Tropft' },
        does_not_close: { en: 'Will not turn off', de: 'Lässt sich nicht zudrehen' },
        leaks_at_base: { en: 'Leaks at the base or underneath', de: 'Undicht am Sockel oder darunter' },
        sprays: { en: 'Sprays sideways', de: 'Spritzt zur Seite' },
      },
      requiredFor: ['self_help', 'plan'],
    },
    {
      key: DRIPS_AFTER_CLOSING,
      type: 'boolean',
      description:
        'true if the tap still drips or runs after the guest closed it fully. false if it stops completely once closed fully. Set only if the guest says they closed it fully or the media shows the closed tap for several seconds; a first report like "the tap drips" is not enough.',
      source: 'guest',
      askGuest: {
        en: 'With the tap closed all the way, is water still coming out?',
        de: 'Kommt noch Wasser, wenn der Hahn ganz zugedreht ist?',
      },
      summary: { en: 'Still drips when fully closed: {{value}}', de: 'Tropft auch ganz zugedreht weiter: {{value}}' },
      requiredFor: ['plan'],
    },
    // Asked before any plan: a repair "before the next check-in" is only right while the water stays in the basin.
    waterOnFloorFact(['plan']),
  ],

  selfHelp: [
    {
      id: 'close_fully',
      // Offered until someone has confirmed what happens with the tap closed, also when a model only inferred it.
      when: allOf(isOneOf(SYMPTOM, ['drips', 'does_not_close']), not(isOneOf(LOCATION, SHOWER_OR_BATH)), not(confirmed(DRIPS_AFTER_CLOSING))),
      instruction: {
        en: 'Please close the tap all the way: move the handle to the off position, firmly but without force. Then watch the spout for ten seconds.',
        de: 'Bitte drehen Sie den Wasserhahn ganz zu: den Hebel oder Griff bis zum Anschlag in die Aus-Stellung, fest, aber ohne Gewalt. Beobachten Sie danach zehn Sekunden lang den Auslauf.',
      },
      requiresAttributes: [],
      successCheck: {
        en: 'No drop falls from the spout for ten seconds.',
        de: 'Zehn Sekunden lang fällt kein Tropfen aus dem Auslauf.',
      },
      resolves: { fact: DRIPS_AFTER_CLOSING, value: false },
      maxAttempts: 1,
      liveCoachable: true,
    },
    {
      id: 'wait_for_shower_to_drain',
      when: allOf(is(SYMPTOM, 'drips'), isOneOf(LOCATION, SHOWER_OR_BATH), not(confirmed(DRIPS_AFTER_CLOSING))),
      instruction: {
        en: 'Please close the shower or bath mixer all the way. A little water stays in the shower head and hose and can drip for a few minutes while they empty – that is normal. Please look again in about ten minutes.',
        de: 'Bitte drehen Sie die Armatur an Dusche oder Badewanne ganz zu. Im Duschkopf und im Schlauch steht noch etwas Wasser, das einige Minuten nachtropfen kann – das ist normal. Schauen Sie bitte in etwa zehn Minuten noch einmal nach.',
      },
      requiresAttributes: [],
      successCheck: {
        en: 'Ten minutes after closing, nothing drips any more.',
        de: 'Zehn Minuten nach dem Zudrehen tropft nichts mehr.',
      },
      resolves: { fact: DRIPS_AFTER_CLOSING, value: false },
      maxAttempts: 1,
      // Nothing to watch for ten minutes.
      liveCoachable: false,
    },
    {
      id: 'shut_angle_valves',
      // Stops the water until the plumber comes. It repairs nothing, so it resolves no fact.
      when: allOf(runsAndCannotBeClosed, isOneOf(LOCATION, BASIN_TAPS)),
      instruction: {
        en: 'Let us stop the water for now. Under the basin there are one or two small valves on the pipes coming out of the wall. Please turn each of them clockwise until it stops. This shuts off only this tap; everything else in the apartment keeps working.',
        de: 'Stoppen wir das Wasser erst einmal. Unter dem Becken sitzen an den Leitungen aus der Wand ein oder zwei kleine Ventile. Bitte drehen Sie jedes im Uhrzeigersinn bis zum Anschlag zu. Das sperrt nur diesen Wasserhahn ab, alles andere in der Wohnung funktioniert weiter.',
      },
      requiresAttributes: [],
      successCheck: { en: 'No more water comes out of the tap.', de: 'Aus dem Wasserhahn kommt kein Wasser mehr.' },
      maxAttempts: 1,
      liveCoachable: true,
    },
  ],

  evidence: [
    {
      id: 'tap_closeup',
      description: { en: 'Close-up of the tap with handle and spout', de: 'Nahaufnahme des Wasserhahns mit Griff und Auslauf' },
      kind: 'still',
      required: true,
      hint: {
        en: 'From about 30 cm, with the light on, so that the shape and any brand name can be seen.',
        de: 'Aus etwa 30 cm Abstand und bei Licht, sodass Form und ein Markenname zu erkennen sind.',
      },
    },
    {
      id: 'connection_below',
      description: { en: 'Connections under the basin: valves and hoses', de: 'Anschlüsse unter dem Becken: Eckventile und Schläuche' },
      kind: 'still',
      required: false,
      hint: {
        en: 'Open the cabinet under the basin and photograph the pipes at the wall.',
        de: 'Schrank unter dem Becken öffnen und die Leitungen an der Wand fotografieren.',
      },
    },
    {
      id: 'drip_clip',
      description: {
        en: 'Short video of the closed tap that shows how fast it drips',
        de: 'Kurzes Video des geschlossenen Hahns, das zeigt, wie schnell er tropft',
      },
      kind: 'clip',
      required: false,
      hint: { en: 'Ten seconds are enough.', de: 'Zehn Sekunden genügen.' },
    },
  ],

  work: [
    {
      id: 'repair_tap_bathroom',
      when: allOf(needsRepair, is(LOCATION, 'bathroom_sink')),
      team: 'maintenance',
      skill: 'plumbing',
      scopeLevel: 'unit',
      title: {
        en: 'Bathroom basin tap drips or leaks – repair (cartridge, seals, hoses)',
        de: 'Waschtischarmatur im Bad tropft oder ist undicht – instand setzen (Kartusche, Dichtungen, Schläuche)',
      },
      guestLabel: { en: 'We send a plumber for the bathroom tap', de: 'Wir schicken einen Installateur für den Wasserhahn im Bad' },
      priority: 'normal',
      due: { kind: 'before_next_checkin', bufferHours: 4 },
      needsAccess: true,
      actFirst: false,
      equipment: ['equipment.bathroom_tap.brand', 'equipment.bathroom_tap.model'],
      // Not urgent, and the model decides which cartridge fits: one short question beats a second call-out.
      blockOnMissingEquipment: true,
      evidence: ['tap_closeup', 'connection_below', 'drip_clip'],
      likelyParts: basinTapParts,
    },
    {
      id: 'repair_tap_kitchen',
      when: allOf(needsRepair, is(LOCATION, 'kitchen')),
      team: 'maintenance',
      skill: 'plumbing',
      scopeLevel: 'unit',
      title: {
        en: 'Kitchen tap drips or leaks – repair (cartridge, seals, hoses)',
        de: 'Küchenarmatur tropft oder ist undicht – instand setzen (Kartusche, Dichtungen, Schläuche)',
      },
      guestLabel: { en: 'We send a plumber for the kitchen tap', de: 'Wir schicken einen Installateur für den Wasserhahn in der Küche' },
      priority: 'normal',
      due: { kind: 'before_next_checkin', bufferHours: 4 },
      needsAccess: true,
      actFirst: false,
      equipment: ['equipment.kitchen_tap.brand', 'equipment.kitchen_tap.model'],
      blockOnMissingEquipment: true,
      evidence: ['tap_closeup', 'connection_below', 'drip_clip'],
      likelyParts: basinTapParts,
    },
    {
      id: 'repair_shower_fitting',
      when: allOf(needsRepair, isOneOf(LOCATION, SHOWER_OR_BATH)),
      team: 'maintenance',
      skill: 'plumbing',
      scopeLevel: 'unit',
      title: {
        en: 'Shower or bath mixer drips or leaks – repair (cartridge, hose, seals)',
        de: 'Armatur an Dusche oder Wanne tropft oder ist undicht – instand setzen (Kartusche, Schlauch, Dichtungen)',
      },
      guestLabel: { en: 'We send a plumber for the shower', de: 'Wir schicken einen Installateur für die Dusche' },
      priority: 'normal',
      due: { kind: 'before_next_checkin', bufferHours: 4 },
      needsAccess: true,
      actFirst: false,
      equipment: ['equipment.shower_mixer.brand', 'equipment.shower_mixer.model'],
      // The recorded fitting may not be the one at a bathtub, so its absence must not hold the job back.
      blockOnMissingEquipment: false,
      evidence: ['tap_closeup', 'drip_clip'],
      likelyParts: [
        { en: 'Thermostat or mixer cartridge matching the fitting', de: 'Thermostat- bzw. Mischkartusche passend zur Armatur' },
        { en: 'Shower hose with seals', de: 'Brauseschlauch mit Dichtungen' },
      ],
    },
    {
      id: 'repair_tap_other',
      when: allOf(needsRepair, is(LOCATION, 'other')),
      team: 'maintenance',
      skill: 'plumbing',
      scopeLevel: 'unit',
      title: {
        en: 'Tap or water connection drips or leaks – check and repair',
        de: 'Wasserhahn oder Wasseranschluss tropft oder ist undicht – prüfen und instand setzen',
      },
      guestLabel: { en: 'We send a plumber for the tap', de: 'Wir schicken einen Installateur für den Wasserhahn' },
      priority: 'normal',
      due: { kind: 'before_next_checkin', bufferHours: 4 },
      needsAccess: true,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: ['tap_closeup', 'drip_clip'],
    },
    {
      id: 'stop_running_tap',
      when: runsAndCannotBeClosed,
      team: 'maintenance',
      skill: 'plumbing',
      scopeLevel: 'unit',
      title: {
        en: 'Tap cannot be turned off, water keeps running – stop and repair',
        de: 'Wasserhahn lässt sich nicht schließen, Wasser läuft – abstellen und instand setzen',
      },
      guestLabel: {
        en: 'We send a plumber as a priority for the tap that will not turn off',
        de: 'Wir schicken vorrangig einen Installateur für den Wasserhahn, der sich nicht schließen lässt',
      },
      priority: 'high',
      due: { kind: 'within_hours', hours: 24 },
      needsAccess: true,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: ['tap_closeup', 'connection_below'],
      likelyParts: basinTapParts,
    },
    {
      id: 'inspect_tap_after_closing',
      // The drip stopped once the tap was closed firmly: usually a worn cartridge that the next guest reports again.
      when: allOf(is(DRIPS_AFTER_CLOSING, false), isOneOf(SYMPTOM, ['drips', 'does_not_close']), isOneOf(LOCATION, [...BASIN_TAPS, 'other'])),
      team: 'maintenance',
      skill: 'plumbing',
      scopeLevel: 'unit',
      title: {
        en: 'Tap dripped until it was closed firmly – check cartridge and seals at the next changeover',
        de: 'Wasserhahn tropfte, bis er fest zugedreht wurde – Kartusche und Dichtungen beim nächsten Wechsel prüfen',
      },
      guestLabel: {
        en: 'We have the tap checked – nothing more for you to do',
        de: 'Wir lassen den Wasserhahn überprüfen – für Sie ist nichts weiter zu tun',
      },
      priority: 'low',
      due: { kind: 'before_next_checkin', bufferHours: 4 },
      // Done at the changeover, when the apartment is empty.
      needsAccess: false,
      actFirst: false,
      equipment: [],
      blockOnMissingEquipment: false,
      evidence: ['tap_closeup'],
    },
  ],

  compensation: [
    {
      id: 'comp_tap_goodwill',
      // Assumption to confirm with the mentors: a small voucher for a tap that drips through the stay.
      when: allOf(is(SYMPTOM, 'drips'), is(DRIPS_AFTER_CLOSING, true)),
      kind: 'voucher',
      basis: { type: 'fixed', amount: euros(10) },
      offer: 'on_request',
    },
    {
      id: 'comp_tap_unusable',
      // Assumption: 10 % per night while a tap cannot be closed.
      when: runsAndCannotBeClosed,
      kind: 'refund',
      basis: { type: 'percent_of_nightly_rate', percent: 10, nightsFact: NIGHTS_AFFECTED },
      offer: 'on_request',
    },
  ],

  systemActions: [],

  media: { purpose: 'damage', request: 'when_unclear', offerLiveSessionWhenUnclear: true },

  guestMessaging: {
    neverSay: [
      ...neverSayAnywhere,
      'that a dripping tap is not worth a visit',
      'instructions to take apart the tap, the aerator or any pipe',
    ],
    tone: 'calm and practical; one instruction at a time',
  },

  // Water on the floor is no longer a tap but a leak: a person takes over and the case belongs to water_leak.
  handoverWhen: [is(WATER_ON_FLOOR, true)],
}
