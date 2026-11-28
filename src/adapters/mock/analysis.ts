import { conceptsOfWord, kindOf, languageEvidence, oppositeOf, phraseHits, type ConceptKind, type PhraseHit } from './lexicon'
import { functionWordBalance, languageOf, NEGATORS, STOPWORDS, stemMatch, tokenize, type TextLanguage, type Token } from './text'

/** A lexicon concept kind, or 'word' for a content word the lexicon does not know. */
export type MentionKind = ConceptKind | 'word'

export interface Mention {
  /** 'c:<concept>' for a lexicon concept, 'w:<word>' for any other content word. */
  key: string
  kind: MentionKind
  /** Index of the first and of the last token. */
  start: number
  end: number
  clause: number
  sentence: number
  /** A negation stands close enough to deny it ("tropft nicht mehr", "no hot water"). */
  negated: boolean
}

/** What the keyword mocks know about a text: its tokens and what they mention. */
export interface Analysis {
  original: string
  language: TextLanguage
  tokens: Token[]
  mentions: Mention[]
}

const UMLAUT = /[äöüß]/i
const DIGITS_ONLY = /^\d+$/

function detectLanguage(tokens: Token[], hint?: string): TextLanguage {
  const balance = functionWordBalance(tokens)
  if (balance !== 0) return balance > 0 ? 'de' : 'en'
  const spelled = languageEvidence(tokens.map(token => token.norm))
  const german = spelled.de + tokens.filter(token => UMLAUT.test(token.raw)).length
  if (german !== spelled.en) return german > spelled.en ? 'de' : 'en'
  return languageOf(hint)
}

/**
 * Things are only denied by a negation right in front of them ("kein Wasser", "not the kitchen"); states
 * also by one that follows ("funktioniert nicht", "tropft nicht mehr"). Never across a clause break.
 */
function isNegated(tokens: Token[], negators: number[], start: number, end: number, kind: MentionKind): boolean {
  const stateLike = kind === 'state' || kind === 'modifier' || kind === 'word'
  const before = stateLike ? 3 : 2
  const after = stateLike ? 3 : 0
  const clause = tokens[start].clause
  return negators.some(at => {
    if (tokens[at].clause !== clause) return false
    return (at < start && start - at <= before) || (at > end && at - end <= after)
  })
}

function isContentWord(token: Token): boolean {
  return token.norm.length >= 3 && !DIGITS_ONLY.test(token.norm) && !STOPWORDS.has(token.norm) && !NEGATORS.has(token.norm)
}

function coveredByPhrase(index: number, phrases: PhraseHit[]): boolean {
  return phrases.some(phrase => index >= phrase.start && index <= phrase.end)
}

function buildMentions(tokens: Token[], language: TextLanguage): Mention[] {
  const negators = tokens.filter(token => NEGATORS.has(token.norm)).map(token => token.index)
  const phrases = phraseHits(tokens.map(token => token.norm), language)
  const mentions: Mention[] = []
  const add = (key: string, kind: MentionKind, start: number, end: number) => {
    const first = tokens[start]
    mentions.push({ key, kind, start, end, clause: first.clause, sentence: first.sentence, negated: isNegated(tokens, negators, start, end, kind) })
  }
  for (const phrase of phrases) add(`c:${phrase.concept}`, kindOf(phrase.concept), phrase.start, phrase.end)
  for (const token of tokens) {
    if (coveredByPhrase(token.index, phrases)) continue
    const concepts = conceptsOfWord(token.norm, language)
    for (const concept of concepts) add(`c:${concept}`, kindOf(concept), token.index, token.index)
    if (concepts.length === 0 && isContentWord(token)) add(`w:${token.norm}`, 'word', token.index, token.index)
  }
  return mentions.sort((a, b) => a.start - b.start)
}

const cache = new Map<string, Analysis>()
const CACHE_LIMIT = 500

/** Tokenises a text and finds what it mentions. Results are cached and must be treated as read-only. */
export function analyze(text: string, languageHint?: string): Analysis {
  const cacheKey = `${languageHint ?? ''}\u0000${text}`
  const cached = cache.get(cacheKey)
  if (cached !== undefined) return cached
  const tokens = tokenize(text)
  const language = detectLanguage(tokens, languageHint)
  const analysis: Analysis = { original: text.normalize('NFC'), language, tokens, mentions: buildMentions(tokens, language) }
  if (cache.size >= CACHE_LIMIT) cache.clear()
  cache.set(cacheKey, analysis)
  return analysis
}

/** Two keys name the same thing: the same concept, or two unknown words that agree by the prefix rule. */
export function sameKey(a: string, b: string): boolean {
  if (a === b) return true
  return a.startsWith('w:') && b.startsWith('w:') && stemMatch(a.slice(2), b.slice(2))
}

function oppositeKey(key: string): string | undefined {
  if (!key.startsWith('c:')) return undefined
  const opposite = oppositeOf(key.slice(2))
  return opposite === undefined ? undefined : `c:${opposite}`
}

export interface Evidence {
  /** The text says something about the key. */
  present: boolean
  /** What the text says last: true = it holds, false = it is denied (by a negation or by its opposite). */
  affirmed: boolean
  /** Token index of the mention that decided it, -1 if absent. */
  at: number
}

/** What a text says about one key. "kalt" counts as a denial of "hot", "nicht kalt" as its affirmation. */
export function evidenceOf(analysis: Analysis, key: string): Evidence {
  const opposite = oppositeKey(key)
  let evidence: Evidence = { present: false, affirmed: false, at: -1 }
  for (const mention of analysis.mentions) {
    let affirmed: boolean
    if (sameKey(mention.key, key)) affirmed = !mention.negated
    else if (opposite !== undefined && mention.key === opposite) affirmed = mention.negated
    else continue
    if (mention.start >= evidence.at) evidence = { present: true, affirmed, at: mention.start }
  }
  return evidence
}

/** The distinct keys of a text, in order of first mention. */
export function keysOf(analysis: Analysis): { key: string; kind: MentionKind }[] {
  const seen = new Set<string>()
  const keys: { key: string; kind: MentionKind }[] = []
  for (const mention of analysis.mentions) {
    if (seen.has(mention.key)) continue
    seen.add(mention.key)
    keys.push({ key: mention.key, kind: mention.kind })
  }
  return keys
}

/** The original text of one sentence. */
export function sentenceText(analysis: Analysis, sentence: number): string {
  const tokens = analysis.tokens.filter(token => token.sentence === sentence)
  if (tokens.length === 0) return ''
  return analysis.original.slice(tokens[0].start, tokens[tokens.length - 1].end)
}
