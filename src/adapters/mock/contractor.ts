import type { ContractorInterpretation, ContractorOutcome, Team, TicketStatus, WorkReportDetails } from '@core/contracts'
import { analyze } from './analysis'
import { conceptsOfWord } from './lexicon'
import { findMoney } from './numbers'
import { looksLikeInjection } from './signals'
import { condense, fold, tokenize, type TextLanguage, type Token } from './text'
import { describeOffers, readOffers } from './offers'
import { resolveTimeWindow, type ResolvedWindow } from './time'

/**
 * Reads a craftsman's reply by keywords: accept, decline, a time ("komme morgen vormittag"), or a report
 * of the work (done, part needed, wrong team, nobody home). Patterns run against the folded text.
 */

const OUTCOME_PATTERNS: [ContractorOutcome, RegExp][] = [
  ['no_access', /\b(niemand|keiner|nobody|no one|noone)\b.{0,25}\b(da|zuhause|zu hause|home|there|aufgemacht|geoeffnet|answered|opened)\b|\b(kam|komme|kamen|could ?n.?t get|couldnt get|cannot get|cant get) (nicht )?(rein|hinein|in)\b|\b(kein zugang|kein zutritt|no access|nicht reingelassen|not let in|door was locked|tuer war zu)\b/],
  ['wrong_team', /\b(nicht zustaendig|nicht mein (gewerk|bereich|job)|falsche[sn]? (gewerk|firma|team)|not my (job|trade|area)|wrong (team|trade|company)|not (responsible|our job)|brauch(t|en) (einen|eine) (elektriker|klempner|installateur|schlosser|maler|reinigung)|need(s)? an? (electrician|plumber|locksmith|painter|cleaner)|sache der (hausverwaltung|reinigung)|for the (building management|cleaners))\b/],
  ['needs_part', /\b(ersatzteil\w*|teil (ist )?(bestellt|kommt|muss)|muss (erst )?bestellt|bestelle (das|ein)|part (needed|arrives|is ordered|ordered|will arrive|comes)|need(s)? (a|the|new) (part|spare)|spare part|order(ed)? (a|the) part|the part)\b/],
  ['partial', /\b(provisorisch|vorlaeufig|notduerftig|teilweise|zum teil|halb fertig|temporary fix|temporarily|partially|partly|for now it)\b/],
  ['not_done', /\b(nicht (geschafft|reparier\w*|beheb\w*|moeglich)|konnte (es )?nicht|could ?n.?t (fix|repair|finish)|could not (fix|repair|finish)|unable to (fix|repair)|not fixed)\b/],
  ['done', /\b(erledigt|fertig|repariert|behoben|ausgetauscht|getauscht|gewechselt|ersetzt|funktioniert wieder|laeuft wieder|geht wieder|alles ok|done|fixed|repaired|replaced|finished|completed|works again|working again|all good)\b/],
]

/** "No safe temporary fix" is not a partial fix. */
const NEGATED_PARTIAL = /\b(kein|keine|no|not a|without)\s+(\w+\s+)?(provisori\w*|temporary fix|notloesung)/

const DECLINE = /\b(kann (leider )?nicht|koennen (leider )?nicht|keine zeit|schaffe? (ich )?(das )?nicht|absage|sage ab|lehne ab|nicht verfuegbar|ausgebucht|can ?n.?t (make it|come|do it|take)|cannot (make it|come|do it|take)|not available|no time|fully booked|decline|have to pass|nein danke|no thanks)\b/
const ACCEPT = /\b(ok|okay|mache ich|machen wir|uebernehme|uebernehmen|passt|geht klar|in ordnung|einverstanden|bin dabei|alles klar|accepted?|will do|on it|i.?ll take|we.?ll take|sure|no problem|kein problem|ja|yes|jawohl|gerne)\b/
const ARRIVAL = /\b(komme|kommen|kommt|bin (um|gegen|ab|da|vor ort)|sind (um|gegen|da)|vorbei|termin|vor ort|schaue|can come|could come|will come|come by|be there|arrive|i.?ll be|we.?ll be|on my way|unterwegs|available|possible|moeglich)\b/
const QUESTION_START = /^\s*(wo|wie|wann|was|wer|welche[rsnm]?|gibt es|ist|sind|kann|koennen|where|how|when|what|who|which|is|are|can|could|do|does)\b/

const TEAM_HINTS: [Team, RegExp][] = [
  ['cleaning', /\b(reinigung|putz\w*|cleaning|cleaners?)\b/],
  ['local_ops', /\b(hausverwaltung|eigentuemer\w*|building management|property management|owner|vermieter)\b/],
  ['maintenance', /\b(elektriker|klempner|installateur|schlosser|maler|techniker|electrician|plumber|locksmith|painter|technician)\b/],
]

