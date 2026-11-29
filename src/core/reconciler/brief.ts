import { WIFI_CHECK, wifiReportLines } from '../wifi'
import type {
  CaseMedia,
  CaseState,
  CoreDeps,
  CraftsmanBrief,
  FactAssertion,
  FactSpec,
  FactValue,
  LanguageTag,
  MediaFinding,
  Playbook,
  Scope,
  SelfHelpAttemptState,
  TicketState,
  TimeWindow,
  UnitAttributeValue,
  WorkRule,
  WorldState,
} from '@core/contracts'
import { isConfirmed, isoTime, RESERVED_FACTS } from '@core/contracts'
import { fill, pick } from '@shared/i18n'
import { buildingOf, unique, unitOf } from './keys'
import { say, undash } from './texts'
import { formatWindow } from './time'

/**
 * The craftsman's brief: everything needed so that nobody has to explain the problem again. Written in the
 * building's operating language. Free text in it comes from guests and models, so it is cleaned of contact
 * data (e-mail addresses, phone numbers, the guest's name) and of anything that looks like an access code,
 * and shortened before it goes onto a ticket.
 */

/** What the brief needs of the work rule; a building brief whose rule is no longer in the playbook passes its own. */
export type BriefRule = Pick<WorkRule, 'equipment' | 'evidence' | 'likelyParts'> & { id?: string }

export interface BriefInput {
  cases: readonly CaseState[]
  playbook: Playbook
  rule: BriefRule
  scope: Scope
}

const MAX_LINE = 200

export function operatingLanguage(scope: Scope, deps: Pick<CoreDeps, 'directory'>): LanguageTag {
  return deps.directory.getBuilding(buildingOf(scope))?.operatingLanguage ?? 'de'
}

/**
 * A flat job names the flat's own equipment. A building job names only what holds for the whole building:
 * a value every flat of the building shares (unit data or knowledge stored for the building). Where the fuse
 * box is in one flat is no help in another, so such a value stays off the building job.
 */
export function buildBrief(world: WorldState, input: BriefInput, deps: CoreDeps): CraftsmanBrief {
  const language = operatingLanguage(input.scope, deps)
  if (input.rule.id === WIFI_CHECK) {
    return { problem: input.cases.flatMap(wifiReportLines), tried: [], equipment: [], missingEquipment: [],
      evidence: [], access: { mode: 'unknown' }, likelyParts: [] }
  }
  const clean = cleanerFor(input.cases, deps, language)
  const where = placeOf(world, input, deps)
  // A building job goes to one crew for several flats: it carries no guest's free text (see problemLines, triedSteps).
  const shared = input.scope.level === 'building'
  const { equipment, missingEquipment } = equipmentOf(input.rule, where, language)
  return {
    problem: problemLines(input.cases, input.playbook, language, clean, shared),
    tried: triedSteps(input.cases, input.playbook, where, language, clean, deps, shared),
    equipment,
    missingEquipment,
    evidence: evidenceOf(input.cases, input.playbook, input.rule, input.scope, language, clean),
    access: accessOf(input.cases, input.scope),
    likelyParts: (input.rule.likelyParts ?? []).map((part) => undash(pick(part, language))),
  }
}

/** Where the job is, as far as the brief is concerned: the attributes it may name and how to look one up. */
interface Place {
  /** Attributes for the self-help step texts. */
  attributes: Record<string, UnitAttributeValue>
  /** The value of an equipment key for this job; 'per_flat' where the flats of a building differ. */
  lookup: (key: string) => { value: UnitAttributeValue; source: 'unit_data' | 'knowledge' } | 'per_flat' | undefined
}

function isBlank(value: UnitAttributeValue | undefined): boolean {
  return value === undefined || String(value).trim() === ''
}

