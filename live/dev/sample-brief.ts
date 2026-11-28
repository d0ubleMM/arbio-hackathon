import type { LiveSessionBrief } from '../src/types.ts'

/** Brief the case engine would send for "the tap is dripping" after a recording left the details unclear. */
export function drippingTapBrief(language: 'de' | 'en' = 'de'): LiveSessionBrief {
  const de = language === 'de'
  return {
    caseRef: `dev-${Date.now().toString(36)}`,
    language,
    category: 'plumbing_leak',
    trigger: 'clarify_recording',
    openPoints: de
      ? ['Auf dem Video ist nicht zu sehen, ob der Hahn ganz zugedreht war.', 'Welcher Hahn genau tropft?']
      : ['The video does not show whether the tap was fully closed.', 'Which tap exactly is dripping?'],
    wantedFacts: [
      { key: 'fixture', type: 'enum', options: ['kitchen_tap', 'bathroom_tap', 'shower', 'bathtub', 'toilet'], description: 'Which fixture leaks' },
      { key: 'drip_rate', type: 'enum', options: ['stream', 'fast_drip', 'slow_drip', 'none'], description: 'How fast it drips with the tap closed' },
      { key: 'tap_type', type: 'enum', options: ['single_lever', 'two_handle', 'sensor', 'unknown'], description: 'Type of tap' },
      { key: 'water_on_floor', type: 'boolean', description: 'Is there standing water on the floor' },
    ],
    knownFacts: [{ key: 'room', value: 'bathroom' }],
    selfHelp: [
      {
        id: 'close_fully',
        instruction: de
          ? 'Dreh den Hahn ganz zu: Hebel ganz nach unten, bei zwei Griffen beide bis zum Anschlag.'
          : 'Close the tap fully: lever all the way down, or both handles until they stop.',
        successCheck: de ? 'Fünf Sekunden kein Tropfen am Auslauf.' : 'No drop at the spout for five seconds.',
      },
    ],
    wantedEvidence: [
      { id: 'tap_photo', kind: 'still', required: true, description: de ? 'Wasserhahn mit Auslauf' : 'Tap and spout', hint: de ? 'Von vorne, Auslauf im Bild' : 'From the front, spout in view' },
      { id: 'drip_clip', kind: 'clip', required: true, description: de ? 'Fünf Sekunden bei zugedrehtem Hahn' : 'Five seconds with the tap closed' },
      { id: 'valves_photo', kind: 'still', required: false, description: de ? 'Eckventile unter dem Waschbecken' : 'Shut-off valves under the basin' },
    ],
    reference: [],
    limits: { maxSeconds: 480, maxStills: 6, maxClipSeconds: 8 },
  }
}

export type Scenario = 'tap' | 's01' | 's03' | 's05'

/** S01: gas boiler shows F.28 (Arbio situation S01, knowledge entry "Gastherme Vaillant ecoTEC"). */
export function boilerBrief(language: 'de' | 'en' = 'de'): LiveSessionBrief {
  const de = language === 'de'
  return {
    caseRef: `dev-s01-${Date.now().toString(36)}`,
    language,
    category: 'heating',
    trigger: 'clarify_recording',
    openPoints: de
      ? ['Welcher Fehlercode steht gerade im Display?', 'Wie hoch ist der Wasserdruck am Manometer?', 'Wurde heute schon ein Reset gemacht?']
      : ['Which error code is on the display right now?', 'What does the pressure gauge show?', 'Was the reset already done today?'],
    wantedFacts: [
      { key: 'error_code', type: 'text', description: 'Code on the boiler display, e.g. F.28' },
      { key: 'pressure_bar', type: 'number', description: 'Pressure gauge reading in bar (ok between 1.0 and 2.0)' },
      { key: 'reset_done', type: 'boolean', description: 'The guest pressed reset today' },
      { key: 'fault_returns', type: 'boolean', description: 'The error code comes back after a reset' },
    ],
    knownFacts: [{ key: 'boiler_model', value: 'Vaillant ecoTEC' }],
    selfHelp: [
      {
        id: 'reset_once',
        instruction: de
          ? 'Reset-Taste mit dem Flammensymbol etwa 3 Sekunden drücken, dann 2 Minuten warten. Nur einmal. Kein Wasser nachfüllen.'
          : 'Press the reset button with the flame symbol for about 3 seconds, then wait 2 minutes. Only once. Do not refill water.',
        successCheck: de ? 'Der Brenner startet und F.28 kommt nicht zurück.' : 'The burner starts and F.28 does not come back.',
      },
    ],
    wantedEvidence: [
      { id: 'display_photo', kind: 'still', required: true, description: de ? 'Display mit Fehlercode' : 'Display with error code' },
      { id: 'type_plate', kind: 'still', required: true, description: de ? 'Typenschild der Therme' : 'Boiler type plate', hint: de ? 'Unten an der Therme oder hinter der Klappe' : 'Bottom of the boiler or behind the cover' },
      { id: 'pressure_photo', kind: 'still', required: false, description: de ? 'Manometer' : 'Pressure gauge' },
      { id: 'restart_clip', kind: 'clip', required: false, description: de ? 'Display nach dem Reset' : 'Display after the reset' },
    ],
    reference: [],
    limits: { maxSeconds: 600, maxStills: 6, maxClipSeconds: 10 },
  }
}