const PARTS: [RegExp, string][] = [
  [/\b(zuendelektrode|ignition electrode)\b/, 'ignition electrode'],
  [/\b(kartusche|cartridge)\b/, 'cartridge'],
  [/\b(dichtung|seal|gasket)\b/, 'seal'],
  [/\b(umwaelzpumpe|pumpe|pump)\b/, 'pump'],
  [/\b(ventil|valve)\b/, 'valve'],
  [/\b(thermostat)\b/, 'thermostat'],
  [/\b(platine|leiterplatte|circuit board|pcb)\b/, 'circuit board'],
  [/\b(heizstab|heating element)\b/, 'heating element'],
  [/\b(batterie|batteries|battery)\b/, 'battery'],
  [/\b(schloss|zylinder|lock cylinder|cylinder)\b/, 'lock cylinder'],
  [/\b(router|fritz ?box)\b/, 'router'],
  [/\b(sicherung|fuse)\b/, 'fuse'],
  [/\b(rauchmelder|smoke detector)\b/, 'smoke detector'],
]

/** Brands that appear on type plates in rented apartments. Folded. */
const BRANDS = [
  'vaillant', 'junkers', 'bosch', 'viessmann', 'buderus', 'wolf', 'stiebel', 'eltron', 'baxi', 'remeha', 'grohe',
  'hansgrohe', 'hansa', 'kludi', 'ideal standard', 'geberit', 'miele', 'siemens', 'aeg', 'samsung', 'lg', 'beko',
  'bauknecht', 'whirlpool', 'avm', 'fritz', 'fritzbox', 'vodafone', 'nuki', 'danalock', 'yale', 'abus', 'tado', 'nest',
  'danfoss', 'oventrop', 'heimeier', 'clage', 'dimplex', 'de longhi', 'delonghi',
]
const GENERIC_ATTRIBUTE_SEGMENTS = new Set(['model', 'brand', 'make', 'type', 'manufacturer', 'name', 'version', 'type_plate'])

export interface ContractorInput {
  text: string
  ticket: { title: string; team: Team; status: TicketStatus }
  nowLocal: string
  timezone: string
  attributeKeys: string[]
  language?: string
}

function outcomeOf(folded: string): ContractorOutcome | undefined {
  for (const [outcome, pattern] of OUTCOME_PATTERNS) {
    if (!pattern.test(folded)) continue
    if (outcome === 'partial' && NEGATED_PARTIAL.test(folded)) continue
    return outcome
  }
  return undefined
}

function otherTeamOf(folded: string, current: Team): Team | undefined {
  const hit = TEAM_HINTS.find(([, pattern]) => pattern.test(folded))
  return hit === undefined || hit[0] === current ? undefined : hit[0]
}

function partOf(folded: string): string | undefined {
  return PARTS.find(([pattern]) => pattern.test(folded))?.[1]
}

function firstSentence(text: string): string {
  return condense(text.split(/(?<=[.!?])\s+|\n+/)[0] ?? text, 160)
}

/** Lower-case words that belong to model names ("ecoTEC plus", "Serie 6 pro"). */
const MODEL_SUFFIXES = new Set(['plus', 'pro', 'max', 'mini', 'eco', 'comfort', 'premium', 'classic', 'exclusive', 'compact', 'smart'])

function isModelToken(token: Token): boolean {
  return MODEL_SUFFIXES.has(token.norm) || /\d/.test(token.raw) || /^\p{Lu}/u.test(token.raw) || /\p{Ll}\p{Lu}/u.test(token.raw) || token.raw.length <= 3
}

/** "Grohe Eurosmart", "Vaillant ecoTEC plus": the brand and up to three model words after it. */
function modelNameAt(tokens: Token[], at: number, original: string): string {
  let end = at
  while (end + 1 < tokens.length && end - at < 3 && tokens[end + 1].sentence === tokens[at].sentence && isModelToken(tokens[end + 1])) end += 1
  return condense(original.slice(tokens[at].start, tokens[end].end), 60)
}

/** The thing an attribute key is about: "bathroom.tap.model" -> "tap", "boiler.model" -> "boiler". */
function subjectOf(attributeKey: string): string | undefined {
  const segments = attributeKey.split('.').filter(segment => segment.length > 0)
  const last = segments[segments.length - 1]
  if (last === undefined) return undefined
  if (!GENERIC_ATTRIBUTE_SEGMENTS.has(last)) return undefined
  return segments[segments.length - 2]
}

function mentionsSubject(tokens: Token[], from: number, to: number, subject: string, language: TextLanguage): boolean {
  const subjectConcepts = conceptsOfWord(fold(subject).replace(/_/g, ''), 'en')
  for (let index = Math.max(0, from); index <= Math.min(tokens.length - 1, to); index++) {
    const norm = tokens[index].norm
    if (norm.startsWith(subject) || subject.startsWith(norm)) return true
    if (conceptsOfWord(norm, language).some(concept => subjectConcepts.includes(concept))) return true
  }
  return false
}

