import type { ClassifierCandidate, FactSpec } from '@core/contracts'

/**
 * Playbook-like data for the tests of the mock adapters. It is written the way seed playbooks are written
 * (English descriptions for a model, guest phrasings in German and English) but is independent of them.
 */

export const CANDIDATES: ClassifierCandidate[] = [
  {
    id: 'tap',
    title: 'Dripping or leaking tap',
    description: 'A tap or faucet in the kitchen or bathroom drips, leaks or cannot be closed completely.',
    examples: ['Der Wasserhahn im Bad tropft', 'The kitchen tap keeps dripping', 'Wasserhahn lässt sich nicht ganz zudrehen', 'faucet is leaking'],
  },
  {
    id: 'hot_water',
    title: 'No hot water',
    description: 'There is no hot water or the water only gets lukewarm, in the shower or at the taps.',
    examples: ['Wir haben kein warmes Wasser', 'no hot water in the shower', 'Die Dusche wird nicht warm', 'Wasser bleibt kalt', 'water is only lukewarm'],
  },
  {
    id: 'cleanliness',
    title: 'Apartment not clean',
    description: 'The apartment was not cleaned properly before arrival: dirt, hair, stains, used bed linen, rubbish or bad smell.',
    examples: ['Die Wohnung ist dreckig', 'Im Bad sind überall Haare', 'the apartment is dirty', 'Bettwäsche hat Flecken', 'it smells bad and the bins are full', 'Es wurde nicht geputzt'],
  },
  {
    id: 'access',
    title: 'Cannot get into the apartment',
    description: 'The guest cannot enter: the door code does not work, the key is missing, the lockbox does not open or the door is stuck.',
    examples: ['Ich komme nicht in die Wohnung', 'Der Türcode funktioniert nicht', 'the door code does not work', 'I am locked out', 'Schlüssel ist nicht im Schlüsselkasten', 'the lockbox will not open'],
  },
  {
    id: 'wifi',
    title: 'Wifi not working',
    description: 'The wifi or internet connection does not work, is slow, or the guest needs the wifi password.',
    examples: ['WLAN geht nicht', 'the wifi is not working', 'Wie lautet das WLAN Passwort?', 'Internet ist sehr langsam', 'what is the wifi password'],
  },
  {
    id: 'late_checkout',
    title: 'Late check-out',
    description: 'The guest asks to leave later than the regular check-out time.',
    examples: ['Können wir später auschecken?', 'Is a late check-out possible?', 'Wir würden gerne bis 14 Uhr bleiben', 'can we leave later on Sunday'],
  },
  {
    id: 'heating',
    title: 'Heating not working',
    description: 'The heating or a radiator stays cold or cannot be regulated.',
    examples: ['Die Heizung wird nicht warm', 'the radiator is cold', 'Heizung funktioniert nicht', 'it is freezing in the apartment'],
  },
  {
    id: 'power',
    title: 'No electricity',
    description: 'No power in the apartment or in one room, a fuse has tripped, sockets or lights do not work.',
    examples: ['Der Strom ist weg', 'no electricity', 'Sicherung ist rausgeflogen', 'the lights do not work'],
  },
  {
    id: 'appliance',
    title: 'Appliance broken',
    description: 'A household appliance does not work: washing machine, dryer, dishwasher, fridge, oven or coffee machine.',
    examples: ['Die Waschmaschine ist defekt', 'the washing machine does not work', 'Der Kühlschrank kühlt nicht', 'the oven does not heat'],
  },
]

