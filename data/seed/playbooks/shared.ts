import type { Condition, FactSpec, FactStage, FactValue, LocalizedText, Money, SelfHelpStep, TicketPriority, WorkRule } from '@core/contracts'

/**
 * Building blocks shared by the technical seed playbooks (part A). Everything here returns plain data: a
 * playbook written with these helpers is the same JSON-safe object as one written out by hand.
 *
 * How the playbooks use conditions (see the Condition doc in the contract):
 * - Work rules and money are evaluated on confirmed facts only. A fact that was merely inferred then counts
 *   as unknown, and { not: ... } over it is true. Work rules therefore compare positively (is, isOneOf) on
 *   what the ticket rests on, and use not(...) only to choose between two variants of the same work.
 * - Self-help steps and handover conditions also see inferred facts, so not(...) is safe there.
 * - Unit attributes (heating.scope, equipment.*.status) arrive with provenance 'system' and count as confirmed.
 */

export const is = (fact: string, value: FactValue): Condition => ({ fact, op: 'eq', value })
export const isOneOf = (fact: string, value: FactValue[]): Condition => ({ fact, op: 'in', value })
export const below = (fact: string, value: number): Condition => ({ fact, op: 'lt', value })
export const atLeast = (fact: string, value: number): Condition => ({ fact, op: 'gte', value })
export const known = (fact: string): Condition => ({ fact, op: 'known' })
export const unknown = (fact: string): Condition => ({ fact, op: 'unknown' })
export const confirmed = (fact: string): Condition => ({ fact, op: 'confirmed' })
export const not = (condition: Condition): Condition => ({ not: condition })
export const allOf = (...conditions: Condition[]): Condition => ({ all: conditions })
export const anyOf = (...conditions: Condition[]): Condition => ({ any: conditions })
export const always: Condition = { always: true }

/**
 * Whole euros as money in cents. HOW_WE_WORK.md leaves out money amounts on purpose: every amount in the
 * seed playbooks is an assumption to confirm with Arbio's mentors.
 */
export const euros = (whole: number): Money => ({ amountMinor: whole * 100, currency: 'EUR' })

/** RESERVED_FACTS.nightsAffected: input for the nights of a percentage compensation. */
export const NIGHTS_AFFECTED = 'problem.nights_affected'

/** What no guest is ever told, whatever the case is about. Each playbook adds its own points. */
export const neverSayAnywhere: string[] = [
  'internal costs, prices, budgets, call-out fees or surcharges for repairs, cleaning or pest control',
  'names, phone numbers or company names of technicians, cleaners, owners or the building management',
  'who is to blame, or any hint that the guest caused the problem',
  'an arrival time, a repair date or a finished-by time that the team has not confirmed',
  'an amount of money or a refund before the policy has allowed it',
  'door codes, key-box codes or Wi-Fi passwords in normal chat text',
  'ticket numbers, internal notes, policy limits or how the assistant reached a decision',
  '"please wait" without saying until when the guest will hear from us',
  'anything a technician said about dates or money: technicians do not promise guests dates or money',
]

// ---------------------------------------------------------------------------------------------------
// Fact keys used by more than one playbook. The same thing has the same key everywhere; the meaning of
// every key is listed in technical-facts.ts.
// ---------------------------------------------------------------------------------------------------

export const SMALL_CHILD = 'household.small_child'
export const HEALTH_RISK = 'household.health_risk'
export const URGENT_MEDICAL = 'household.urgent_medical_need'
export const WANTS_TO_MOVE = 'guest.wants_to_move'
export const BOOKED_OWN_STAY = 'guest.booked_own_accommodation'
export const WORKS_FROM_FLAT = 'guest.works_from_flat'
export const OTHERS_AFFECTED = 'building.others_affected'
export const EXPECTED_FIX = 'repair.expected_fix'
export const WATER_ON_FLOOR = 'water.on_floor'
export const HEATING_SCOPE = 'heating.scope'
export const HOT_WATER_SCOPE = 'hot_water.scope'
export const BOILER_DISPLAY = 'heating.boiler_display'
export const ERROR_CODE = 'heating.error_code'
export const RESET_TRIED_TODAY = 'heating.reset_tried_today'

/** Codes after which a guest may reset a Vaillant ecoTEC once (knowledge "Gastherme Vaillant ecoTEC"). */
export const RESETTABLE_CODES = ['F.28', 'F.29']
/** Water pressure too low. The same article: guests must NOT refill, a technician or field ops does. */
export const PRESSURE_CODES = ['F.22', 'F.75']

