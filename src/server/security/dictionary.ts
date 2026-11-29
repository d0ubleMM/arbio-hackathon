import type { Address } from '@core/contracts'
import { matchForm, PLACEHOLDER } from './patterns'
import type { Rule } from './patterns'

/**
 * Rules built from what is known about one reservation: the unit's secrets and the guest's e-mail address,
 * phone number, name and address. All patterns expect text in the matching form of patterns.ts (matchForm),
 * where an accented letter is its base letter followed by combining marks; that is what makes "José" match
 * "Jose".
 *
 * No pattern starts or ends with an optional separator, so a replacement never eats the punctuation or
 * the spaces around what it replaces.
 */

const MARKS = '\\p{M}*'
/** Anything that is neither a letter nor a digit: spaces, dashes, dots, line breaks, zero-width characters. */
const SEPARATORS = '[^\\p{L}\\p{N}]*'
const GAP = '[^\\p{L}\\p{N}]{1,3}'
const OPTIONAL_GAP = '[^\\p{L}\\p{N}]{0,3}'
const BEFORE_WORD = '(?<![\\p{L}\\p{M}])'
const AFTER_WORD = '(?![\\p{L}\\p{M}])'
const BEFORE_TOKEN = '(?<![\\p{L}\\p{N}])'
const AFTER_TOKEN = '(?![\\p{L}\\p{N}])'
const DIAERESIS = '\u0308'

const isMark = (character: string): boolean => /\p{M}/u.test(character)
const hasLetterOrDigit = (text: string): boolean => /[\p{L}\p{N}]/u.test(text)
const letterCount = (text: string): number => (text.match(/\p{L}/gu) ?? []).length
const unique = (values: readonly string[]): string[] => [...new Set(values)]
const trimPunctuation = (word: string): string => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
const wordsOf = (text: string): string[] => matchForm(text).normalize('NFC').split(/\s+/u).map(trimPunctuation).filter((word) => word !== '')

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
}

function ruleFor(sources: readonly string[], replacement: string): Rule[] {
  if (sources.length === 0) return []
  return [{ pattern: new RegExp(sources.map((source) => `(?:${source})`).join('|'), 'giu'), replacement }]
}

// ---------------------------------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------------------------------

/** How a digit is written when a code is dictated ("vier sieben eins eins"). */
const SPOKEN_DIGITS = new Map<string, string>([
  ['0', 'null|zero|oh'],
  ['1', 'eins|one|ein'],
  ['2', 'zwei|zwo|two'],
  ['3', 'drei|three'],
  ['4', 'vier|four'],
  ['5', 'fu\\u0308?e?nf|five'],
  ['6', 'sechs|six'],
  ['7', 'sieben|seven'],
  ['8', 'acht|eight'],
  ['9', 'neun|nine'],
])

/** Shorter sequences are only replaced as a free-standing token; a code "12" must not eat every "12:30". */
const MIN_FREE_FLOATING = 4

/**
 * The letters and digits in order, with any separators allowed between them. That is what stops a code
 * from slipping through as "47 11", "4-7-1-1" or one digit per line.
 */
function sequenceSource(characters: readonly string[]): string {
  const freeFloating = characters.length >= MIN_FREE_FLOATING
  const body = characters
    .map((character) => {
      const spoken = freeFloating ? SPOKEN_DIGITS.get(character) : undefined
      return spoken === undefined ? character : `(?:${character}|${spoken})`
    })
    .join(SEPARATORS)
  return freeFloating ? `${body}${MARKS}` : `${BEFORE_TOKEN}${body}${MARKS}${AFTER_TOKEN}`
}

/** The whole value, plus every run of four or more digits in it ("DEMO-4711" is also given away by "4711"). */
function secretSequences(value: string): string[][] {
  const normalized = matchForm(value)
  const significant = [...normalized].filter(hasLetterOrDigit)
  const digitRuns = (normalized.match(/\d{4,}/g) ?? []).map((run) => [...run])
  return significant.length === 0 ? [] : [significant, ...digitRuns]
}