export const HEATING_SPECS: FactSpec[] = [
  spec({
    key: 'heating.status',
    type: 'enum',
    options: ['all_cold', 'some_cold', 'lukewarm', 'too_hot', 'noisy'],
    description:
      'What is wrong with the heating. all_cold: no radiator in the apartment gets warm. some_cold: some radiators stay cold while others work. lukewarm: radiators get slightly warm but the rooms stay too cold. too_hot: it cannot be turned down. noisy: it heats but gurgles, knocks or whistles.',
    optionLabels: {
      all_cold: { en: 'No radiator gets warm', de: 'Kein Heizkörper wird warm' },
      some_cold: { en: 'Some radiators stay cold', de: 'Einzelne Heizkörper bleiben kalt' },
      lukewarm: { en: 'Only lukewarm', de: 'Nur lauwarm' },
      too_hot: { en: 'Too hot, cannot be turned down', de: 'Zu heiß, lässt sich nicht herunterregeln' },
      noisy: { en: 'Gurgling or knocking', de: 'Gluckern oder Klopfen' },
    },
    requiredFor: ['self_help', 'plan'],
  }),
  spec({
    key: 'heating.room_temperature_c',
    type: 'number',
    description: 'Room temperature in degrees Celsius, if the guest gives a number.',
  }),
  spec({
    key: 'heating.boiler_error_code',
    type: 'text',
    description: 'The error code shown on the display of the boiler, for example F.28.',
  }),
]

export const APPLIANCE_SPECS: FactSpec[] = [
  spec({
    key: 'appliance.kind',
    type: 'enum',
    options: ['washing_machine', 'dryer', 'dishwasher', 'fridge', 'oven'],
    description: 'Which appliance is affected.',
    optionLabels: {
      washing_machine: { en: 'Washing machine', de: 'Waschmaschine' },
      dryer: { en: 'Dryer', de: 'Trockner' },
      dishwasher: { en: 'Dishwasher', de: 'Geschirrspüler' },
      fridge: { en: 'Fridge', de: 'Kühlschrank' },
      oven: { en: 'Oven', de: 'Backofen' },
    },
    requiredFor: ['plan'],
  }),
  spec({
    key: 'appliance.marked_defective',
    type: 'boolean',
    description: 'true if there is a note or sign on the appliance saying it is broken or defective.',
  }),
]

export const WIFI_SPECS: FactSpec[] = [
  spec({
    key: 'wifi.status',
    type: 'enum',
    options: ['no_connection', 'slow', 'password_needed'],
    description: 'What is wrong: no_connection = the internet does not work at all, slow = it works but is slow, password_needed = the guest needs the password.',
    requiredFor: ['self_help', 'plan'],
  }),
  spec({
    key: 'wifi.router_restarted',
    type: 'boolean',
    description: 'true if the guest already restarted the router.',
  }),
]

export const KEYPAD_SPECS: FactSpec[] = [
  spec({
    key: 'access.keypad_signal',
    type: 'enum',
    options: ['red', 'green', 'none'],
    description: 'What the keypad shows after the code was entered: red = blinks or lights red, green = green light, none = no reaction.',
  }),
]

function spec(partial: Pick<FactSpec, 'key' | 'type' | 'description'> & Partial<FactSpec>): FactSpec {
  return { source: 'guest', requiredFor: [], ...partial }
}

export const TAP_SPECS: FactSpec[] = [
  spec({
    key: 'tap.location',
    type: 'enum',
    options: ['kitchen', 'bathroom_sink', 'shower', 'bathtub'],
    description: 'Which tap is affected.',
    optionLabels: {
      kitchen: { en: 'Kitchen', de: 'Küche' },
      bathroom_sink: { en: 'Bathroom sink', de: 'Waschbecken im Bad' },
      shower: { en: 'Shower', de: 'Dusche' },
      bathtub: { en: 'Bathtub', de: 'Badewanne' },
    },
    requiredFor: ['plan'],
  }),
  spec({
    key: 'tap.drips_after_closing',
    type: 'boolean',
    description: 'Whether the tap still drips after the guest closed it fully.',
    requiredFor: ['plan'],
  }),
  spec({
    key: 'tap.severity',
    type: 'enum',
    options: ['drip', 'steady_stream', 'flooding'],
    description: 'How much water escapes: drip = single drops, steady_stream = water runs constantly, flooding = water on the floor.',
  }),
  spec({
    key: 'bathroom.tap.model',
    type: 'text',
    description: 'Model of the tap installed in the bathroom.',
    source: 'unit_attribute',
    attributeKey: 'bathroom.tap.model',
  }),
]

