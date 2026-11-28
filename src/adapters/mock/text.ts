/**
 * Text helpers shared by the keyword mocks: folding, tokens with clause and sentence numbers, and the
 * prefix rule that stands in for stemming. None of this is language-model quality on purpose; it only has
 * to make the system behave plausibly and deterministically without an API key.
 */

const UMLAUTS = new Map<string, string>([
  ['ä', 'ae'],
  ['ö', 'oe'],
  ['ü', 'ue'],
  ['ß', 'ss'],
])
const COMBINING_MARKS = /[̀-ͯ]/g

function foldChar(char: string): string {
  let out = ''
  for (const unit of char.toLowerCase()) {
    out += UMLAUTS.get(unit) ?? unit.normalize('NFKD').replace(COMBINING_MARKS, '')
  }
  return out
}

/** Lower case, German umlauts spelled out (ä -> ae, ß -> ss), other diacritics removed. */
export function fold(text: string): string {
  let out = ''
  for (const char of text.normalize('NFC')) out += foldChar(char)
  return out
}

export interface Folded {
  /** NFC form of the input. All offsets refer to this string. */
  original: string
  /** The folded text that patterns are matched against. */
  text: string
  /** map[i] is the offset in original of the character that produced text[i]; one extra entry marks the end. */
  map: number[]
}

/** Folds a text and remembers where every folded character came from, so that matches can be cut out of the original. */
export function foldWithMap(input: string): Folded {
  const original = input.normalize('NFC')
  const map: number[] = []
  let text = ''
  let offset = 0
  for (const char of original) {
    const piece = foldChar(char)
    for (let i = 0; i < piece.length; i++) map.push(offset)
    text += piece
    offset += char.length
  }
  map.push(offset)
  return { original, text, map }
}

/** The part of the original text that corresponds to folded.text.slice(from, to). */
export function originalSlice(folded: Folded, from: number, to: number): string {
  const clamp = (value: number) => Math.max(0, Math.min(value, folded.text.length))
  return folded.original.slice(folded.map[clamp(from)], folded.map[clamp(to)])
}

export interface Token {
  /** Surface form as written. */
  raw: string
  /** Folded form without inner hyphens and apostrophes ("doesn't" -> "doesnt", "Wi-Fi" -> "wifi"). */
  norm: string
  index: number
  /** Tokens between two clause breaks (punctuation or a conjunction) share a clause number. */
  clause: number
  /** Tokens between two sentence ends share a sentence number. */
  sentence: number
  /** Offsets into the NFC original. */
  start: number
  end: number
}

const WORD = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu
const INNER_MARKS = /['’-]/g
/** Hyphenated spellings that are one word for our purposes. Every other hyphenated compound is split. */
const JOINED_WORDS = new Set(['wifi', 'checkin', 'checkout', 'email'])
/** A full stop only ends a sentence when a space follows, so "F.28" and "z.B." stay inside it. */
const SENTENCE_END = /[!?\n]|\.\s/
const CLAUSE_BREAK = /[,;:()–—]|\s-\s/
const CLAUSE_STARTERS = new Set([
  'und', 'aber', 'sondern', 'jedoch', 'obwohl', 'weil', 'denn', 'dass', 'wobei', 'trotzdem', 'waehrend',
  'and', 'but', 'although', 'though', 'because', 'however', 'while', 'whereas',
])

interface RawWord {
  raw: string
  start: number
  end: number
}

function splitWord(raw: string, start: number): RawWord[] {
  const joined = fold(raw).replace(INNER_MARKS, '')
  if (!raw.includes('-') || JOINED_WORDS.has(joined)) return [{ raw, start, end: start + raw.length }]
  const parts: RawWord[] = []
  let offset = start
  for (const part of raw.split('-')) {
    if (part.length > 0) parts.push({ raw: part, start: offset, end: offset + part.length })
    offset += part.length + 1
  }
  return parts
}

function rawWords(original: string): RawWord[] {
  const words: RawWord[] = []
  for (const match of original.matchAll(WORD)) words.push(...splitWord(match[0], match.index))
  return words
}

export function tokenize(input: string): Token[] {
  const original = input.normalize('NFC')
  const tokens: Token[] = []
  let clause = 0
  let sentence = 0
  let previousEnd = 0
  for (const word of rawWords(original)) {
    const norm = fold(word.raw).replace(INNER_MARKS, '')
    if (norm.length === 0) continue
    const gap = original.slice(previousEnd, word.start)
    if (tokens.length > 0) {
      if (SENTENCE_END.test(gap)) {
        sentence += 1
        clause += 1
      } else if (CLAUSE_BREAK.test(gap) || CLAUSE_STARTERS.has(norm)) {
        clause += 1
      }
    }
    tokens.push({ raw: word.raw, norm, index: tokens.length, clause, sentence, start: word.start, end: word.end })
    previousEnd = word.end
  }
  return tokens
}

export function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length)
  let length = 0
  while (length < limit && a[length] === b[length]) length += 1
  return length
}