export const smallChildFact: FactSpec = {
  key: SMALL_CHILD,
  type: 'boolean',
  description:
    'true if a baby or a small child (younger than about six years) stays in the apartment, as the guest says or the booking shows (children or infants in the party). false if the guest says there is none. Leave unset otherwise.',
  source: 'guest',
  summary: { en: 'Small child in the apartment: {{value}}', de: 'Kleines Kind in der Wohnung: {{value}}' },
  requiredFor: [],
}

export const healthRiskFact: FactSpec = {
  key: HEALTH_RISK,
  type: 'boolean',
  description:
    'true if the guest says that someone in the apartment is ill, pregnant, elderly or has a condition the problem makes worse (asthma, allergy, a child with a cold). Leave unset if nothing like this is said. Never ask for a diagnosis.',
  source: 'guest',
  summary: { en: 'Someone’s health is affected: {{value}}', de: 'Gesundheit einer Person betroffen: {{value}}' },
  requiredFor: [],
}

export const urgentMedicalFact: FactSpec = {
  key: URGENT_MEDICAL,
  type: 'boolean',
  description:
    'true if someone in the apartment needs medical help or medicine now (breathing problems, an inhaler running out, high fever of a small child). Leave unset otherwise.',
  source: 'guest',
  summary: { en: 'Someone needs medical help now: {{value}}', de: 'Jemand braucht jetzt medizinische Hilfe: {{value}}' },
  requiredFor: [],
}

export const wantsToMoveFact: FactSpec = {
  key: WANTS_TO_MOVE,
  type: 'boolean',
  description:
    'true if the guest asks to move to another apartment or a hotel, or says they will not stay another night in this one. Leave unset otherwise.',
  source: 'guest',
  summary: { en: 'Would like to move: {{value}}', de: 'Möchte umziehen: {{value}}' },
  requiredFor: [],
}

export const bookedOwnStayFact: FactSpec = {
  key: BOOKED_OWN_STAY,
  type: 'boolean',
  description:
    'true if the guest says they booked a hotel or another place themselves, or asks us to book one and pay for it. Leave unset otherwise. Never extract the amount.',
  source: 'guest',
  summary: { en: 'Has booked or asks for other accommodation: {{value}}', de: 'Hat eine andere Unterkunft gebucht oder bittet darum: {{value}}' },
  requiredFor: [],
}

export const worksFromFlatFact: FactSpec = {
  key: WORKS_FROM_FLAT,
  type: 'boolean',
  description:
    'true if the guest works from the apartment (calls, remote work, a business trip as the booking says). false if they say they do not. Leave unset otherwise.',
  source: 'guest',
  summary: { en: 'Works from the apartment: {{value}}', de: 'Arbeitet von der Wohnung aus: {{value}}' },
  requiredFor: [],
}

export const othersAffectedFact: FactSpec = {
  key: OTHERS_AFFECTED,
  type: 'boolean',
  description:
    'true if the problem is not only in this apartment: neighbours have it too, water comes from the ceiling or the flat above, the staircase is affected, or a notice in the staircase announces works. false if the guest says the neighbours are fine. Leave unset otherwise.',
  source: 'guest',
  askGuest: {
    en: 'Do you know whether the neighbours or the staircase have the same problem, or is there a notice in the staircase?',
    de: 'Weißt du, ob die Nachbarn oder das Treppenhaus dasselbe Problem haben, oder hängt im Treppenhaus ein Aushang?',
  },
  summary: { en: 'Others in the building affected: {{value}}', de: 'Auch andere im Haus betroffen: {{value}}' },
  requiredFor: [],
}

/**
 * HOW_WE_WORK #10: "If the problem can be fixed within 1 to 3 hours and the flat is usable, the guest stays."
 * Reported by the technician, the building management (through the back office) or a provider status page.
 */
export const expectedFixFact: FactSpec = {
  key: EXPECTED_FIX,
  type: 'enum',
  options: ['within_3_hours', 'later_today', 'not_today'],
  description:
    'When the technician, the building management or the provider expects the problem to be fixed, as stated by them, on a notice in the staircase or a status page. within_3_hours: within about three hours. later_today: later today. not_today: tomorrow or later, "on Monday", or a part has to be ordered. Leave unset if nobody has said.',
  source: 'contractor',
  summary: { en: 'Expected repair: {{value}}', de: 'Erwartete Behebung: {{value}}' },
  optionLabels: {
    within_3_hours: { en: 'within a few hours', de: 'innerhalb weniger Stunden' },
    later_today: { en: 'later today', de: 'im Laufe des Tages' },
    not_today: { en: 'not before tomorrow', de: 'nicht vor morgen' },
  },
  requiredFor: [],
}