export function secretRules(values: readonly string[]): Rule[] {
  const present = values.filter((value) => value.trim() !== '')
  const sequences = new Map<string, string[]>()
  for (const sequence of present.flatMap(secretSequences)) sequences.set(sequence.join('').toLowerCase(), sequence)
  const longestFirst = [...sequences.values()].sort((a, b) => b.length - a.length)
  // A value without any letter or digit can only be matched literally.
  const literals = present.filter((value) => !hasLetterOrDigit(value)).map((value) => escapeRegExp(value.trim()))
  return ruleFor([...longestFirst.map(sequenceSource), ...literals], PLACEHOLDER.secret)
}

// ---------------------------------------------------------------------------------------------------
// E-mail and phone
// ---------------------------------------------------------------------------------------------------

/** Also finds the address written as "anna dot becker at example dot com". */
export function emailRules(email: string | undefined): Rule[] {
  const words = matchForm(email ?? '').split(/[^\p{L}\p{N}]+/u).filter((word) => word !== '')
  if (words.length < 2) return []
  const between = `(?:${GAP}|${OPTIONAL_GAP}(?:at|dot|punkt)${OPTIONAL_GAP})`
  return ruleFor([`${BEFORE_TOKEN}${words.join(between)}${MARKS}${AFTER_TOKEN}`], PLACEHOLDER.email)
}

const MIN_PHONE_DIGITS = 7
const MIN_NATIONAL_DIGITS = 6
const PHONE_DIGIT_WORDS = [...SPOKEN_DIGITS].map(([digit, words]) => ({
  digit,
  pattern: new RegExp(`^(?:${words})$`, 'i'),
}))
const PHONE_DIGIT_SOURCE = new RegExp(`[0-9]|${[...SPOKEN_DIGITS.values()].join('|')}`, 'gi')

/** Every supported phone spelling contains its last digits in order, including when dictated. */
function phoneSuffixPresent(suffix: string, text: string): boolean {
  const tokens = matchForm(text).match(PHONE_DIGIT_SOURCE)
  return tokens?.map((token) => PHONE_DIGIT_WORDS.find(({ pattern }) => pattern.test(token))?.digit ?? token)
    .join('').includes(suffix) === true
}

/**
 * A number stored as +4915112345678 is written as "+49 151 123 456 78", "0049 (0)151 ...", "0151/12345678"
 * or "(0151) 123-456-78". The country code is one to three digits long and is not known here, so the
 * national spellings are tried with each possible length.
 */
export function phoneRules(phone: string | undefined): Rule[] {
  const digits = (phone ?? '').replace(/\D/g, '')
  if (digits.length < MIN_PHONE_DIGITS) return []
  const separator = `(?:${SEPARATORS}|[xX])`
  const spaced = (part: string): string => [...part].join(separator)
  const trunkZero = `(?:${SEPARATORS}0)?`
  const international = [...digits]
    .map((digit, index) => (index === 0 ? digit : `${index <= 3 ? trunkZero : ''}${SEPARATORS}${digit}`))
    .join('')
  const dictated = (part: string) => [...part].map(digit => `(?:${digit}|${SPOKEN_DIGITS.get(digit)})`).join('[\\s.,-]{1,3}')
  const national = [1, 2, 3]
    .filter((countryCodeLength) => digits.length - countryCodeLength >= MIN_NATIONAL_DIGITS)
    .flatMap((countryCodeLength) => {
      const local = digits.slice(countryCodeLength)
      return [`(?:\\(?0${SEPARATORS})?${spaced(local)}`, `${BEFORE_TOKEN}${dictated('0' + local)}${AFTER_TOKEN}`, `${BEFORE_TOKEN}${dictated(local)}${AFTER_TOKEN}`]
    })
  return ruleFor([`(?:\\(?(?:\\+|00)${SEPARATORS})?${international}`, spaced(digits), dictated(digits), ...national], PLACEHOLDER.phone)
    .map((rule) => ({ ...rule, canMatch: (text) => phoneSuffixPresent(digits.slice(-MIN_NATIONAL_DIGITS), text) }))
}

// ---------------------------------------------------------------------------------------------------
// Words: names and street names in every usual spelling
// ---------------------------------------------------------------------------------------------------

