import { compensationRequest } from '../../core/compensation-request'
import { RESERVED_FACTS, type FactSpec, type FactValue } from '@core/contracts'
import { analyze, evidenceOf, keysOf, sameKey, sentenceText, type Analysis, type MentionKind } from './analysis'
import { topicWeight } from './lexicon'
import { numberMentions } from './numbers'
import { looksLikeInjection } from './signals'
import { clamp, condense, NEGATORS, round } from './text'

/**
 * Fact extraction by keywords. For every fact spec the extractor looks for the words of the spec (its
 * options, their labels, the description) in the text, in German and English, and reads negations next to
 * them. It only ever returns keys of the given specs and, for enum facts, values out of their options.
 */

/** What the extractor needs from a fact spec. A LiveFactSpec has the same shape. */
export interface FactSpecLike {
  key: string
  type: FactSpec['type']
  options?: string[]
  description: string
  source?: FactSpec['source']
  optionLabels?: FactSpec['optionLabels']
  requiredFor?: FactSpec['requiredFor']
}

export interface ExtractedFact {
  key: string
  value: FactValue
  confidence: number
}

interface Found {
  value: FactValue
  confidence: number
}

interface Requirement {
  key: string
  kind: MentionKind
  /** The describing text itself denies it ("true if the code does not work"). */
  negated: boolean
}

/** Words of fact descriptions that say nothing about the fact itself. Folded forms. */
const DESCRIPTION_WORDS = new Set([
  'whether', 'true', 'false', 'yes', 'currently', 'explicitly', 'mention', 'mentions', 'mentioned', 'says', 'states',
  'stated', 'reports', 'reported', 'describes', 'described', 'visible', 'noticed', 'found', 'value', 'fact', 'known',
  'example', 'means', 'either', 'following', 'number', 'amount', 'text', 'description', 'case', 'type', 'whose',
  'given', 'applies', 'apply', 'relevant', 'far', 'affected', 'otherwise', 'option', 'options', 'answer', 'asked',
  'asks', 'ask', 'question', 'iso', 'boolean', 'enum', 'string',
])

const RESERVED_KEYS = new Set<string>(Object.values(RESERVED_FACTS))
const LOOKED_UP_SOURCES = new Set<string>(['unit_attribute', 'reservation'])

function requirementsOf(text: string, language?: string): Requirement[] {
  const analysis = analyze(text, language)
  const requirements: Requirement[] = []
  for (const mention of analysis.mentions) {
    if (mention.kind === 'generic' || mention.kind === 'answer') continue
    if (mention.kind === 'word' && DESCRIPTION_WORDS.has(mention.key.slice(2))) continue
    if (requirements.some(requirement => requirement.key === mention.key)) continue
    requirements.push({ key: mention.key, kind: mention.kind, negated: mention.negated })
  }
  return requirements
}

function keyWords(key: string): string {
  return key.replace(/[^\p{L}\p{N}]+/gu, ' ')
}

// ---------------------------------------------------------------------------------------------------
// Enum facts
// ---------------------------------------------------------------------------------------------------

interface OptionPhrase {
  content: Requirement[]
  /** Answer concepts ("none", "all", "yes") when the phrase consists of nothing else. */
  answers: string[]
  /** The phrase contains a negation ("not_working", "no hot water"). */
  negated: boolean
  fromDescription: boolean
}

function phraseOf(text: string, language: string | undefined, fromDescription: boolean): OptionPhrase | undefined {
  const analysis = analyze(text, language)
  const content: Requirement[] = []
  const answers: string[] = []
  for (const { key, kind } of keysOf(analysis)) {
    if (kind === 'answer') answers.push(key)
    else if (kind === 'generic' || (kind === 'word' && DESCRIPTION_WORDS.has(key.slice(2)))) continue
    else content.push({ key, kind, negated: false })
  }
  if (content.length === 0 && answers.length === 0) return undefined
  const negated = content.length > 0 && analysis.tokens.some(token => NEGATORS.has(token.norm))
  return { content, answers, negated, fromDescription }
}

function escapeForPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function optionPattern(option: string): string {
  return escapeForPattern(option).replace(/[_\s-]+/g, '[_\\s-]+')
}