/**
 * Shared by tap, water leak and appliance under the same key, so that the fact survives when a case moves
 * from one to the other.
 */
export function waterOnFloorFact(requiredFor: FactStage[]): FactSpec {
  return {
    key: WATER_ON_FLOOR,
    type: 'boolean',
    description:
      'true if water from this problem reaches the floor: a puddle, a wet floor, water running out of a cabinet or an appliance, or water coming from the ceiling. false if all the water ends up in the basin, bathtub or shower tray. Leave unset if not mentioned and not visible.',
    source: 'guest',
    askGuest: { en: 'Is any water getting onto the floor?', de: 'Läuft Wasser auf den Boden?' },
    summary: { en: 'Water on the floor: {{value}}', de: 'Wasser auf dem Boden: {{value}}' },
    requiredFor,
  }
}

export const heatingScopeFact: FactSpec = {
  key: HEATING_SCOPE,
  type: 'enum',
  options: ['unit', 'building'],
  description:
    "Who runs the heating of this apartment, from the unit data. unit: the apartment's own system (gas boiler, electric heaters), repaired by our technician. building: central or district heating of the building, run by the building management; nobody from the company touches it.",
  source: 'unit_attribute',
  attributeKey: 'heating.scope',
  summary: { en: 'Heating system: {{value}}', de: 'Heizungsanlage: {{value}}' },
  optionLabels: {
    unit: { en: 'The apartment’s own heating', de: 'Eigene Heizung der Wohnung' },
    building: { en: 'Central heating of the building', de: 'Zentralheizung des Hauses' },
  },
  requiredFor: [],
}

export const hotWaterScopeFact: FactSpec = {
  key: HOT_WATER_SCOPE,
  type: 'enum',
  options: ['unit', 'building'],
  description:
    "Who runs the hot water of this apartment, from the unit data. unit: the apartment's own gas boiler or electric water heater. building: central hot water of the building, run by the building management.",
  source: 'unit_attribute',
  attributeKey: 'hot_water.scope',
  summary: { en: 'Hot water system: {{value}}', de: 'Warmwasseranlage: {{value}}' },
  optionLabels: {
    unit: { en: 'The apartment’s own water heater', de: 'Eigener Warmwasserbereiter der Wohnung' },
    building: { en: 'Central hot water of the building', de: 'Zentrales Warmwasser des Hauses' },
  },
  requiredFor: [],
}

export const boilerDisplayFact: FactSpec = {
  key: BOILER_DISPLAY,
  type: 'enum',
  options: ['error_code', 'dark', 'normal'],
  description:
    "What the display of the apartment's own gas boiler or water heater shows. error_code: a code such as F.28 or a flashing warning light. dark: the display is completely off. normal: a temperature or a normal symbol, no error. Only from what the guest says or a photo shows.",
  source: 'media',
  askGuest: {
    en: 'What does the display on the boiler show at the moment?',
    de: 'Was zeigt die Anzeige an der Therme gerade an?',
  },
  summary: { en: 'Boiler display: {{value}}', de: 'Anzeige der Therme: {{value}}' },
  optionLabels: {
    error_code: { en: 'shows an error', de: 'zeigt einen Fehler' },
    dark: { en: 'completely dark', de: 'ganz dunkel' },
    normal: { en: 'no error', de: 'kein Fehler' },
  },
  requiredFor: [],
}

/** Heating and hot water can be the same gas boiler: one key for its error code in both playbooks. */
export const errorCodeFact: FactSpec = {
  key: ERROR_CODE,
  type: 'text',
  description:
    'Error code on the display of the boiler or water heater, exactly as shown, written as letter, dot and number for Vaillant boilers (for example "F.28", "F.22"). Only if the guest states it or it is readable in a photo. Never guess a code.',
  source: 'media',
  summary: { en: 'The boiler display shows: {{value}}', de: 'Die Anzeige der Therme zeigt: {{value}}' },
  requiredFor: [],
}