interface Glyph {
  /** Lower-case letter or digit; '' for punctuation inside a word (hyphen, apostrophe, dot). */
  base: string
  /** An "e" that some spellings leave out: "Mueller" is also written "Müller" and "Muller". */
  optional: boolean
}

const LETTER_CLASSES = new Map<string, string>([
  ['a', '[aæа]'],
  ['o', '[oøœоο]'],
  ['l', '[lł]'],
  ['d', '[dđð]'],
  ['i', '[iıі]'],
  ['e', '[eе]'], ['c', '[cс]'], ['p', '[pр]'], ['x', '[xх]'], ['j', '[jј]'], ['s', '[sѕ]'],
])
/** Letters that do not decompose into a base letter and a mark. */
const TRANSLITERATED = new Map<string, string>([
  ['ß', 'ss'],
  ['æ', 'ae'],
  ['œ', 'oe'],
  ['ø', 'oe'],
  ['ł', 'l'],
  ['đ', 'd'],
  ['ð', 'd'],
  ['ı', 'i'],
])
const UMLAUT_VOWELS = 'aou'

const isUmlautVowel = (glyph: Glyph | undefined): boolean => glyph !== undefined && glyph.base !== '' && UMLAUT_VOWELS.includes(glyph.base)

/** The word in its longest spelling ("Müller" becomes m-u-e-l-l-e-r), with the letters that may be left out. */
function glyphsOf(word: string): Glyph[] {
  const glyphs: Glyph[] = []
  for (const character of matchForm(word)) {
    if (isMark(character)) {
      if (character === DIAERESIS && isUmlautVowel(glyphs.at(-1))) glyphs.push({ base: 'e', optional: true })
    } else if (!hasLetterOrDigit(character)) {
      glyphs.push({ base: '', optional: false })
    } else {
      const lower = character.toLowerCase()
      const letters = [...(TRANSLITERATED.get(lower) ?? lower)]
      letters.forEach((letter, index) => glyphs.push({ base: letter, optional: index > 0 && letter === 'e' }))
    }
  }
  // A written "ue", "oe" or "ae" inside a word may stand for an umlaut.
  return glyphs.map((glyph, index) =>
    glyph.base === 'e' && isUmlautVowel(glyphs[index - 1]) && index < glyphs.length - 1 ? { ...glyph, optional: true } : glyph,
  )
}

/** Matches a word regardless of case, accents and the usual transliterations (ü/ue/u, ß/ss, ø/oe/o). */
function wordSource(word: string): string {
  const glyphs = glyphsOf(word)
  let source = ''
  for (let index = 0; index < glyphs.length; index += 1) {
    const { base, optional } = glyphs[index]
    if (base === '') {
      source += '[^\\p{L}\\p{N}]{0,2}'
    } else if (base === 's' && glyphs[index + 1]?.base === 's') {
      source += `(?:ss|ß)${MARKS}`
      index += 1
    } else {
      const letter = `${LETTER_CLASSES.get(base) ?? base}${MARKS}`
      source += optional ? `(?:${letter})?` : letter
    }
  }
  return source
}

// ---------------------------------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------------------------------

/** Never replaced on their own: titles, articles, conjunctions. "von 10 bis 12 Uhr" has nothing to do with Mr von Berg. */
const NEVER_A_NAME = new Set([
  ...['von', 'vom', 'zum', 'zur', 'der', 'den', 'des', 'und', 'and', 'the'],
  ...['herr', 'frau', 'mrs', 'miss', 'sir', 'prof', 'dipl', 'ing', 'mag', 'familie'],
  ...['guest', 'gast', 'demo', 'test', 'user', 'kunde', 'customer'],
])
/**
 * Particles that are also given names and surnames: "Ben Fischer", "Priya Das", "Wang Bin". Inside a name
 * ("Ahmed bin Salman", "Maria dos Santos") they are particles and stay readable; at the start or the end of a
 * person's name they are that person's name and are replaced like every other part.
 */