/**
 * Stemming by prefix: two words count as the same word when one starts with the other ("Schlüssel" ~
 * "Schlüsselbox", "dirt" ~ "dirty"). Words of six letters and more may also differ in their ending
 * ("tropft" ~ "tropfen", "funktioniert" ~ "funktionieren"). Three-letter words only match themselves and
 * their plural in -s, so that "hot" is not "hotel".
 */
export function stemMatch(a: string, b: string): boolean {
  if (a === b) return true
  const short = a.length <= b.length ? a : b
  const long = a.length <= b.length ? b : a
  if (short.length < 3) return false
  if (short.length === 3) return long === `${short}s`
  const needed = short.length <= 5 ? short.length : Math.max(5, short.length - 2)
  return commonPrefixLength(short, long) >= needed
}

/** Words that carry no topic. Folded forms. */
export const STOPWORDS = new Set([
  // German
  'aber', 'als', 'also', 'am', 'an', 'auch', 'auf', 'aus', 'ausserdem', 'bei', 'beim', 'bekomme', 'bekommen', 'bereits',
  'bin', 'bis', 'bisschen', 'bist', 'bitte', 'brauche', 'brauchen', 'braucht', 'bzw', 'ca', 'circa', 'da', 'dabei',
  'dadurch', 'dafuer', 'damit', 'danach', 'dank', 'danke', 'dann', 'das', 'dass', 'dein', 'deine', 'dem', 'den', 'denn',
  'der', 'des', 'dich', 'die', 'dies', 'diese', 'diesem', 'diesen', 'dieser', 'dieses', 'dir', 'doch', 'dort', 'du',
  'durch', 'eben', 'echt', 'eigentlich', 'ein', 'eine', 'einem', 'einen', 'einer', 'eines', 'einfach', 'einmal', 'er',
  'erst', 'erstmal', 'es', 'etc', 'etwas', 'euch', 'euer', 'eure', 'frage', 'fuer', 'gab', 'gar', 'gegen', 'gehen',
  'gekommen', 'gemacht', 'gerade', 'gern', 'gerne', 'gesagt', 'gesehen', 'gestern', 'gibt', 'grad', 'gruesse', 'gruss',
  'gute', 'guten', 'hab', 'habe', 'haben', 'haette', 'haetten', 'hallo', 'halt', 'hast', 'hat', 'hatte', 'hatten',
  'heute', 'hier', 'hin', 'ich', 'ihm', 'ihn', 'ihnen', 'ihr', 'ihre', 'ihrem', 'ihren', 'ihrer', 'im', 'immer', 'in',
  'ins', 'irgendwas', 'irgendwie', 'ist', 'ja', 'jemand', 'jemanden', 'jetzt', 'kann', 'kannst', 'koennen', 'koennte',
  'koennten', 'komme', 'kommen', 'kommt', 'konnte', 'laesst', 'lassen', 'leider', 'liebe', 'lieber', 'liebes', 'liegen',
  'liegt', 'machen', 'macht', 'mal', 'man', 'mehr', 'mein', 'meine', 'meinem', 'meinen', 'meiner', 'mfg', 'mich', 'mir',
  'mit', 'moechte', 'moechten', 'morgen', 'muessen', 'muss', 'musste', 'nach', 'nachdem', 'nein', 'noch', 'nr', 'nun',
  'nur', 'ob', 'oben', 'oder', 'sagen', 'schauen', 'schon', 'sehen', 'sehr', 'sei', 'seid', 'sein', 'seine', 'seit',
  'seitdem', 'selbst', 'sich', 'sie', 'sind', 'so', 'sodass', 'sofort', 'soll', 'sollen', 'sollte', 'sondern', 'sonst',
  'sowie', 'stehen', 'steht', 'team', 'total', 'tun', 'ueber', 'um', 'und', 'uns', 'unser', 'unsere', 'unserem',
  'unserer', 'unten', 'unter', 'usw', 'viel', 'vielen', 'vielleicht', 'vom', 'von', 'vor', 'vorhin', 'waehrend', 'waere',
  'wann', 'war', 'waren', 'warum', 'was', 'weil', 'weiss', 'wenig', 'wenn', 'wer', 'werde', 'werden', 'wie', 'wieso',
  'will', 'wir', 'wird', 'wirklich', 'wissen', 'wo', 'wollen', 'wollte', 'worden', 'wuerde', 'wuerden', 'wurde',
  'wurden', 'zeit', 'ziemlich', 'zu', 'zuerst', 'zum', 'zur', 'zwar', 'zwischen',
  // English
  'a', 'about', 'actually', 'after', 'already', 'also', 'always', 'am', 'an', 'and', 'any', 'anyone', 'anything', 'are',
  'as', 'at', 'be', 'because', 'been', 'before', 'being', 'best', 'bit', 'but', 'by', 'came', 'can', 'cheers', 'come',
  'coming', 'could', 'dear', 'did', 'do', 'does', 'doing', 'during', 'each', 'even', 'ever', 'for', 'from', 'get', 'gets',
  'getting', 'give', 'go', 'going', 'got', 'had', 'has', 'have', 'having', 'he', 'hello', 'her', 'hey', 'hi', 'him',
  'his', 'hope', 'how', 'however', 'i', 'if', 'im', 'in', 'into', 'is', 'it', 'its', 'ive', 'kind', 'know', 'like',
  'little', 'look', 'looking', 'looks', 'lot', 'made', 'make', 'makes', 'may', 'maybe', 'me', 'might', 'more', 'most',
  'much', 'must', 'my', 'need', 'needed', 'needs', 'now', 'of', 'on', 'once', 'or', 'other', 'our', 'out', 'over',
  'please', 'quite', 'really', 'regards', 'said', 'same', 'say', 'see', 'seem', 'seems', 'seen', 'she', 'should',
  'since', 'sincerely', 'so', 'some', 'somehow', 'someone', 'something', 'sort', 'such', 'take', 'tell', 'than', 'thank',
  'thanks', 'that', 'thats', 'the', 'their', 'them', 'then', 'there', 'theres', 'these', 'they', 'thing', 'things',
  'think', 'this', 'those', 'through', 'time', 'to', 'today', 'told', 'tomorrow', 'tonight', 'too', 'took', 'tried',
  'try', 'trying', 'under', 'until', 'up', 'upon', 'us', 'use', 'used', 'using', 'very', 'want', 'wanted', 'wants',
  'was', 'way', 'we', 'well', 'went', 'were', 'weve', 'what', 'when', 'where', 'which', 'while', 'who', 'why', 'will',
  'with', 'would', 'yesterday', 'yet', 'you', 'your', 'youre',
  // Number words
  'zwei', 'drei', 'vier', 'fuenf', 'sechs', 'sieben', 'acht', 'neun', 'zehn', 'elf', 'zwoelf', 'eins',
  'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
])