function canonicalOption(text: string): string {
  return text.toLowerCase().replace(/[_\s-]+/g, '_')
}

/**
 * Explanations of options inside a description: "none = no hot water at all, lukewarm = only lukewarm".
 * Returns the explaining words per option, split into alternatives.
 */
function optionGlosses(description: string, options: string[]): Map<string, string[]> {
  const glosses = new Map<string, string[]>()
  const names = [...options].sort((a, b) => b.length - a.length).map(optionPattern)
  if (names.length === 0) return glosses
  const definition = new RegExp(`(?<![\\p{L}\\p{N}_])["'\`]?(${names.join('|')})["'\`]?\\s*(?:=|:|\\(|\\u2013|\\u2014|-\\s|means\\b|if\\b|when\\b)`, 'giu')
  const matches = [...description.matchAll(definition)]
  matches.forEach((match, position) => {
    const option = options.find(candidate => canonicalOption(candidate) === canonicalOption(match[1]))
    if (option === undefined) return
    const bodyStart = match.index + match[0].length
    const nextStart = position + 1 < matches.length ? matches[position + 1].index : description.length
    const body = description.slice(bodyStart, nextStart).split(/[;\n)]|\.(?:\s|$)/)[0]
    const alternatives = body
      .split(/\s*(?:,|\/|\bor\b|\boder\b)\s*/i)
      .map(part => part.replace(/^[\s'"`(]+|[\s'"`(]+$/g, ''))
      .filter(part => part.length > 0)
    if (alternatives.length > 0) glosses.set(option, [...(glosses.get(option) ?? []), ...alternatives])
  })
  return glosses
}

function phrasesOfOption(spec: FactSpecLike, option: string, glosses: Map<string, string[]>): OptionPhrase[] {
  const phrases: (OptionPhrase | undefined)[] = [phraseOf(keyWords(option), 'en', false)]
  const labels = spec.optionLabels?.[option]
  if (labels !== undefined) {
    for (const [language, label] of Object.entries(labels)) {
      if (label !== undefined) phrases.push(phraseOf(label, language, false))
    }
  }
  for (const gloss of glosses.get(option) ?? []) phrases.push(phraseOf(gloss, 'en', true))
  return phrases.filter((phrase): phrase is OptionPhrase => phrase !== undefined)
}

/** How well a phrase fits the text, or undefined if it does not. */
function scoreContent(phrase: OptionPhrase, analysis: Analysis): number | undefined {
  const found = phrase.content
    .map(requirement => ({ requirement, evidence: evidenceOf(analysis, requirement.key) }))
    .filter(entry => entry.evidence.present)
  if (found.length < Math.ceil(0.6 * phrase.content.length)) return undefined
  const states = found.filter(entry => entry.requirement.kind !== 'thing')
  const decisive = states.length > 0 ? states : found
  const fits = phrase.negated ? decisive.some(entry => !entry.evidence.affirmed) : decisive.every(entry => entry.evidence.affirmed)
  if (!fits) return undefined
  return found.length / phrase.content.length + 0.1 * found.length + (phrase.fromDescription ? 0 : 0.05)
}

function scoreAnswer(phrase: OptionPhrase, analysis: Analysis, aboutSubject: boolean): number | undefined {
  if (!aboutSubject) return undefined
  const said = phrase.answers.some(key => {
    const evidence = evidenceOf(analysis, key)
    return evidence.present && evidence.affirmed
  })
  return said ? 1.05 : undefined
}

function scoreOption(phrases: OptionPhrase[], analysis: Analysis, aboutSubject: boolean): number | undefined {
  let best: number | undefined
  for (const phrase of phrases) {
    const score = phrase.content.length > 0 ? scoreContent(phrase, analysis) : scoreAnswer(phrase, analysis, aboutSubject)
    if (score !== undefined && (best === undefined || score > best)) best = score
  }
  return best
}

/** A bare option word such as "none" or "all" only counts when the text is about the fact, or is a short answer. */
function subjectMentioned(spec: FactSpecLike, analysis: Analysis): boolean {
  if (analysis.tokens.length <= 4) return true
  const subject = requirementsOf(`${keyWords(spec.key)} ${spec.description}`, 'en').filter(requirement => requirement.kind === 'thing' || requirement.kind === 'state')
  return subject.some(requirement => evidenceOf(analysis, requirement.key).present)
}

/** A portable heater warming one room says nothing about the boiler or the radiators. */
const interimHeater = /\b(?:heater|heizl[uü]fter|heizger[aä]t) (?:only (?:heats|warms)|(?:heizt|wärmt) nur)\b/i
const wholeHeatingOut = /\b(?:no heating|all (?:the )?radiators (?:are|went) cold|keine heizung|alle heizkörper (?:sind|werden) kalt)\b/i

/** The option the text names. Two options that fit equally well leave the fact open, so that the guest is asked. */
function extractEnum(spec: FactSpecLike, analysis: Analysis): Found | undefined {
  const options = spec.options ?? []
  if (spec.key === 'heating.status') {
    if (options.includes('all_cold') && wholeHeatingOut.test(analysis.original) &&
        /(?:radiators?|heizkörper) (?:are (?:getting )?cold again|(?:sind|werden) wieder kalt)/i.test(analysis.original)) return { value: 'all_cold', confidence: 0.9 }
    if (interimHeater.test(analysis.original)) return undefined
  }
  const glosses = optionGlosses(spec.description, options)
  const aboutSubject = subjectMentioned(spec, analysis)
  let best: { option: string; score: number } | undefined
  let tied = false
  for (const option of options) {
    const score = scoreOption(phrasesOfOption(spec, option, glosses), analysis, aboutSubject)
    if (score === undefined) continue
    if (best === undefined || score > best.score) {
      best = { option, score }
      tied = false
    } else if (score === best.score) {
      tied = true
    }
  }
  if (best === undefined || tied) return undefined
  return { value: best.option, confidence: clamp(0.4 + 0.35 * best.score, 0.5, 0.9) }
}

// ---------------------------------------------------------------------------------------------------
// Boolean facts
// ---------------------------------------------------------------------------------------------------

/** "true if X; false if Y" -> the two halves. Without such markers the whole description says when it is true. */
function booleanClauses(description: string): { whenTrue: string; whenFalse?: string } {
  const whenTrue = /\btrue\s*(?:if|when|means|=|:)\s*([^;.]*?)(?=\s*(?:[;.]|,?\s*\bfalse\b|,?\s*\botherwise\b|$))/i.exec(description)
  const whenFalse = /\bfalse\s*(?:if|when|means|=|:)\s*([^;.]*)/i.exec(description)
  if (whenTrue === null || whenTrue[1].trim().length === 0) return { whenTrue: description.replace(/\bfalse\b.*$/is, '') }
  return { whenTrue: whenTrue[1], whenFalse: whenFalse === null ? undefined : whenFalse[1] }
}

interface ClauseMatch {
  matched: boolean
  /** The text says the opposite of the clause. */
  contradicted: boolean
  coverage: number
}

const NO_MATCH: ClauseMatch = { matched: false, contradicted: false, coverage: 0 }

function neededStates(states: Requirement[], modifiers: Requirement[], analysis: Analysis): number {
  const need = states.length <= 2 ? states.length : Math.ceil(0.6 * states.length)
  // "still" refers back to what was said before, so one of the states may stay unsaid ("tropft immer noch").
  const refersBack = modifiers.some(modifier => modifier.key === 'c:still') && evidenceOf(analysis, 'c:still').present
  return refersBack ? Math.max(1, need - 1) : need
}

/** The text names one of the things the clause is about, or names no thing at all ("tropft nicht mehr"). */
function aboutSameThing(things: Requirement[], analysis: Analysis): boolean {
  if (things.length === 0 || !analysis.mentions.some(mention => mention.kind === 'thing')) return true
  return things.some(thing => evidenceOf(analysis, thing.key).present)
}

function evaluateClause(text: string, analysis: Analysis): ClauseMatch {
  const requirements = requirementsOf(text, 'en')
  const states = requirements.filter(requirement => requirement.kind === 'state')
  const things = requirements.filter(requirement => requirement.kind === 'thing')
  const others = requirements.filter(requirement => requirement.kind === 'thing' || requirement.kind === 'word')
  const required = states.length > 0 ? states : others
  if (required.length === 0) return NO_MATCH
  const need = states.length > 0 ? neededStates(states, requirements.filter(requirement => requirement.kind === 'modifier'), analysis) : Math.min(3, Math.ceil(0.6 * others.length))
  const found = required.map(requirement => ({ requirement, evidence: evidenceOf(analysis, requirement.key) })).filter(entry => entry.evidence.present)
  if (found.length === 0) return NO_MATCH
  // "Das Bad ist dreckig" says nothing about the bed linen: the text has to be about the same thing.
  if (states.length > 0 && !aboutSameThing(things, analysis)) return NO_MATCH
  const contradicted = found.some(entry => entry.evidence.affirmed === entry.requirement.negated)
  // One denied part is enough to deny the whole clause ("tropft nicht mehr").
  if (found.length < need && !contradicted) return NO_MATCH
  // Weak states such as "works" are only read together with the thing they are about.
  const onlyWeakStates = states.length > 0 && found.every(entry => topicWeight(entry.requirement.key.slice(2)) < 1)
  if (onlyWeakStates && things.length > 0 && !things.some(thing => evidenceOf(analysis, thing.key).present)) return NO_MATCH
  return { matched: true, contradicted, coverage: found.length / required.length }
}

function extractCompensationRequest(analysis: Analysis): Found | undefined {
  const value = compensationRequest(analysis.original)
  return value === undefined ? undefined : { value, confidence: 0.9 }
}

function extractBoolean(spec: FactSpecLike, analysis: Analysis): Found | undefined {
  if (spec.key === RESERVED_FACTS.requestsCompensation) return extractCompensationRequest(analysis)
  if (spec.key === 'heating.restored') {
    // A brief recovery before the radiators went cold again does not describe their current condition.
    const observations = [...analysis.original.matchAll(/(?:radiators?|heating|heizkörper|heizung) (?:are (?:getting )?cold again|is (?:getting )?cold again|(?:sind|werden|ist|wird) wieder kalt|(?:are|is) (?:warm|working) again|(?:sind|ist) wieder warm)/gi)]
    const latest = observations.at(-1)
    if (!latest && interimHeater.test(analysis.original)) return undefined
    if (latest && /cold again|wieder kalt/i.test(latest[0]) && !/(?:now|jetzt).{0,30}(?:working|warm|funktioniert)/i.test(analysis.original.slice(latest.index + latest[0].length))) {
      return { value: false, confidence: 0.9 }
    }
  }
  const clauses = booleanClauses(spec.description)
  const whenTrue = evaluateClause(clauses.whenTrue, analysis)
  const whenFalse = clauses.whenFalse === undefined ? NO_MATCH : evaluateClause(clauses.whenFalse, analysis)
  const confidence = (match: ClauseMatch) => round(0.6 + 0.3 * match.coverage, 2)
  if (whenTrue.matched && !whenTrue.contradicted) return { value: true, confidence: confidence(whenTrue) }
  if (whenFalse.matched && !whenFalse.contradicted) return { value: false, confidence: confidence(whenFalse) }
  if (whenTrue.matched) return { value: false, confidence: confidence(whenTrue) }
  if (whenFalse.matched) return { value: true, confidence: 0.55 }
  return undefined
}

/** A short reply without any topic word: "Ja", "nein, leider nicht", "3". */
function isBareAnswer(analysis: Analysis): boolean {
  if (analysis.tokens.length === 0 || analysis.tokens.length > 5) return false
  return !analysis.mentions.some(mention => mention.kind === 'thing' || mention.kind === 'state' || mention.kind === 'word')
}

function bareYesNo(analysis: Analysis): Found | undefined {
  const yes = evidenceOf(analysis, 'c:yes')
  const no = evidenceOf(analysis, 'c:no')
  if (yes.present === no.present) return undefined
  return { value: yes.present && yes.affirmed, confidence: 0.6 }
}

// ---------------------------------------------------------------------------------------------------
// Number facts
// ---------------------------------------------------------------------------------------------------

function wantedKeys(spec: FactSpecLike): string[] {
  return requirementsOf(`${keyWords(spec.key)} ${spec.description}`, 'en').map(requirement => requirement.key)
}

function extractNumber(spec: FactSpecLike, analysis: Analysis): Found | undefined {
  const wanted = wantedKeys(spec)
  const isWanted = (key: string) => wanted.some(wantedKey => sameKey(wantedKey, key))
  let best: { value: number; score: number } | undefined
  for (const number of numberMentions(analysis.tokens, analysis.original)) {
    if (number.clock) continue
    const near = analysis.mentions.filter(mention => {
      if (mention.clause !== number.clause) return false
      // A number word counts what follows it ("zwei Nächte"); digits may also follow their unit.
      return number.fromWord ? mention.start > number.index && mention.start - number.index <= 2 : Math.abs(mention.start - number.index) <= 3
    })
    const score = near.filter(mention => isWanted(mention.key)).length
    if (score > 0 && (best === undefined || score > best.score)) best = { value: number.value, score }
  }
  if (best !== undefined) return { value: best.value, confidence: 0.7 }
  return sinceYesterday(wanted, analysis)
}

/** "seit gestern" is one night or day when the fact counts nights or days. */
function sinceYesterday(wanted: string[], analysis: Analysis): Found | undefined {
  if (!wanted.includes('c:night') && !wanted.includes('c:day')) return undefined
  const words = analysis.tokens.map(token => token.norm)
  if (words.includes('vorgestern')) return { value: 2, confidence: 0.5 }
  if (words.includes('gestern') || words.includes('yesterday')) return { value: 1, confidence: 0.5 }
  return undefined
}

function bareNumber(analysis: Analysis): Found | undefined {
  const numbers = numberMentions(analysis.tokens, analysis.original).filter(number => !number.clock)
  return numbers.length === 1 ? { value: numbers[0].value, confidence: 0.6 } : undefined
}

// ---------------------------------------------------------------------------------------------------
// Text facts
// ---------------------------------------------------------------------------------------------------

const PROBLEM_LENGTH = 240
const TEXT_FACT_LENGTH = 160
const CODE_LIKE = /\b[A-Z]{1,3}[.\- ]?\d{1,4}\b/

/** The guest's own words, once, as soon as they name something ("Hallo, ich habe ein Problem" does not). */
function extractProblem(analysis: Analysis): Found | undefined {
  if (isBareAnswer(analysis) || looksLikeInjection(analysis.original)) return undefined
  return { value: condense(analysis.original, PROBLEM_LENGTH), confidence: 0.6 }
}

function bestSentence(wanted: string[], analysis: Analysis): number | undefined {
  const need = Math.min(2, wanted.length)
  let best: { sentence: number; hits: number } | undefined
  const sentences = new Set(analysis.tokens.map(token => token.sentence))
  for (const sentence of sentences) {
    const keys = new Set(analysis.mentions.filter(mention => mention.sentence === sentence).map(mention => mention.key))
    const hits = wanted.filter(wantedKey => [...keys].some(key => sameKey(key, wantedKey))).length
    if (hits >= need && hits > 0 && (best === undefined || hits > best.hits)) best = { sentence, hits }
  }
  return best?.sentence
}

function extractText(spec: FactSpecLike, analysis: Analysis, known: Map<string, FactValue>): Found | undefined {
  if (spec.key === RESERVED_FACTS.problem) return known.has(spec.key) ? undefined : extractProblem(analysis)
  if (RESERVED_KEYS.has(spec.key)) return undefined
  const requirements = requirementsOf(spec.description, 'en').filter(requirement => requirement.kind !== 'modifier')
  const wanted = requirements.map(requirement => requirement.key)
  const wantsCode = wanted.includes('c:error') || wanted.includes('c:display') || wanted.includes('c:code')
  if (wantsCode) {
    const code = codeNear(wanted, analysis)
    if (code !== undefined) return { value: code, confidence: 0.7 }
  }
  const sentence = bestSentence(wanted, analysis)
  if (sentence === undefined) return undefined
  return { value: condense(sentenceText(analysis, sentence), TEXT_FACT_LENGTH), confidence: 0.5 }
}

/** An error code ("F.28", "E20") in a sentence that names one of the things the fact is about. */
function codeNear(wanted: string[], analysis: Analysis): string | undefined {
  const sentences = new Set(analysis.tokens.map(token => token.sentence))
  for (const sentence of sentences) {
    const keys = analysis.mentions.filter(mention => mention.sentence === sentence).map(mention => mention.key)
    if (!wanted.some(wantedKey => keys.some(key => sameKey(key, wantedKey)))) continue
    const code = CODE_LIKE.exec(sentenceText(analysis, sentence))
    if (code !== null) return code[0]
  }
  return undefined
}

// ---------------------------------------------------------------------------------------------------

function isGuestSourced(spec: FactSpecLike): boolean {
  return spec.source === undefined || spec.source === 'guest'
}

/**
 * The fact a bare "yes" or "3" most likely answers: the first fact that is still open, in the order in
 * which the playbook asks (self-help facts first).
 */
function bareAnswerTarget(specs: FactSpecLike[], known: Map<string, FactValue>): FactSpecLike | undefined {
  const open = specs.filter(spec => isGuestSourced(spec) && !known.has(spec.key) && !RESERVED_KEYS.has(spec.key))
  const required = open.filter(spec => spec.requiredFor === undefined || spec.requiredFor.length > 0)
  const pool = required.length > 0 ? required : open
  return pool.find(spec => spec.requiredFor?.includes('self_help') === true) ?? pool[0]
}

function extractOne(spec: FactSpecLike, analysis: Analysis, known: Map<string, FactValue>, bareTarget: FactSpecLike | undefined): Found | undefined {
  const bare = spec === bareTarget && isBareAnswer(analysis)
  switch (spec.type) {
    case 'enum':
      return extractEnum(spec, analysis)
    case 'boolean':
      return extractBoolean(spec, analysis) ?? (bare ? bareYesNo(analysis) : undefined)
    case 'number':
      return extractNumber(spec, analysis) ?? (bare ? bareNumber(analysis) : undefined)
    case 'text':
      return extractText(spec, analysis, known)
    default:
      return undefined
  }
}

function sameValue(a: FactValue | undefined, b: FactValue): boolean {
  return a !== undefined && JSON.stringify(a) === JSON.stringify(b)
}

function isValidFor(spec: FactSpecLike, value: FactValue): boolean {
  switch (spec.type) {
    case 'enum':
      return typeof value === 'string' && (spec.options ?? []).includes(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'text':
      return typeof value === 'string' && value.trim().length > 0
    default:
      return false
  }
}

/** The closed check at the end: only keys of the specs, only values that fit the spec, one fact per key. */
export function sanitizeFacts(facts: ExtractedFact[], specs: FactSpecLike[]): ExtractedFact[] {
  const byKey = new Map(specs.map(spec => [spec.key, spec]))
  const seen = new Set<string>()
  const clean: ExtractedFact[] = []
  for (const fact of facts) {
    const spec = byKey.get(fact.key)
    if (spec === undefined || seen.has(fact.key) || !isValidFor(spec, fact.value)) continue
    seen.add(fact.key)
    clean.push({ key: fact.key, value: fact.value, confidence: round(clamp(fact.confidence, 0, 1), 2) })
  }
  return clean
}

export interface ExtractionInput {
  text: string
  language?: string
  specs: FactSpecLike[]
  known: { key: string; value: FactValue }[]
}

/** Facts a text states, restricted to the given specs. Facts that are looked up elsewhere and unchanged facts are left out. */
export function extractFactsFromText(input: ExtractionInput): ExtractedFact[] {
  const analysis = analyze(input.text, input.language)
  const known = new Map(input.known.map(entry => [entry.key, entry.value]))
  const bareTarget = bareAnswerTarget(input.specs, known)
  const facts: ExtractedFact[] = []
  const seen = new Set<string>()
  for (const spec of input.specs) {
    if (seen.has(spec.key) || (spec.source !== undefined && LOOKED_UP_SOURCES.has(spec.source))) continue
    seen.add(spec.key)
    const found = extractOne(spec, analysis, known, bareTarget)
    if (found === undefined || sameValue(known.get(spec.key), found.value)) continue
    facts.push({ key: spec.key, value: found.value, confidence: found.confidence })
  }
  return sanitizeFacts(facts, input.specs)
}