export const resetTriedTodayFact: FactSpec = {
  key: RESET_TRIED_TODAY,
  type: 'boolean',
  description:
    'true if the reset button of the boiler was already pressed today, by the guest or on advice of an automatic reply, also if it helped only for a while. false if the guest says it was not. Leave unset otherwise.',
  source: 'guest',
  askGuest: {
    en: 'Has anyone pressed the reset button on the boiler today?',
    de: 'Wurde heute schon die Reset-Taste an der Therme gedrückt?',
  },
  summary: { en: 'Boiler already reset today: {{value}}', de: 'Therme heute schon zurückgesetzt: {{value}}' },
  requiredFor: [],
}

// ---------------------------------------------------------------------------------------------------
// Steps and evidence shared by heating and hot water (the same gas boiler).
// ---------------------------------------------------------------------------------------------------

/**
 * The guest tells or shows what the display says. Repairs nothing; the reset depends on the answer.
 * Worded for any own system: "unit" scope also covers electric water heaters and night storage heaters
 * (Stadtbahn Studio), which have no gas boiler and no pressure gauge.
 */
export function readBoilerDisplayStep(when: Condition): SelfHelpStep {
  return {
    id: 'read_boiler_display',
    when: allOf(when, unknown(ERROR_CODE), unknown(BOILER_DISPLAY)),
    instruction: {
      en: 'Please have a look at the boiler or water heater of the apartment and send me a photo of its display or lights, and of the small pressure gauge if it has one (a round dial with a needle). Please do not press anything yet.',
      de: 'Schau dir bitte die Therme bzw. den Warmwasserbereiter der Wohnung an und schick mir ein Foto der Anzeige oder der Lämpchen und, falls vorhanden, des kleinen Manometers (eine runde Anzeige mit Zeiger). Drück bitte noch nichts.',
    },
    requiresAttributes: [],
    successCheck: {
      en: 'The display or lights can be read.',
      de: 'Anzeige oder Lämpchen sind zu erkennen.',
    },
    maxAttempts: 1,
    liveCoachable: true,
  }
}

/** One reset, never more, and only for the codes the company's own guide lets a guest reset. */
export function resetBoilerOnceStep(input: { when: Condition; ownSystem: Condition; restoredFact: string; successCheck: LocalizedText }): SelfHelpStep {
  return {
    id: 'reset_boiler_once',
    when: allOf(input.when, input.ownSystem, isOneOf(ERROR_CODE, RESETTABLE_CODES), not(is(RESET_TRIED_TODAY, true))),
    instruction: {
      en: 'Please press the reset button on the boiler (the round button with the flame symbol) for about three seconds, then wait two minutes. Please do this only once. If you smell gas, do not touch the boiler, leave the apartment and tell me right away.',
      de: 'Drück bitte die Reset-Taste an der Therme (die runde Taste mit dem Flammensymbol) etwa drei Sekunden lang und warte dann zwei Minuten. Bitte nur ein einziges Mal. Falls du Gas riechst, fass die Therme nicht an, verlass die Wohnung und sag mir sofort Bescheid.',
    },
    requiresAttributes: [],
    successCheck: input.successCheck,
    resolves: { fact: input.restoredFact, value: true },
    maxAttempts: 1,
    liveCoachable: true,
  }
}

/** Knowledge "Gastherme Vaillant ecoTEC": no display at all means checking the fuse of the boiler. */
export function boilerFuseStep(input: { when: Condition; ownSystem: Condition; restoredFact: string }): SelfHelpStep {
  return {
    id: 'check_boiler_fuse',
    when: allOf(input.when, input.ownSystem, is(BOILER_DISPLAY, 'dark')),
    instruction: {
      en: 'If the display of the boiler is completely dark, it may have no power. The fuse box is here: {{unit.fusebox.location}}. Look for the switch marked "Therme" or "Boiler": if it points down, push it up once.',
      de: 'Wenn die Anzeige der Therme ganz dunkel ist, hat sie vielleicht keinen Strom. Der Sicherungskasten ist hier: {{unit.fusebox.location}}. Such den Schalter mit der Aufschrift „Therme“: Zeigt er nach unten, drück ihn einmal nach oben.',
    },
    requiresAttributes: ['fusebox.location'],
    successCheck: {
      en: 'The display of the boiler lights up again.',
      de: 'Die Anzeige der Therme leuchtet wieder.',
    },
    resolves: { fact: input.restoredFact, value: true },
    maxAttempts: 1,
    liveCoachable: true,
  }
}