function placeOf(world: WorldState, input: BriefInput, deps: CoreDeps): Place {
  const unitId = unitOf(input.scope) ?? (input.scope.level === 'building' ? undefined : input.cases[0]?.unitId)
  if (unitId !== undefined) {
    return {
      attributes: deps.directory.getUnit(unitId)?.attributes ?? {},
      lookup: (key) => {
        const found = deps.knowledge.lookupAttribute(world, unitId, key, deps.directory)
        return found === undefined || isBlank(found.value) ? undefined : found
      },
    }
  }
  if (input.scope.level !== 'building') return { attributes: {}, lookup: () => undefined }
  const units = deps.directory.listUnitsInBuilding(input.scope.buildingId)
  const lookup = (key: string): ReturnType<Place['lookup']> => {
    const found = units.map((u) => deps.knowledge.lookupAttribute(world, u.id, key, deps.directory)).map((f) => (f === undefined || isBlank(f.value) ? undefined : f))
    const known = found.filter((f): f is NonNullable<typeof f> => f !== undefined)
    if (known.length === 0) return undefined
    const first = known[0]
    if (first === undefined || known.length < units.length || known.some((f) => String(f.value) !== String(first.value))) return 'per_flat'
    return first
  }
  const attributes: Record<string, UnitAttributeValue> = {}
  for (const key of unique(units.flatMap((u) => Object.keys(u.attributes)))) {
    const shared = lookup(key)
    if (shared !== undefined && shared !== 'per_flat') attributes[key] = shared.value
  }
  return { attributes, lookup }
}

// ---------------------------------------------------------------------------------------------------
// Cleaning untrusted text
// ---------------------------------------------------------------------------------------------------

export type Cleaner = (text: string) => string