/** Learned attributes: a known attribute key whose subject stands next to a brand and model name. */
export function learnedAttributes(text: string, attributeKeys: string[], language: TextLanguage): { attributeKey: string; value: string }[] {
  const tokens = tokenize(text)
  const original = text.normalize('NFC')
  const learned: { attributeKey: string; value: string }[] = []
  const used = new Set<string>()
  tokens.forEach((token, index) => {
    if (!BRANDS.includes(token.norm)) return
    const value = modelNameAt(tokens, index, original)
    for (const attributeKey of attributeKeys) {
      const subject = subjectOf(attributeKey)
      if (subject === undefined || used.has(attributeKey)) continue
      const sameSentence = tokens.filter(other => other.sentence === token.sentence)
      const from = Math.max(sameSentence[0]?.index ?? index, index - 6)
      const to = Math.min(sameSentence[sameSentence.length - 1]?.index ?? index, index + 6)
      if (!mentionsSubject(tokens, from, to, fold(subject), language)) continue
      used.add(attributeKey)
      learned.push({ attributeKey, value })
      break
    }
  })
  return learned
}

function reportDetails(outcome: ContractorOutcome, input: ContractorInput, folded: string, language: TextLanguage): WorkReportDetails {
  const details: WorkReportDetails = {}
  const sentence = firstSentence(input.text)
  if (outcome === 'done' || outcome === 'partial') details.workDone = sentence
  if (outcome === 'needs_part' || outcome === 'not_done') details.cause = sentence
  if (outcome === 'needs_part') {
    const part = partOf(folded)
    if (part !== undefined) details.partNeeded = part
    const followUp = resolveTimeWindow(folded, input.nowLocal, input.timezone, language === 'en')
    if (followUp !== undefined) details.followUpWindow = followUp.window
  }
  if (outcome === 'wrong_team') {
    const team = otherTeamOf(folded, input.ticket.team)
    if (team !== undefined) details.otherTeam = team
  }
  return details
}

function withCommon(details: WorkReportDetails, input: ContractorInput, folded: string, language: TextLanguage): WorkReportDetails {
  const cost = findMoney(folded)
  const learned = learnedAttributes(input.text, input.attributeKeys, language)
  return { ...details, ...(cost === undefined ? {} : { costEstimate: cost }), ...(learned.length === 0 ? {} : { learned }) }
}

/**
 * A time, possibly one of several offers ("heute 16:00 mit Zuschlag oder Montag 08:00"): the first offer is
 * the window, all offers are listed in the note so that a person can choose.
 */
function scheduleOf(
  input: ContractorInput,
  resolved: ResolvedWindow,
  details: WorkReportDetails,
  suspectedInjection: boolean,
  language: TextLanguage,
): ContractorInterpretation {
  const offers = readOffers(input.text, input.nowLocal, input.timezone, language === 'en').filter(offer => offer.window !== undefined)
  const first = offers[0]
  const window = first?.window ?? resolved.window
  const cost = first?.cost ?? details.costEstimate
  const withOffers: WorkReportDetails = {
    ...details,
    ...(cost === undefined ? {} : { costEstimate: cost }),
    ...(offers.length > 1 ? { note: `${offers.length} options offered: ${describeOffers(offers)}.` } : {}),
  }
  const confidence = offers.length > 1 ? 0.7 : resolved.precise ? 0.85 : 0.7
  return { intent: 'schedule', window, details: withOffers, confidence, suspectedInjection }
}

export function interpretContractorText(input: ContractorInput): ContractorInterpretation {
  const folded = fold(input.text)
  const language = analyze(input.text, input.language).language
  const suspectedInjection = looksLikeInjection(input.text)
  const outcome = outcomeOf(folded)
  if (outcome !== undefined) {
    const details = withCommon(reportDetails(outcome, input, folded, language), input, folded, language)
    return { intent: 'report', outcome, details, confidence: 0.8, suspectedInjection }
  }
  const details = withCommon({}, input, folded, language)
  if (DECLINE.test(folded)) return { intent: 'decline', details, confidence: 0.75, suspectedInjection }
  const resolved = resolveTimeWindow(folded, input.nowLocal, input.timezone, language === 'en')
  if (resolved !== undefined && (ARRIVAL.test(folded) || ACCEPT.test(folded) || folded.length < 40)) {
    return scheduleOf(input, resolved, details, suspectedInjection, language)
  }
  const asks = input.text.trim().endsWith('?') || QUESTION_START.test(folded)
  if (asks) return { intent: 'question', details: { ...details, note: condense(input.text, 160) }, confidence: 0.6, suspectedInjection }
  if (ACCEPT.test(folded)) return { intent: 'accept', details, confidence: 0.75, suspectedInjection }
  // A reply that only names a cost is an estimate the back office has to look at.
  if (details.costEstimate !== undefined) return { intent: 'other', details, confidence: 0.5, suspectedInjection }
  return { intent: 'other', details, confidence: 0.3, suspectedInjection }
}