const PARTICLES = new Set(['van', 'del', 'della', 'dos', 'das', 'bin', 'ibn', 'ben', 'ter', 'ten', 'los', 'las', 'les'])
/** Where one display name holds two people: "Anna & Ben Fischer", "anna und ben", "Fischer, Ben". */
const BETWEEN_PEOPLE = /[&+/,;]|(?<![\p{L}\p{M}])(?:und|and)(?![\p{L}\p{M}])/iu
const MIN_PART_LETTERS = 3
/** "Annas Koffer", "Anna's suitcase". */
const GENITIVE = "(?:['’]?s)?"

const byLengthDescending = (a: string, b: string): number => b.length - a.length
const isLowerCase = (word: string): boolean => word === word.toLowerCase() && word !== word.toUpperCase()
const hasBothCases = (text: string): boolean => /\p{Lu}/u.test(text) && /\p{Ll}/u.test(text)

/**
 * caseSignificant: the name is written in upper and lower case, so a particle it writes in lower case
 * ("von der Leyen") is a particle wherever it stands.
 */
function isNamePart(part: string, atEdge: boolean, caseSignificant: boolean): boolean {
  const lower = part.toLowerCase()
  if (letterCount(part) < MIN_PART_LETTERS || NEVER_A_NAME.has(lower)) return false
  if (!PARTICLES.has(lower)) return true
  return atEdge && !(caseSignificant && isLowerCase(part))
}

/** The words of one person's name that identify them, and the halves of double names. */
function partsOfPerson(person: string, caseSignificant: boolean): string[] {
  const words = wordsOf(person).filter((word) => letterCount(word) > 0 && !NEVER_A_NAME.has(word.toLowerCase()))
  return words.flatMap((word, index) => {
    const atEdge = index === 0 || index === words.length - 1
    return [word, ...word.split(/[^\p{L}\p{N}]+/u)].filter((part) => isNamePart(part, atEdge, caseSignificant))
  })
}

/** The whole name and its parts with three or more letters, including the halves of double names. */
function nameSpellings(name: string): { whole: string | undefined; parts: string[] } {
  const words = wordsOf(name).filter((word) => letterCount(word) > 0)
  if (words.length === 0) return { whole: undefined, parts: [] }
  const form = matchForm(name).normalize('NFC')
  const caseSignificant = hasBothCases(form)
  const parts = unique(form.split(BETWEEN_PEOPLE).flatMap((person) => partsOfPerson(person, caseSignificant)))
  return { whole: words.map(wordSource).join(GAP), parts: parts.map(wordSource) }
}

/**
 * Each name as a whole (so that short names like "Li Wu" are covered) and each part with three or more
 * letters. A part only counts as a whole word: "Max" is not replaced inside "maximal". Whole names come
 * first, so that "Lena Hartmann" becomes one placeholder and not two.
 */
export function nameRules(names: readonly (string | undefined)[], placeholder: string = PLACEHOLDER.guestName): Rule[] {
  const spellings = names.filter((name): name is string => typeof name === 'string').map(nameSpellings)
  const wholes = unique(spellings.flatMap(({ whole }) => (whole === undefined ? [] : [whole]))).sort(byLengthDescending)
  const parts = unique(spellings.flatMap(({ parts: each }) => each)).sort(byLengthDescending)
  const sources = unique([...wholes, ...parts])
  if (sources.length === 0) return []
  const pattern = new RegExp(`${BEFORE_WORD}(?:${sources.join('|')})${GENITIVE}${AFTER_WORD}`, 'giu')
  return [{ pattern, replacement: placeholder }]
}

/**
 * Firms keep their names: they are not personal data, and a model needs to know that "Haustechnik
 * Kowalczyk" wrote. An owner can be a company ("Lindenhof Grundbesitz GmbH"); replacing its parts would
 * also hide the property's name everywhere.
 */
const LEGAL_FORM =
  /(?<![\p{L}\p{N}])(?:gmbh|mbh|ag|kg|ohg|og|gbr|ug|se|e\.\s?v|e\.\s?g|ltd|llc|inc|corp|plc|co|s\.?a|s\.?r\.?l|b\.?v|n\.?v|kft|holding|grundbesitz|immobilien|verwaltung|hausverwaltung|properties|estates?)\.?(?![\p{L}\p{N}])/iu