export const boilerEvidence = {
  display: {
    id: 'boiler_display',
    description: { en: 'Display of the boiler with any error code', de: 'Anzeige der Therme mit eventuellem Fehlercode' },
    kind: 'still',
    required: false,
    hint: { en: 'Close enough that the code can be read.', de: 'So nah, dass der Code lesbar ist.' },
  },
  pressure: {
    id: 'pressure_gauge',
    description: { en: 'Pressure gauge of the boiler', de: 'Manometer der Therme' },
    kind: 'still',
    required: false,
    hint: { en: 'The round dial with a needle, usually below the display.', de: 'Die runde Anzeige mit Zeiger, meist unter dem Display.' },
  },
  typePlate: {
    id: 'boiler_type_plate',
    description: { en: 'Type plate of the boiler with brand and model', de: 'Typenschild der Therme mit Marke und Modell' },
    kind: 'still',
    required: false,
    hint: {
      en: 'Usually a sticker on the front, on the side or underneath.',
      de: 'Meist ein Aufkleber vorn, an der Seite oder an der Unterseite.',
    },
  },
} as const

/** What the craftsman needs to know about the boiler: the unit data's own words. */
export const BOILER_EQUIPMENT = ['heating.description', 'boiler.description', 'fusebox.location']

/** Knowledge "Gastherme Vaillant ecoTEC": F.22 / F.75 mean low pressure; guests must not refill. */
export function boilerPressureWork(input: { id: string; when: Condition }): WorkRule {
  return {
    id: input.id,
    when: allOf(input.when, isOneOf(ERROR_CODE, PRESSURE_CODES)),
    team: 'local_ops',
    skill: 'boiler_pressure',
    scopeLevel: 'unit',
    title: {
      en: 'Gas boiler reports low water pressure (F.22 / F.75): refill to 1.0 to 2.0 bar on site and check for a leak; the guest must not refill. If it drops again: technician.',
      de: 'Gastherme meldet zu wenig Wasserdruck (F.22 / F.75): vor Ort auf 1,0 bis 2,0 bar auffüllen und auf Undichtigkeit prüfen; der Gast füllt nicht selbst nach. Fällt der Druck erneut: Techniker.',
    },
    guestLabel: { en: 'Someone from our local team comes to check the boiler', de: 'Jemand aus unserem Team vor Ort sieht nach der Therme' },
    priority: 'high',
    due: { kind: 'asap' },
    needsAccess: true,
    actFirst: false,
    equipment: BOILER_EQUIPMENT,
    blockOnMissingEquipment: false,
    evidence: ['boiler_display', 'pressure_gauge'],
  }
}

// ---------------------------------------------------------------------------------------------------
// Work shared by several playbooks.
// ---------------------------------------------------------------------------------------------------

export const heatingNoticeFacts: FactSpec[] = [
  { key: 'building.heating_notice', type: 'text', source: 'reservation', description: 'Reference of a verified central heating and hot-water maintenance notice for this building.', requiredFor: [] },
  { key: 'building.heating_notice_overrun', type: 'boolean', source: 'reservation', description: 'A guest reported a continued interruption after the notified completion time.', requiredFor: [] },
]

/**
 * HOW_WE_WORK #11: for the building's systems Guest Communication calls the building management's
 * emergency line, logs every call and updates the guests at least every 30 minutes. Nobody from Arbio
 * touches heating, hot water, the lift or the building's wiring.
 */
export function callBuildingManagement(input: {
  id: string
  when: Condition
  what: LocalizedText
  guestLabel: LocalizedText
  priority?: TicketPriority
  actFirst?: boolean
}): WorkRule {
  return {
    id: input.id,
    when: input.when,
    team: 'guest_comms',
    skill: 'building_management',
    scopeLevel: 'building',
    title: {
      en: `${input.what.en}: call the emergency line of the building management, log every call, call again after 15 minutes without a plan, update the guests at least every 30 minutes. At night assume no fix before the morning. Nobody from Arbio or the cleaning partner touches the building's systems.`,
      de: `${input.what.de ?? input.what.en}: Notdienst der Hausverwaltung anrufen, jeden Anruf protokollieren, nach 15 Minuten ohne Plan erneut anrufen, Gäste mindestens alle 30 Minuten informieren. Nachts gilt: keine Behebung vor dem Morgen. Niemand von Arbio oder vom Reinigungspartner fasst die Anlagen des Hauses an.`,
    },
    guestLabel: input.guestLabel,
    priority: input.priority ?? 'high',
    due: { kind: 'asap' },
    needsAccess: false,
    actFirst: input.actFirst ?? false,
    equipment: [],
    blockOnMissingEquipment: false,
    evidence: [],
  }
}