export const HOT_WATER_SPECS: FactSpec[] = [
  spec({
    key: 'hot_water.status',
    type: 'enum',
    options: ['none', 'lukewarm', 'runs_out', 'ok'],
    description: 'How much hot water the guest gets: none = no hot water at all, lukewarm = water only gets lukewarm, runs_out = hot water runs out quickly, ok = hot water works.',
    optionLabels: {
      none: { en: 'No hot water at all', de: 'Gar kein warmes Wasser' },
      lukewarm: { en: 'Only lukewarm', de: 'Nur lauwarm' },
      runs_out: { en: 'Runs out quickly', de: 'Ist schnell leer' },
      ok: { en: 'Works again', de: 'Geht wieder' },
    },
    requiredFor: ['self_help', 'plan'],
  }),
  spec({
    key: 'hot_water.scope',
    type: 'enum',
    options: ['all_taps', 'one_tap'],
    description: 'Whether all taps are affected or only one.',
    optionLabels: {
      all_taps: { en: 'Everywhere', de: 'Überall' },
      one_tap: { en: 'Only at one tap', de: 'Nur an einem Hahn' },
    },
    requiredFor: ['plan'],
  }),
  spec({
    key: 'hot_water.boiler_display',
    type: 'text',
    description: 'What the display of the boiler shows, for example an error code.',
    source: 'media',
  }),
]

export const CLEANLINESS_SPECS: FactSpec[] = [
  spec({
    key: 'cleanliness.linen_affected',
    type: 'boolean',
    description: 'true if bed linen or towels are dirty or stained',
  }),
  spec({
    key: 'cleanliness.bathroom_dirty',
    type: 'boolean',
    description: 'Whether the bathroom is dirty.',
    requiredFor: ['plan'],
  }),
  spec({
    key: 'cleanliness.severity',
    type: 'enum',
    options: ['minor', 'significant'],
    description: 'How bad it is, judged from the pictures.',
    source: 'media',
    requiredFor: ['plan'],
  }),
]

export const ACCESS_SPECS: FactSpec[] = [
  spec({
    key: 'access.problem',
    type: 'enum',
    options: ['code_not_working', 'key_missing', 'lockbox_stuck', 'door_stuck'],
    description: 'What keeps the guest from getting in.',
    optionLabels: {
      code_not_working: { en: 'The code does not work', de: 'Der Code funktioniert nicht' },
      key_missing: { en: 'The key is missing', de: 'Der Schlüssel fehlt' },
      lockbox_stuck: { en: 'The lockbox does not open', de: 'Der Schlüsselkasten geht nicht auf' },
      door_stuck: { en: 'The door is stuck', de: 'Die Tür klemmt' },
    },
    requiredFor: ['self_help', 'plan'],
  }),
  spec({
    key: 'access.code_tried_twice',
    type: 'boolean',
    description: 'Whether the guest entered the code again slowly and it still did not work.',
    requiredFor: ['plan'],
  }),
]

export const GLOBAL_SPECS: FactSpec[] = [
  spec({ key: 'case.problem', type: 'text', description: "The guest's own description of the problem." }),
  spec({ key: 'guest.requests_compensation', type: 'boolean', description: 'true if the guest explicitly asks for money back, a refund or a discount' }),
  spec({ key: 'problem.nights_affected', type: 'number', description: 'Number of nights affected by the problem so far.' }),
  spec({
    key: 'access.mode',
    type: 'enum',
    options: ['guest_present', 'entry_consented'],
    description: 'How a craftsman gets in: guest_present = the guest will be at home, entry_consented = the guest allows entry while away.',
  }),
]

export const ALL_SPECS: FactSpec[] = [...TAP_SPECS, ...HOT_WATER_SPECS, ...CLEANLINESS_SPECS, ...ACCESS_SPECS, ...GLOBAL_SPECS]
