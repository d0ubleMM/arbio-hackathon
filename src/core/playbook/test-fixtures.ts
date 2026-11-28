import { RESERVED_FACTS } from '@core/contracts'
import type { FactAssertion, FactProvenance, FactSet, FactValue, IsoTime, Playbook } from '@core/contracts'

/** Fixtures for the tests of this module. Not used by production code. */

const AT = '2026-11-28T12:00:00.000Z' as IsoTime

export function fact(key: string, value: FactValue, provenance: FactProvenance = 'inferred'): FactAssertion {
  return { key, value, provenance, at: AT }
}

/** A fact set in which every fact has the same provenance. */
export function factSet(values: Record<string, FactValue>, provenance: FactProvenance = 'inferred'): FactSet {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, fact(key, value, provenance)]))
}

/** Freezes a value and everything in it, so that a test fails loudly if the code under test mutates it. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

/** A playbook that uses every part of the contract: a dripping tap. Returns a fresh object on every call. */
export function tapPlaybook(): Playbook {
  return {
    id: 'tap_drip',
    version: 3,
    category: 'tap',
    title: { en: 'Dripping tap', de: 'Tropfender Wasserhahn' },
    description: 'A tap drips or does not close fully.',
    examples: ['The tap in the bathroom keeps dripping', 'Der Wasserhahn tropft die ganze Nacht'],
    safety: {
      emergency: false,
      alwaysHuman: false,
      guestSafetyNote: { en: 'Please put a towel under the tap.', de: 'Bitte legen Sie ein Handtuch unter den Hahn.' },
    },
    facts: [
      {
        key: 'tap.location',
        type: 'enum',
        options: ['kitchen', 'bathroom'],
        description: 'Which tap is affected.',
        source: 'guest',
        askGuest: { en: 'Which tap is dripping?', de: 'Welcher Wasserhahn tropft?' },
        summary: { en: 'The tap in the {{value}} drips.', de: 'Der Wasserhahn im Raum {{value}} tropft.' },
        optionLabels: { kitchen: { en: 'kitchen', de: 'Küche' }, bathroom: { en: 'bathroom', de: 'Bad' } },
        requiredFor: ['self_help', 'plan'],
      },
      {
        key: 'tap.drips_after_closing',
        type: 'boolean',
        description: 'Whether the tap still drips after it was closed fully.',
        source: 'guest',
        askGuest: { en: 'Does it still drip when fully closed?', de: 'Tropft er noch, wenn er ganz zu ist?' },
        requiredFor: ['plan'],
      },
      {
        key: 'tap.visible_damage',
        type: 'boolean',
        description: 'Whether the picture shows water damage around the tap.',
        source: 'media',
        requiredFor: ['plan'],
      },
      {
        key: 'tap.drops_per_minute',
        type: 'number',
        description: 'Roughly how many drops fall per minute.',
        source: 'guest',
        askGuest: { en: 'About how many drops a minute?', de: 'Etwa wie viele Tropfen pro Minute?' },
        requiredFor: [],
      },
      {
        key: 'tap.model',
        type: 'text',
        description: 'The tap that is installed.',
        source: 'unit_attribute',
        attributeKey: 'bathroom.tap.model',
        requiredFor: ['plan'],
      },
      {
        key: 'stay.nights_left',
        type: 'number',
        description: 'Nights until check-out.',
        source: 'reservation',
        requiredFor: ['plan'],
      },
      {
        key: 'tap.part_needed',
        type: 'text',
        description: 'The part the plumber says is needed.',
        source: 'contractor',
        requiredFor: ['plan'],
      },
    ],
    selfHelp: [
      {
        id: 'close_fully',
        when: { fact: 'tap.location', op: 'known' },
        instruction: { en: 'Please turn the tap fully to the right.', de: 'Bitte drehen Sie den Hahn ganz nach rechts.' },
        requiresAttributes: [],
        successCheck: { en: 'No more drops for ten seconds.', de: 'Zehn Sekunden lang kein Tropfen mehr.' },
        resolves: { fact: 'tap.drips_after_closing', value: false },
        maxAttempts: 2,
        liveCoachable: true,
      },
      {
        id: 'close_valve',
        when: { all: [{ fact: 'tap.drips_after_closing', op: 'eq', value: true }, { not: { fact: 'tap.visible_damage', op: 'eq', value: true } }] },
        instruction: {
          en: 'Close the valve: {{unit.water.main_valve_location}}.',
          de: 'Schließen Sie das Ventil: {{unit.water.main_valve_location}}.',
        },
        requiresAttributes: ['water.main_valve_location'],
        maxAttempts: 1,
        liveCoachable: false,
      },
    ],
    evidence: [
      {
        id: 'tap_closeup',
        description: { en: 'Close-up of the tap', de: 'Nahaufnahme des Hahns' },
        kind: 'still',
        required: true,
        hint: { en: 'Include the handle.', de: 'Der Griff sollte zu sehen sein.' },
      },
      { id: 'drip_clip', description: { en: 'Clip of the dripping', de: 'Video des Tropfens' }, kind: 'clip', required: false },
    ],
    work: [
      {
        id: 'repair_tap',
        when: { fact: 'tap.drips_after_closing', op: 'eq', value: true },
        team: 'maintenance',
        skill: 'plumbing',
        scopeLevel: 'unit',
        title: { en: 'Repair dripping tap', de: 'Tropfenden Wasserhahn reparieren' },
        guestLabel: { en: 'A plumber repairs the tap', de: 'Ein Installateur repariert den Hahn' },
        priority: 'normal',
        due: { kind: 'before_next_checkin', bufferHours: 4 },
        needsAccess: true,
        actFirst: false,
        equipment: ['bathroom.tap.model'],
        blockOnMissingEquipment: false,
        evidence: ['tap_closeup', 'drip_clip'],
        likelyParts: [{ en: 'Cartridge', de: 'Kartusche' }],
      },
      {
        id: 'dry_floor',
        when: { fact: 'tap.visible_damage', op: 'eq', value: true },
        team: 'cleaning',
        scopeLevel: 'reservation',
        title: { en: 'Dry the floor', de: 'Boden trocknen' },
        guestLabel: { en: 'Someone dries the floor', de: 'Jemand trocknet den Boden' },
        priority: 'high',
        due: { kind: 'within_hours', hours: 6 },
        needsAccess: true,
        actFirst: true,
        equipment: [],
        blockOnMissingEquipment: false,
        evidence: [],
      },
    ],
    compensation: [
      {
        id: 'drip_discount',
        when: {
          all: [
            { fact: RESERVED_FACTS.requestsCompensation, op: 'eq', value: true },
            { fact: RESERVED_FACTS.nightsAffected, op: 'gte', value: 2 },
          ],
        },
        kind: 'discount',
        basis: { type: 'percent_of_nightly_rate', percent: 10, nightsFact: RESERVED_FACTS.nightsAffected },
        offer: 'on_request',
      },
      {
        id: 'damage_voucher',
        when: { fact: 'tap.visible_damage', op: 'eq', value: true },
        kind: 'voucher',
        basis: { type: 'fixed', amount: { amountMinor: 2000, currency: 'EUR' } },
        offer: 'proactive',
      },
    ],
    systemActions: [
      {
        id: 'send_valve_info',
        when: { fact: 'tap.location', op: 'in', value: ['kitchen', 'bathroom'] },
        action: 'send_unit_info',
        precondition: { kind: 'gap_to_next_checkin_hours_gte', hours: 2 },
        confirmation: { en: 'I have sent you where the valve is.', de: 'Ich habe Ihnen geschickt, wo das Ventil ist.' },
        refusal: { en: 'I cannot send that right now.', de: 'Das kann ich gerade nicht schicken.' },
      },
    ],
    media: { purpose: 'damage', request: 'when_unclear', windowHoursAfterCheckIn: 48, offerLiveSessionWhenUnclear: true },
    guestMessaging: { neverSay: ['contractor names', 'internal costs'], tone: 'calm' },
    handoverWhen: [
      { fact: 'tap.drops_per_minute', op: 'gt', value: 120 },
      { any: [{ fact: RESERVED_FACTS.nightsAffected, op: 'gte', value: 4 }] },
    ],
    incident: { mergeScope: 'building', minReports: 3, withinHours: 24 },
  }
}

/** The smallest valid playbook: every list empty, every optional part left out. */
export function wifiPlaybook(): Playbook {
  return {
    id: 'wifi_down',
    version: 1,
    category: 'wifi',
    title: { en: 'Wifi does not work' },
    description: 'The guest cannot connect to the wifi.',
    examples: [],
    safety: { emergency: false, alwaysHuman: false },
    facts: [],
    selfHelp: [],
    evidence: [],
    work: [],
    compensation: [],
    systemActions: [],
    guestMessaging: { neverSay: [] },
    handoverWhen: [],
  }
}