/** HOW_WE_WORK #11, step 5: no plan from the building management, the Property Management lead decides. */
export function buildingEscalation(input: { id: string; when: Condition; what: LocalizedText }): WorkRule {
  return {
    id: input.id,
    when: input.when,
    team: 'local_ops',
    skill: 'on_call_lead',
    scopeLevel: 'building',
    title: {
      en: `${input.what.en} and no fix is expected today: the Property Management lead on duty decides about spending money (heaters, an emergency company) or moving the guests`,
      de: `${input.what.de ?? input.what.en} und heute ist keine Behebung zu erwarten: die diensthabende Leitung Property Management entscheidet über Ausgaben (Heizgeräte, Notdienst) oder einen Umzug der Gäste`,
    },
    guestLabel: {
      en: 'Our local team decides how we bridge the time until the repair',
      de: 'Unser Team vor Ort entscheidet, wie wir die Zeit bis zur Reparatur überbrücken',
    },
    priority: 'high',
    due: { kind: 'asap' },
    needsAccess: false,
    actFirst: false,
    equipment: [],
    blockOnMissingEquipment: false,
    evidence: [],
  }
}

/**
 * HOW_WE_WORK #10: a replacement is held before the guest is told anything, in the order same building and
 * type, same building equal or better, nearby same category, anywhere in the city, for the same number of
 * guests and beds. Until then the guest hears nothing about another apartment (#10, step 4: hold the
 * replacement before saying anything), also when the move is the team's idea and not the guest's.
 */
export function findReplacementFlat(input: { when: Condition; reason: LocalizedText }): WorkRule {
  return {
    id: 'hold_replacement_flat',
    when: input.when,
    team: 'central_ops',
    skill: 'relocation',
    scopeLevel: 'reservation',
    title: {
      en: `Move needed (${input.reason.en}): find and hold one replacement for the same guests and beds: same building and type first, then same building equal or better, then nearby same category, then anywhere in the city. Hold it before the guest is told; Guest Experience agrees the move. If nothing is free, the guest may cancel the unused nights for free.`,
      de: `Umzug nötig (${input.reason.de ?? input.reason.en}): einen Ersatz für dieselbe Personen- und Bettenzahl finden und blocken: zuerst gleiches Haus und gleicher Typ, dann gleiches Haus gleichwertig oder besser, dann in der Nähe gleiche Kategorie, dann in der Stadt. Blocken, bevor der Gast etwas erfährt; Guest Experience stimmt dem Umzug zu. Ist nichts frei, kann der Gast die ungenutzten Nächte kostenlos stornieren.`,
    },
    guestLabel: {
      en: 'Our team looks into further options for the rest of your stay',
      de: 'Unser Team prüft weitere Möglichkeiten für den Rest deines Aufenthalts',
    },
    priority: 'high',
    due: { kind: 'asap' },
    needsAccess: false,
    actFirst: false,
    equipment: [],
    blockOnMissingEquipment: false,
    evidence: [],
  }
}

/**
 * HOW_WE_WORK, rules for most cases: owners talk only to Property Management, and repairs above an agreed
 * budget or any change to the flat need the owner's written consent. A human decision, never the agent's.
 */
export function ownerMatter(input: { id: string; when: Condition; what: LocalizedText; equipment?: string[] }): WorkRule {
  return {
    id: input.id,
    when: input.when,
    team: 'local_ops',
    skill: 'owner_relations',
    scopeLevel: 'unit',
    title: {
      en: `${input.what.en}: Property Management talks to the owner (nobody else does) and gets written consent before any work above the agreed budget or any change to the flat.`,
      de: `${input.what.de ?? input.what.en}: Property Management spricht mit dem Eigentümer (sonst niemand) und holt vor Arbeiten über dem vereinbarten Budget oder Änderungen an der Wohnung die schriftliche Zustimmung ein.`,
    },
    guestLabel: {
      en: 'Our local team clarifies the next steps for the apartment',
      de: 'Unser Team vor Ort klärt die nächsten Schritte für die Wohnung',
    },
    priority: 'normal',
    due: { kind: 'within_hours', hours: 24 },
    needsAccess: false,
    actFirst: false,
    equipment: input.equipment ?? [],
    blockOnMissingEquipment: false,
    evidence: [],
  }
}