export function looksLikeCompany(name: string): boolean {
  return LEGAL_FORM.test(name.normalize('NFC')) || /&/u.test(name)
}

// ---------------------------------------------------------------------------------------------------
// Address
// ---------------------------------------------------------------------------------------------------

const STREET_ENDING = /^(.*?)(stra(?:ß|ss)e|str\.?)$/iu
/** "Torstraße", "Torstrasse", "Torstr.", "Tor-Straße", "Tor Str". */
const STREET_ENDING_SOURCE = 'str(?:a(?:ß|ss)e|\\.)?'
const MIN_STREET_LETTERS = 3
const MIN_POSTAL_CODE_LENGTH = 4

const startsWithDigit = (word: string | undefined): boolean => word !== undefined && /^\p{N}/u.test(word)

function streetNameSource(words: readonly string[]): string {
  let source = ''
  words.forEach((word, index) => {
    const ending = STREET_ENDING.exec(word)
    const stem = ending === null ? word : (ending[1] ?? '')
    if (index > 0 && stem !== '') source += GAP
    source += wordSource(stem)
    // "Rosenthaler Straße" is also written as one word, so the ending attaches with or without a gap.
    if (ending !== null) source += `${source === '' ? '' : '[\\s\\-]?'}${STREET_ENDING_SOURCE}`
  })
  return source
}

/** "3/14" also matches "3 / 14", "3-14" and plain "3"; "12a" also matches "12 a" and "12". */
function houseNumberSource(words: readonly string[]): string {
  const [first, ...rest] = words.join(' ').match(/\p{N}+|\p{L}+/gu) ?? []
  if (first === undefined) return ''
  return first + rest.reduceRight((inner, component) => `(?:${OPTIONAL_GAP}${component}${inner})?`, '')
}

/** The street with or without its house number, which may stand before or after the name. */
function streetSource(street: string): string | undefined {
  const words = wordsOf(street)
  let nameStart = 0
  let nameEnd = words.length
  while (nameStart < nameEnd && startsWithDigit(words[nameStart])) nameStart += 1
  while (nameEnd > nameStart && startsWithDigit(words[nameEnd - 1])) nameEnd -= 1
  const nameWords = words.slice(nameStart, nameEnd)
  if (letterCount(nameWords.join('')) < MIN_STREET_LETTERS) return undefined
  const leading = houseNumberSource(words.slice(0, nameStart))
  const trailing = houseNumberSource(words.slice(nameEnd))
  const before = leading === '' ? '' : `(?:${leading}${GAP})?`
  const after = trailing === '' ? '' : `(?:${OPTIONAL_GAP}(?:nr\\.?\\s?)?${trailing}${AFTER_TOKEN})?`
  return `${BEFORE_WORD}${before}${streetNameSource(nameWords)}${AFTER_WORD}${after}`
}

/** The postal code, with the city if it follows directly. The city on its own stays readable. */
function localitySource(postalCode: string, city: string): string | undefined {
  const code = postalCode.trim()
  if (code.length < MIN_POSTAL_CODE_LENGTH || !/^[\p{L}\p{N}][\p{L}\p{N} \-]*$/u.test(code)) return undefined
  const codeSource = [...code].map((character) => (hasLetterOrDigit(character) ? character : '[\\s\\-]?')).join('')
  const cityWords = wordsOf(city)
  const citySource = cityWords.length === 0 ? '' : `(?:${GAP}${cityWords.map(wordSource).join(GAP)}${AFTER_WORD})?`
  return `${BEFORE_TOKEN}${codeSource}${AFTER_TOKEN}${citySource}`
}

export function addressRules(address: Address | undefined): Rule[] {
  if (address === undefined) return []
  const street = streetSource(address.street)
  const locality = localitySource(address.postalCode, address.city)
  const sources: string[] = []
  if (street !== undefined) sources.push(locality === undefined ? street : `${street}(?:[^\\p{L}\\p{N}]{1,4}${locality})?`)
  if (locality !== undefined) sources.push(locality)
  return ruleFor(sources, PLACEHOLDER.address)
}