/** Words that deny what stands next to them, including "it stopped". Folded forms. */
export const NEGATORS = new Set([
  'nicht', 'nichts', 'kein', 'keine', 'keinen', 'keinem', 'keiner', 'keins', 'keinerlei', 'nie', 'niemals', 'nimmer',
  'ohne', 'weder', 'aufgehoert', 'gestoppt',
  'not', 'no', 'never', 'without', 'cannot', 'cant', 'dont', 'doesnt', 'didnt', 'isnt', 'arent', 'wasnt', 'werent',
  'wont', 'couldnt', 'wouldnt', 'shouldnt', 'hasnt', 'havent', 'hadnt', 'aint', 'neither', 'nor', 'stopped',
])

const GERMAN_MARKERS = new Set([
  'der', 'die', 'das', 'und', 'ist', 'nicht', 'ich', 'wir', 'ein', 'eine', 'kein', 'keine', 'im', 'mit', 'auf', 'zu',
  'es', 'den', 'dem', 'sie', 'hat', 'haben', 'bitte', 'danke', 'hallo', 'wohnung', 'geht', 'noch', 'nur', 'auch',
  'von', 'fuer', 'bei', 'wie', 'aber', 'sind', 'war', 'nach', 'um', 'uhr', 'morgen', 'heute', 'ja', 'nein', 'komme',
])
const ENGLISH_MARKERS = new Set([
  'the', 'is', 'and', 'not', 'i', 'we', 'a', 'an', 'in', 'on', 'with', 'it', 'my', 'our', 'have', 'has', 'please',
  'thanks', 'hello', 'apartment', 'there', 'this', 'that', 'are', 'was', 'for', 'of', 'to', 'at', 'but', 'no', 'yes',
  'will', 'be', 'tomorrow', 'today', 'can', 'do', 'does',
])

export type TextLanguage = 'de' | 'en'

/** Positive when German function words outnumber English ones, negative the other way round. */
export function functionWordBalance(tokens: Token[]): number {
  let balance = 0
  for (const token of tokens) {
    if (GERMAN_MARKERS.has(token.norm)) balance += 1
    if (ENGLISH_MARKERS.has(token.norm)) balance -= 1
  }
  return balance
}

export function languageOf(tag: string | undefined): TextLanguage {
  return tag !== undefined && tag.toLowerCase().startsWith('de') ? 'de' : 'en'
}

/** Collapses whitespace and cuts at a word boundary. */
export function condense(text: string, maxLength: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= maxLength) return flat
  const cut = flat.slice(0, maxLength - 1)
  const lastSpace = cut.lastIndexOf(' ')
  return `${(lastSpace > maxLength / 2 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

export function round(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}