/** S05: flat not clean on arrival (Arbio situation S05). */
export function cleaningBrief(language: 'de' | 'en' = 'de'): LiveSessionBrief {
  const de = language === 'de'
  return {
    caseRef: `dev-s05-${Date.now().toString(36)}`,
    language,
    category: 'cleaning',
    trigger: 'guest_called',
    openPoints: [],
    wantedFacts: [
      { key: 'trash_left', type: 'boolean', description: 'Trash from previous guests left in the flat' },
      { key: 'beds_unmade', type: 'number', description: 'Number of beds not made' },
      { key: 'towels_count', type: 'number', description: 'Towels present (5 guests expected)' },
      { key: 'washing_machine_defect_label', type: 'boolean', description: 'Washing machine has an out-of-order note' },
    ],
    knownFacts: [{ key: 'guests', value: 5 }],
    selfHelp: [],
    wantedEvidence: [
      { id: 'kitchen_trash', kind: 'still', required: true, description: de ? 'Müll in der Küche' : 'Trash in the kitchen' },
      { id: 'bedroom_beds', kind: 'still', required: true, description: de ? 'Betten im zweiten Schlafzimmer' : 'Beds in the second bedroom' },
      { id: 'towels', kind: 'still', required: true, description: de ? 'Vorhandene Handtücher' : 'Towels present' },
      { id: 'washing_machine', kind: 'still', required: true, description: de ? 'Waschmaschine mit Zettel' : 'Washing machine with note' },
      { id: 'sofa_bed', kind: 'still', required: false, description: de ? 'Schlafsofa' : 'Sofa bed' },
    ],
    reference: [],
    limits: { maxSeconds: 600, maxStills: 8, maxClipSeconds: 8 },
  }
}

/** S03: mould in the bathroom (Arbio situation S03). */
export function mouldBrief(language: 'de' | 'en' = 'de'): LiveSessionBrief {
  const de = language === 'de'
  return {
    caseRef: `dev-s03-${Date.now().toString(36)}`,
    language,
    category: 'mould',
    trigger: 'clarify_recording',
    openPoints: de
      ? ['Wie groß ist die Fläche an der Badezimmerdecke?', 'Wie sieht es hinter der Waschmaschine aus?']
      : ['How large is the area on the bathroom ceiling?', 'What does it look like behind the washing machine?'],
    wantedFacts: [
      { key: 'mould_area', type: 'enum', options: ['small', 'medium', 'large'], description: 'small < 0.1 m², medium up to 0.5 m², large above' },
      { key: 'locations', type: 'text', description: 'Where mould is visible' },
      { key: 'damp_smell', type: 'boolean', description: 'Musty smell in the room' },
    ],
    knownFacts: [],
    selfHelp: [],
    wantedEvidence: [
      { id: 'ceiling_overview', kind: 'still', required: true, description: de ? 'Badezimmerdecke, Übersicht' : 'Bathroom ceiling, overview' },
      { id: 'ceiling_closeup', kind: 'still', required: true, description: de ? 'Nahaufnahme der Stelle' : 'Close-up of the spot' },
      { id: 'behind_machine', kind: 'still', required: true, description: de ? 'Hinter der Waschmaschine' : 'Behind the washing machine' },
    ],
    reference: [],
    limits: { maxSeconds: 600, maxStills: 6, maxClipSeconds: 8 },
  }
}

export function briefFor(scenario: string | null, language: 'de' | 'en'): LiveSessionBrief {
  switch (scenario) {
    case 's01':
      return boilerBrief(language)
    case 's03':
      return mouldBrief(language)
    case 's05':
      return cleaningBrief(language)
    default:
      return drippingTapBrief(language)
  }
}