const EMAIL = /[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+/g
const PHONE_LIKE = /\+?\d[\d\s()/.-]{6,}\d/g
const ISO_DATE = /^\d{4}-\d{2}-\d{2}/
/** A calendar date written in digits ("28.11.2026", "28/11/26", "2026-11-28"): kept, never read as a phone number. */
const NUMERIC_DATE = /(?<![\p{L}\p{N}.\/-])(?:\d{1,2}([.\/])\d{1,2}\1(?:\d{4}|\d{2})(?![\p{L}\p{N}])|\d{4}-\d{2}-\d{2}(?!\d))/gu
/** First of the private-use characters that stand in for a date while the other patterns run. */
const DATE_MARK = 0xe000
const DATE_MARKS = /[-]/g

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// ---- Access codes ----------------------------------------------------------------------------------

/**
 * A run of 4 to 8 digits that stands on its own (no letter or digit next to it). The reconciler never sees a
 * secret, only its name, so it cannot compare: whatever looks like a code is removed, unless the text around
 * it says what else the number is (see keepsNumber).
 */
const CODE_LIKE = /(?<![\p{L}\p{N}])\d{4,8}(?![\p{L}\p{N}])/gu

/** "code", "PIN", "Türcode", "key box" within the last words before the number: it is a code, whatever follows. */
const CODE_WORD = /(code|(?<!\p{L})pin|passwor[dt]|kennwort|kombination|combination|schlüssel(?:box|kasten|tresor)|key\s?box|lock\s?box)(?:[^\p{L}\p{N}]+\p{L}+){0,2}[^\p{L}\p{N}]*$/iu
/** "Fehlercode", "error code", "postal code": the word "code" for something that is no access code. */
const OTHER_CODE = /(?:fehler|error|fault|stör(?:ung)?s?|status|post|postal|zip|bar|qr)[\s-]?code$/iu
/** Words that announce a model, type or fault designation: "Modell 7590", "Fehler 5024", "error 1234". */
const DESIGNATION_WORD = /(?:modell?|typ|type|serie|series|baureihe|version|fehler(?:code|nummer)?|error(?:\scode)?|fault(?:\scode)?|stör(?:ung)?(?:scode)?|artikel(?:nummer)?|art\.?-?nr|seriennummer|serial(?:\snumber)?)[\s:#.]*$/iu
/** A designation the number is attached to: "LST-7301", "E-1234", "VC 146/4". Capitals only, so "Tür-1234" is none. */
const ATTACHED_PREFIX = /(?<![\p{L}\p{N}])\p{Lu}[\p{Lu}\p{N}]*[-./]$/u
/** The word before the number is a product name: mixed case with a capital inside ("FRITZ!Box", "ecoTEC"). */
const PRODUCT_NAME = /(?<![\p{L}\p{N}!])(?=[\p{L}\p{N}!]*\p{Ll})(?=[\p{L}\p{N}!]+\p{Lu})\p{L}[\p{L}\p{N}!]*\s$/u
const YEAR_WORD = /(?<!\p{L})(?:seit|since|baujahr|jahr|year|anno|built\sin|installed|eingebaut)\s$/iu
const MONTH_WORD = /(?<!\p{L})(?:jan|feb|mär|mar|apr|mai|may|jun|jul|aug|sep|okt|oct|nov|dez|dec)\p{L}*\.?\s$/iu
const MONTH_BEFORE = /(?<!\d)\d{1,2}[./]$/
const CLOCK_AFTER = /^\s?(?:uhr|h|hrs?|o['’]clock)(?![\p{L}\p{N}])/iu
const MONEY_BEFORE = /(?:€|\$|£|(?<!\p{L})(?:eur|euro|chf|usd|gbp))\s?$/iu
const MONEY_AFTER = /^(?:[.,]\d{1,2})?\s?(?:€|\$|£|(?:eur|euros?|chf|usd|gbp|cent)(?![\p{L}\p{N}]))/iu
/** Units of a reading: temperature, pressure, power, speed, volume, length, weight, data rate. */
const UNIT_AFTER =
  /^(?:[.,]\d+)?\s?(?:°\s?[cf]|%|(?:grad|degrees?|kelvin|bar|mbar|hpa|kpa|psi|w|kw|kwh|watt|v|volt|hz|khz|mhz|ghz|rpm|upm|u\/min|liter|litre|ml|meter|metre|km|cm|mm|m²|m2|qm|sqm|kg|gramm?|mbit(?:\/s)?|kbit(?:\/s)?|gbit(?:\/s)?|mb|gb|ppm|db|lux|mah)(?![\p{L}\p{N}]))/iu
const DECIMAL_BEFORE = /(?<!\d)\d{1,3}[.,]$/
const DECIMAL_AFTER = /^[.,]\d{1,3}(?!\d)/

function isYear(run: string): boolean {
  return run.length === 4 && run >= '1900' && run <= '2099'
}

function isClock(run: string): boolean {
  return run.length === 4 && Number(run.slice(0, 2)) <= 24 && Number(run.slice(2)) <= 59
}

/**
 * Whether the text around a standalone run of digits says that it is not an access code: a year, a time, an
 * amount of money, a reading with its unit, a decimal number, a model or fault designation, or a number the
 * directory itself supplies for the place (the postal code, what is installed). A code word before the number
 * wins over all of these: "the code 10437" is removed in a building whose postal code is 10437.
 */
function keepsNumber(run: string, before: string, after: string, known: ReadonlySet<string>): boolean {
  const codeWord = CODE_WORD.exec(before)
  if (codeWord !== null && !OTHER_CODE.test(before.slice(0, codeWord.index + (codeWord[1]?.length ?? 0)))) return false
  if (known.has(run)) return true
  if (isYear(run) && (YEAR_WORD.test(before) || MONTH_WORD.test(before) || MONTH_BEFORE.test(before))) return true
  if (isClock(run) && CLOCK_AFTER.test(after)) return true
  if (MONEY_BEFORE.test(before) || MONEY_AFTER.test(after)) return true
  if (UNIT_AFTER.test(after) || DECIMAL_BEFORE.test(before) || DECIMAL_AFTER.test(after)) return true
  return DESIGNATION_WORD.test(before) || ATTACHED_PREFIX.test(before) || PRODUCT_NAME.test(before)
}

function withoutCodes(text: string, known: ReadonlySet<string>, placeholder: string): string {
  return text.replace(CODE_LIKE, (run: string, offset: number) => (keepsNumber(run, text.slice(0, offset), text.slice(offset + run.length), known) ? run : placeholder))
}

/** The standalone digit runs in what the directory supplies for these cases' flats and buildings. */
function knownNumbers(cases: readonly CaseState[], deps: Pick<CoreDeps, 'directory'>): Set<string> {
  const texts: string[] = []
  for (const buildingId of unique(cases.map((c) => c.buildingId))) {
    const building = deps.directory.getBuilding(buildingId)
    if (building !== undefined) texts.push(building.name, building.address.street, building.address.postalCode, building.address.city)
  }
  for (const unitId of unique(cases.map((c) => c.unitId))) {
    const unit = deps.directory.getUnit(unitId)
    if (unit !== undefined) texts.push(unit.label, ...Object.values(unit.attributes).map(String))
  }
  return new Set(texts.flatMap((text) => text.match(CODE_LIKE) ?? []))
}

/**
 * Removes contact data, the names of the guests of these cases and what looks like an access code, collapses
 * whitespace, shortens. `language`: the language of the placeholder that stands where a number was removed
 * (default: the operating language of the first case's building). Cleaning a cleaned text changes nothing.
 */
export function cleanerFor(cases: readonly CaseState[], deps: Pick<CoreDeps, 'directory'>, language?: LanguageTag): Cleaner {
  const nameParts = unique(
    cases.flatMap((c) => {
      const reservation = deps.directory.getReservation(c.reservationId)
      const guest = reservation === undefined ? undefined : deps.directory.getGuest(reservation.guestId)
      return (guest?.displayName ?? '').split(/\s+/).filter((part) => part.length >= 3)
    }),
  )
  // \b only knows A to Z, so "Chloé" or "Şahin" would slip through it: letter boundaries in Unicode instead.
  const names = nameParts.length === 0 ? undefined : new RegExp(`(?<![\\p{L}\\p{N}_])(${nameParts.map(escapeRegExp).join('|')})(?![\\p{L}\\p{N}_])`, 'giu')
  const known = knownNumbers(cases, deps)
  const firstBuilding = cases[0]?.buildingId
  const placeholder = say('removedNumber', language ?? (firstBuilding === undefined ? 'de' : (deps.directory.getBuilding(firstBuilding)?.operatingLanguage ?? 'de')))
  return (text) => {
    // Dates are set aside first, so that neither the phone pattern nor the code pattern takes them apart.
    const dates: string[] = []
    const marked = text.replace(DATE_MARKS, '').replace(NUMERIC_DATE, (date) => {
      dates.push(date)
      return String.fromCharCode(DATE_MARK + dates.length - 1)
    })
    let result = marked.replace(EMAIL, '[…]').replace(PHONE_LIKE, (match) => (digitCount(match) >= 8 && !ISO_DATE.test(match) ? '[…]' : match))
    result = withoutCodes(result, known, placeholder)
    if (names !== undefined) result = result.replace(names, '[…]')
    result = result.replace(DATE_MARKS, (mark) => dates[mark.charCodeAt(0) - DATE_MARK] ?? '')
    result = result.replace(/\s+/g, ' ').trim()
    return result.length > MAX_LINE ? `${result.slice(0, MAX_LINE - 1)}…` : result
  }
}

function digitCount(text: string): number {
  return text.replace(/\D/g, '').length
}

/**
 * The cleaner for free text about a ticket (a craftsman's note, a staff answer, lines of a stored brief): the
 * guests of every case of the ticket, the numbers of their flats and buildings.
 */
export function ticketCleaner(world: WorldState, ticket: Pick<TicketState, 'caseIds'>, deps: Pick<CoreDeps, 'directory'>, language: LanguageTag): Cleaner {
  const cases = ticket.caseIds.map((id) => world.cases[id]).filter((c): c is CaseState => c !== undefined)
  return cleanerFor(cases, deps, language)
}

// ---------------------------------------------------------------------------------------------------
// Problem
// ---------------------------------------------------------------------------------------------------

function isKnown(assertion: FactAssertion | undefined): assertion is FactAssertion {
  if (assertion === undefined || assertion.value === null) return false
  if (typeof assertion.value === 'string') return assertion.value.trim() !== ''
  if (Array.isArray(assertion.value)) return assertion.value.length > 0
  return true
}

/** A value that cannot carry free text: yes or no, a number, or options the playbook lists with a label. */
function boundedValue(spec: FactSpec, value: FactValue): boolean {
  if (typeof value === 'boolean' || typeof value === 'number') return true
  if (value === null) return false
  const labelled = (option: string): boolean => spec.optionLabels?.[option] !== undefined
  return Array.isArray(value) ? value.every(labelled) : labelled(value)
}

function renderValue(spec: FactSpec, value: FactValue, language: LanguageTag, clean: Cleaner): string {
  if (typeof value === 'boolean') return say(value ? 'yes' : 'no', language)
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.map((v) => renderOption(spec, v, language, clean)).join(', ')
  if (value === null) return ''
  return renderOption(spec, value, language, clean)
}

function renderOption(spec: FactSpec, value: string, language: LanguageTag, clean: Cleaner): string {
  const label = spec.optionLabels?.[value]
  return label === undefined ? clean(value) : undash(pick(label, language))
}

/**
 * shared (a building job): only facts with a bounded value (yes or no, a number, a listed option) are named. A
 * free-text fact and the guest's own description of the problem stay off the job, because what one guest wrote
 * about their flat (where something is, who is at home) is not for the crew that works for the whole building;
 * the name and contact cleaner cannot recognise such details.
 */
function problemLines(cases: readonly CaseState[], playbook: Playbook, language: LanguageTag, clean: Cleaner, shared: boolean): string[] {
  const lines: string[] = []
  for (const c of cases) {
    for (const spec of playbook.facts) {
      const assertion = c.facts[spec.key]
      if (spec.summary === undefined || !isKnown(assertion)) continue
      if (shared && !boundedValue(spec, assertion.value)) continue
      lines.push(clean(fill(undash(pick(spec.summary, language)), { value: renderValue(spec, assertion.value, language, clean) })))
    }
    const own = c.facts[RESERVED_FACTS.problem]
    if (!shared && isKnown(own) && typeof own.value === 'string' && !playbook.facts.some((s) => s.summary !== undefined && isKnown(c.facts[s.key]))) {
      lines.push(clean(own.value))
    }
  }
  return unique(lines.filter((line) => line !== ''))
}

// ---------------------------------------------------------------------------------------------------
// What was tried
// ---------------------------------------------------------------------------------------------------

function latestAttempts(attempts: readonly SelfHelpAttemptState[]): SelfHelpAttemptState[] {
  const byStep = new Map<string, SelfHelpAttemptState>()
  for (const attempt of attempts) {
    const current = byStep.get(attempt.stepId)
    if (current === undefined || attempt.attempt >= current.attempt) byStep.set(attempt.stepId, attempt)
  }
  return [...byStep.values()]
}

function firstSentence(text: string): string {
  const match = /^(.+?[.!?])(\s|$)/.exec(text.trim())
  return (match?.[1] ?? text).trim()
}

function humanize(id: string): string {
  const words = id.replace(/[._]+/g, ' ').trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

function sentences(text: string): string[] {
  return (text.trim().match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) ?? []).map((s) => s.trim()).filter((s) => s !== '')
}

/**
 * The step as the guest was told it, shortened to its first sentence that names nothing unknown here: on a
 * building job, "The fuse box is here: {{unit.fusebox.location}}" of one flat is skipped for the next sentence.
 */
function stepText(playbook: Playbook, stepId: string, place: Place, language: LanguageTag, deps: CoreDeps): string {
  const step = playbook.selfHelp.find((s) => s.id === stepId)
  if (step === undefined) return humanize(stepId)
  const template = pick(step.instruction, language)
  const rendered = deps.playbook.renderInstruction(template, place.attributes)
  if (rendered.missing.length === 0) return undash(firstSentence(rendered.text))
  const usable = sentences(template).find((sentence) => deps.playbook.renderInstruction(sentence, place.attributes).missing.length === 0)
  return usable === undefined ? humanize(stepId) : undash(firstSentence(deps.playbook.renderInstruction(usable, place.attributes).text))
}

function triedSteps(
  cases: readonly CaseState[],
  playbook: Playbook,
  place: Place,
  language: LanguageTag,
  clean: Cleaner,
  deps: CoreDeps,
  shared: boolean,
): CraftsmanBrief['tried'] {
  const tried: CraftsmanBrief['tried'] = []
  const seen = new Set<string>()
  for (const c of cases) {
    for (const attempt of latestAttempts(c.selfHelp)) {
      const base = clean(stepText(playbook, attempt.stepId, place, language, deps))
      // What the guest said while trying a step is free text about their flat: only on a flat job.
      const observation = shared || attempt.observation === undefined ? '' : clean(attempt.observation)
      const step = observation === '' ? base : clean(`${base} (${observation})`)
      if (seen.has(step)) continue
      seen.add(step)
      tried.push({ step, outcome: attempt.worked === true ? 'worked' : attempt.worked === false ? 'did_not_work' : 'unclear' })
    }
  }
  return tried
}

// ---------------------------------------------------------------------------------------------------
// Equipment
// ---------------------------------------------------------------------------------------------------

const KEY_WORDS: Record<string, { en: string; de: string }> = {
  heating: { en: 'Heating', de: 'Heizung' },
  boiler: { en: 'Boiler / hot water', de: 'Therme / Warmwasser' },
  fusebox: { en: 'Fuse box', de: 'Sicherungskasten' },
  lock: { en: 'Lock', de: 'Schloss' },
  backup: { en: 'backup key', de: 'Ersatzschlüssel' },
  key_storage: { en: 'storage', de: 'Aufbewahrung' },
  router: { en: 'Router', de: 'Router' },
  laundry: { en: 'Laundry', de: 'Wäsche' },
  water: { en: 'Water', de: 'Wasser' },
  main_valve_location: { en: 'main valve', de: 'Haupthahn' },
  washing_machine: { en: 'Washing machine', de: 'Waschmaschine' },
  dryer: { en: 'Dryer', de: 'Trockner' },
  dishwasher: { en: 'Dishwasher', de: 'Geschirrspüler' },
  bathroom_tap: { en: 'Bathroom tap', de: 'Waschtischarmatur' },
  kitchen_tap: { en: 'Kitchen tap', de: 'Küchenarmatur' },
  shower_mixer: { en: 'Shower mixer', de: 'Duscharmatur' },
  electric_heater: { en: 'Electric heater', de: 'Elektroheizgerät' },
  smoke_detector: { en: 'Smoke detector', de: 'Rauchmelder' },
  nearby_laundromat: { en: 'nearest laundromat', de: 'nächster Waschsalon' },
  description: { en: '', de: '' },
  location: { en: 'location', de: 'Ort' },
  brand: { en: 'brand', de: 'Marke' },
  model: { en: 'model', de: 'Modell' },
  note: { en: 'note', de: 'Hinweis' },
  type: { en: 'type', de: 'Art' },
  subtype: { en: 'model', de: 'Modell' },
  provider: { en: 'make', de: 'Hersteller' },
  thermostat: { en: 'thermostat', de: 'Thermostat' },
}

/** "boiler.description" -> "Therme / Warmwasser"; "equipment.washing_machine.brand" -> "Waschmaschine Marke". */
export function equipmentLabel(key: string, language: LanguageTag): string {
  const german = language.startsWith('de')
  const parts = key.split('.').filter((part) => part !== 'equipment')
  // "fusebox.location" is simply "Fuse box": the value says where it is.
  const named = parts.length > 1 && (parts[parts.length - 1] === 'location' || parts[parts.length - 1] === 'description') ? parts.slice(0, -1) : parts
  const words = named
    .map((part) => {
      const known = KEY_WORDS[part]
      return known === undefined ? part.replace(/_/g, ' ') : german ? known.de : known.en
    })
    .filter((word) => word !== '')
  const label = words.join(' ')
  return label === '' ? key : label.charAt(0).toUpperCase() + label.slice(1)
}

/**
 * The rule's equipment as far as it is known for this job. Unknown everywhere: missing (asked for a flat job).
 * Different from flat to flat on a building job: neither named nor missing, it belongs to a flat job only.
 */
function equipmentOf(rule: BriefRule, place: Place, language: LanguageTag): Pick<CraftsmanBrief, 'equipment' | 'missingEquipment'> {
  const equipment: CraftsmanBrief['equipment'] = []
  const missingEquipment: string[] = []
  for (const key of unique(rule.equipment)) {
    const found = place.lookup(key)
    if (found === 'per_flat') continue
    if (found === undefined) {
      missingEquipment.push(key)
      continue
    }
    equipment.push({ key, label: equipmentLabel(key, language), value: undash(String(found.value)), source: found.source })
  }
  return { equipment, missingEquipment }
}

// ---------------------------------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------------------------------

function normalized(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '_')
}

function matchesEvidence(label: string | undefined, ids: readonly string[]): string | undefined {
  if (label === undefined) return undefined
  const n = normalized(label)
  return ids.find((id) => n === id || n.includes(id))
}

/**
 * What the craftsman gets to see, in this order:
 * 1. the spots the guest confirmed ("Ist es das?", yes), marked as confirmed in the label;
 * 2. labelled stills, i.e. media whose label names one of the rule's evidence ids (the type plate, the display);
 * 3. findings of the media analysis that match those ids and that the guest has not answered yet.
 * If 2 and 3 are empty, the unanswered defects the analysis found stand in, so that the craftsman still sees
 * what the guest showed. A spot the guest rejected never goes onto a ticket. A building job has no pictures:
 * each was taken in one guest's flat.
 */
function evidenceOf(
  cases: readonly CaseState[],
  playbook: Playbook,
  rule: BriefRule,
  scope: Scope,
  language: LanguageTag,
  clean: Cleaner,
): CraftsmanBrief['evidence'] {
  // Every picture comes from one guest's flat: a building-wide job carries none of them.
  if (rule.evidence.length === 0 || scope.level === 'building') return []
  const media: CaseMedia[] = cases.flatMap((c) => c.media)
  const describe = (id: string): string => {
    const spec = playbook.evidence.find((e) => e.id === id)
    return spec === undefined ? humanize(id) : undash(pick(spec.description, language))
  }
  const findings = media.flatMap((item) => item.analysis?.findings ?? [])
  const confirmed = findings.filter((f) => f.confirmedByGuest === true).map((f) => findingEntry(f, markConfirmed(clean(f.label), language)))
  const unanswered = findings.filter((f) => f.confirmedByGuest === undefined)
  const stills = media.flatMap((item) => {
    const id = matchesEvidence(item.label, rule.evidence)
    return id === undefined ? [] : [{ mediaId: item.mediaId, label: describe(id) }]
  })
  const byId = unanswered.filter((f) => matchesEvidence(f.label, rule.evidence) !== undefined)
  const rest = stills.length + byId.length > 0 ? byId : unanswered.filter((f) => f.severity === 'defect' || f.severity === 'hygiene')
  return dedupeEvidence([...confirmed, ...stills, ...rest.map((f) => findingEntry(f, clean(f.label)))])
}

function findingEntry(finding: MediaFinding, label: string): CraftsmanBrief['evidence'][number] {
  const { mediaId, box, atSeconds } = finding
  return { mediaId, label, ...(box === undefined ? {} : { box }), ...(atSeconds === undefined ? {} : { atSeconds }) }
}

export function markConfirmed(label: string, language: LanguageTag): string {
  return `${label}${say('confirmedMark', language)}`
}

export function isMarkedConfirmed(label: string, language: LanguageTag): boolean {
  return label.endsWith(say('confirmedMark', language))
}

/** The same spot before and after the guest's answer: media, position and the label without the mark. */
export function evidenceIdentity(entry: CraftsmanBrief['evidence'][number], language: LanguageTag): string {
  const mark = say('confirmedMark', language)
  const label = entry.label.endsWith(mark) ? entry.label.slice(0, -mark.length) : entry.label
  return `${entry.mediaId}|${entry.atSeconds ?? ''}|${JSON.stringify(entry.box ?? null)}|${label}`
}

function dedupeEvidence(items: CraftsmanBrief['evidence']): CraftsmanBrief['evidence'] {
  const seen = new Set<string>()
  return items.filter((item) => {
    const key = `${item.mediaId}|${item.label}|${item.atSeconds ?? ''}|${JSON.stringify(item.box ?? null)}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

// ---------------------------------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------------------------------

function textFact(c: CaseState, key: string): string | undefined {
  const value = c.facts[key]?.value
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function windowOf(c: CaseState): TimeWindow | undefined {
  const from = textFact(c, RESERVED_FACTS.accessFrom)
  const to = textFact(c, RESERVED_FACTS.accessTo)
  if (from === undefined || to === undefined) return undefined
  const fromMs = Date.parse(from)
  const toMs = Date.parse(to)
  if (Number.isNaN(fromMs) || Number.isNaN(toMs) || toMs <= fromMs) return undefined
  return { from: isoTime(new Date(fromMs)), to: isoTime(new Date(toMs)) }
}

export function accessOf(cases: readonly CaseState[], scope: Scope): CraftsmanBrief['access'] {
  // A building-wide job needs nobody's flat; a flat job takes the access of its own guest.
  const relevant = scope.level === 'building' ? [] : cases
  for (const c of relevant) {
    const mode = textFact(c, RESERVED_FACTS.accessMode)
    if (mode !== 'guest_present' && mode !== 'entry_consented') continue
    // Nobody enters a flat on a model's reading of a message: entry counts only as the guest confirmed it.
    if (mode === 'entry_consented' && !isConfirmed(c.facts[RESERVED_FACTS.accessMode])) continue
    const window = windowOf(c)
    return { mode, ...(window === undefined ? {} : { window }) }
  }
  return { mode: 'unknown' }
}

/** The access line of a job card, in the operating language. */
export function accessLine(access: CraftsmanBrief['access'], timeZone: string, language: LanguageTag): string {
  const mode =
    access.mode === 'guest_present'
      ? say('accessGuestPresent', language)
      : access.mode === 'entry_consented'
        ? say('accessEntryConsented', language)
        : say('accessUnknown', language)
  return access.window === undefined ? mode : say('accessWindow', language, { access: mode, window: formatWindow(access.window, timeZone, language) })
}
