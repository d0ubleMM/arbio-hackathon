/**
 * Pattern rules shared by the redactor and the logger.
 *
 * A rule replaces what its pattern finds with a placeholder such as [PHONE]. Two properties make the
 * result safe to run twice: rules never look inside a placeholder that is already in the text, and
 * applyRules repeats all rules until a whole pass changes nothing. Redacting a redacted text therefore
 * returns it unchanged.
 */

export const PLACEHOLDER = {
  guestName: '[GUEST_NAME]',
  /** Colleagues, cleaners and owners: people whose names must not reach a model either. */
  staffName: '[STAFF_NAME]',
  cleanerName: '[CLEANER_NAME]',
  ownerName: '[OWNER_NAME]',
  phone: '[PHONE]',
  email: '[EMAIL]',
  address: '[ADDRESS]',
  secret: '[SECRET]',
  iban: '[IBAN]',
  card: '[CARD]',
  code: '[CODE]',
  number: '[NUMBER]',
  token: '[TOKEN]',
} as const

export interface Rule {
  /** Global and unicode. Must never match the empty string. */
  pattern: RegExp
  /**
   * A replacement string (a placeholder, optionally after "$1" to keep a leading group), or a function
   * that returns either a placeholder or the match itself to leave it alone.
   */
  replacement: string | ((match: string) => string)
  /** true: dates, amounts of money and UUIDs are left alone by this rule. */
  shielded?: boolean
  /** A cheap necessary condition used before expensive directory patterns. */
  canMatch?: (text: string) => boolean
}

// ---------------------------------------------------------------------------------------------------
// The form in which everything is matched
// ---------------------------------------------------------------------------------------------------

/** Decimal digits of every script other than 0-9: Arabic-Indic, Devanagari, ... (full-width ones go with NFKD). */
const FOREIGN_DIGIT = /[^\P{Nd}0-9]/gu
const HAS_FOREIGN_DIGIT = /[^\P{Nd}0-9]/u
const LAST_CODE_POINT_WITH_DIGITS = 0x1ffff
let digitTable: Map<string, string> | undefined

/**
 * Unicode lists decimal digits in runs of ten, from zero to nine, so counting along each run gives the value.
 * Built on first need (a few milliseconds) and kept.
 */
function digitValues(): Map<string, string> {
  if (digitTable !== undefined) return digitTable
  const table = new Map<string, string>()
  const isDigit = /^\p{Nd}$/u
  let previous = -2
  let value = 0
  for (let codePoint = 0x80; codePoint <= LAST_CODE_POINT_WITH_DIGITS; codePoint += 1) {
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue
    const character = String.fromCodePoint(codePoint)
    if (!isDigit.test(character)) continue
    value = codePoint === previous + 1 && value < 9 ? value + 1 : 0
    table.set(character, String(value))
    previous = codePoint
  }
  digitTable = table
  return table
}

/**
 * The form in which all rules match: compatibility-decomposed (NFKD), so that "４８２９１３" and "ＪＯＥＲＧ"
 * are plain digits and letters and "é" is "e" followed by a combining mark; without invisible format
 * characters (zero-width space, soft hyphen), which would otherwise split a name or a code; and with the
 * digits of every script written as 0-9. Redacted text leaves in this form, composed again (NFC).
 */
export function matchForm(text: string): string {
  const decomposed = text.normalize('NFKD').replace(/\p{Cf}/gu, '')
  if (!HAS_FOREIGN_DIGIT.test(decomposed)) return decomposed
  const table = digitValues()
  return decomposed.replace(FOREIGN_DIGIT, (digit) => table.get(digit) ?? digit)
}

const LETTER_OR_DIGIT = '\\p{L}\\p{N}'
const BEFORE_TOKEN = `(?<![${LETTER_OR_DIGIT}])`
const AFTER_TOKEN = `(?![${LETTER_OR_DIGIT}])`

// ---------------------------------------------------------------------------------------------------
// Shields: digits that are clearly not contact data or codes
// ---------------------------------------------------------------------------------------------------

const DAY = '(?:0?[1-9]|[12]\\d|3[01])'
const MONTH = '(?:0?[1-9]|1[0-2])'
const YEAR = '(?:19|20)\\d{2}'
const CLOCK = '(?:[01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d(?:[.,]\\d{1,9})?)?'
// Text is matched in decomposed form (see matchForm), so "ä" is "a" followed by the combining diaeresis U+0308.
const MONTH_NAME =
  '(?:jan(?:uary?|uar)?|feb(?:ruary?|ruar)?|ma\\u0308?e?rz|mar(?:ch)?|apr(?:il)?|ma[iy]|jun[ei]?|jul[iy]?|aug(?:ust)?|sep(?:t(?:ember)?)?|o[ck]t(?:ober)?|nov(?:ember)?|de[cz](?:ember)?)'
const AMOUNT = '(?:\\d{1,3}(?:[.,]\\d{3}){1,2}|\\d{1,7})(?:[.,]\\d{1,2})?'
const CURRENCY = '(?:€|eur(?:os?)?|\\$|usd|£|gbp|chf)'
const HEX = '[0-9a-f]'
const NO_MORE_DIGITS = '(?![\\s.\\-/]{0,2}\\d)'

/**
 * A craftsman's "30.11.2026" or "1.250 EUR" must reach the model: appointments and cost estimates are read
 * from exactly these. A shield never hides anything that is known about a reservation, because the rules
 * built from the directory ignore shields.
 */
const SHIELDS = [
  // 28.11.2026, 28.11.26, 28.11.
  `(?<![\\d.])${DAY}\\.${MONTH}\\.(?:${YEAR}|\\d{2})?(?![.\\-/]?\\d)`,
  // 2026-11-28 and ISO timestamps
  `(?<![\\d.\\-/])${YEAR}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])(?:[T ]${CLOCK}(?:Z|[+\\-]\\d{2}:?\\d{2})?)?(?![.\\-/]?\\d)`,
  // 28/11/2026, 11/28/26
  `(?<![\\d/])${DAY}/${DAY}/(?:${YEAR}|\\d{2})(?!/?\\d)`,
  // 28-11-2026
  `(?<![\\d\\-])${DAY}-${MONTH}-${YEAR}(?!-?\\d)`,
  // November 2026, Nov 28, 2026
  `(?<![\\p{L}\\p{M}])${MONTH_NAME}\\.?,?\\s{1,2}(?:\\d{1,2}(?:st|nd|rd|th)?\\.?,?\\s{1,2})?${YEAR}(?!\\d)`,
  // 10/2026, 11.2026; never followed by more digits, which would make it the start of "01/2025 678 90"
  `(?<![\\d./\\-])${MONTH}[./]${YEAR}${NO_MORE_DIGITS}`,
  // "Bj. 2009", "Baujahr 2009", "im Jahr 2026", "since 2019": a craftsman needs the age of an appliance
  `(?<![\\p{L}\\p{M}])(?:baujahr|bj|jahrgang|jahr|year|built|since|seit)\\.?\\s{1,2}${YEAR}${NO_MORE_DIGITS}`,
  // 1.250,00 EUR and EUR 1250
  `(?<![\\d.,])${AMOUNT}\\s?${CURRENCY}${AFTER_TOKEN}`,
  `${BEFORE_TOKEN}${CURRENCY}\\s?${AMOUNT}(?!\\d|[.,]\\d)`,
  // "Fehlercode 1234", "error 404": what a display shows is not an access code, and a craftsman needs it
  `(?<![\\p{L}\\p{M}])(?:fehler|error|fault|sto\\u0308?e?rungs?)(?:[\\s\\-]?(?:code|meldung|nummer|number))?[\\s:#]{0,3}\\d{1,8}${AFTER_TOKEN}`,
  // UUIDs (ids in log lines)
  `${BEFORE_TOKEN}${HEX}{8}-${HEX}{4}-${HEX}{4}-${HEX}{4}-${HEX}{12}${AFTER_TOKEN}`,
]

const PLACEHOLDER_SOURCE = `\\[(?:${Object.values(PLACEHOLDER)
  .map((placeholder) => placeholder.slice(1, -1))
  .join('|')})\\]`

const PLACEHOLDERS_ONLY = new RegExp(PLACEHOLDER_SOURCE, 'gu')
const PLACEHOLDERS_AND_SHIELDS = new RegExp([PLACEHOLDER_SOURCE, ...SHIELDS].join('|'), 'giu')

// ---------------------------------------------------------------------------------------------------
// Applying rules
// ---------------------------------------------------------------------------------------------------

function replaceIn(segment: string, rule: Rule): string {
  if (segment === '') return segment
  const { pattern, replacement } = rule
  // Two identical calls: String.replace has one overload for a string and one for a function.
  return typeof replacement === 'string' ? segment.replace(pattern, replacement) : segment.replace(pattern, replacement)
}

/** Applies the rule to everything between the protected spans (placeholders, and shields for shielded rules). */
function applyRule(text: string, rule: Rule): string {
  if (rule.canMatch?.(text) === false) return text
  const protectedSpans = rule.shielded === true ? PLACEHOLDERS_AND_SHIELDS : PLACEHOLDERS_ONLY
  let result = ''
  let last = 0
  for (const match of text.matchAll(protectedSpans)) {
    result += replaceIn(text.slice(last, match.index), rule) + match[0]
    last = match.index + match[0].length
  }
  return result + replaceIn(text.slice(last), rule)
}

/**
 * Every pass that changes the text turns unprotected characters into a placeholder, so the loop ends after
 * a few passes. The bound only guards against a rule added later that breaks this.
 */
const MAX_PASSES = 12

/** Applies the rules in order, again and again, until a pass changes nothing. */
export function applyRules(text: string, rules: readonly Rule[]): string {
  let current = text
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const next = rules.reduce(applyRule, current)
    if (next === current) break
    current = next
  }
  return current
}

// ---------------------------------------------------------------------------------------------------
// E-mail addresses
// ---------------------------------------------------------------------------------------------------

const LOCAL_CHAR = '[\\p{L}\\p{N}\\p{M}._%+\\-]'
const DOMAIN = '(?:[\\p{L}\\p{N}\\p{M}\\-]+\\.)+[\\p{L}\\p{M}]{2,}'

// A dictated address must explicitly name both the at sign and a domain separator.
const MAIL_WORD = '[\\p{L}\\p{M}\\p{N}_+-]{1,64}'
const SPOKEN_DOT = '\\s{1,3}(?:dot|punkt)\\s{1,3}'
// A dictated time in ordinary scheduling speech shares the shape of a spoken email.
const SPOKEN_APPOINTMENT = /^(?:meet|arrive|back|start|finish|leave|call) at (?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve) dot (?:zero|oh|ten|fifteen|twenty|thirty|forty|fifty)/iu
const SPOKEN_EMAIL = new RegExp(`${BEFORE_TOKEN}${MAIL_WORD}(?:${SPOKEN_DOT}${MAIL_WORD}){0,5}\\s{1,3}(?:at|a\\u0308t|klammeraffe)\\s{1,3}${MAIL_WORD}(?:${SPOKEN_DOT}${MAIL_WORD}){1,5}${AFTER_TOKEN}`, 'giu')

// The look-behind lets a match start only at the beginning of a run, which keeps the scan linear.
export const EMAIL_RULES: readonly Rule[] = [
  { pattern: SPOKEN_EMAIL, replacement: match => SPOKEN_APPOINTMENT.test(match) ? match : PLACEHOLDER.email },
  { pattern: new RegExp(`(?<!${LOCAL_CHAR})${LOCAL_CHAR}+@${DOMAIN}`, 'giu'), replacement: PLACEHOLDER.email },
  // "name (at) example.com"
  {
    pattern: new RegExp(`(?<!${LOCAL_CHAR})${LOCAL_CHAR}+\\s{0,2}[(\\[{]\\s?at\\s?[)\\]}]\\s{0,2}${DOMAIN}`, 'giu'),
    replacement: PLACEHOLDER.email,
  },
]

// ---------------------------------------------------------------------------------------------------
// Tokens and other bearer credentials
// ---------------------------------------------------------------------------------------------------

const BASE64URL = '[A-Za-z0-9_\\-]'
const HEX_ONLY = /^(?:[0-9a-f]+|[0-9A-F]+)$/

/** Random-looking: hex with digits and letters, or digits with upper and lower case. Excludes words and ids. */
function looksRandom(run: string): boolean {
  const hasDigit = /\d/.test(run)
  const hasLower = /[a-z]/.test(run)
  const hasUpper = /[A-Z]/.test(run)
  if (HEX_ONLY.test(run)) return hasDigit && (hasLower || hasUpper)
  return hasDigit && hasLower && hasUpper
}

const TOKEN_RULES: readonly Rule[] = [
  { pattern: new RegExp(`eyJ${BASE64URL}{8,}\\.${BASE64URL}{8,}\\.${BASE64URL}{8,}`, 'gu'), replacement: PLACEHOLDER.token },
  {
    pattern: new RegExp(`(?<!${BASE64URL})${BASE64URL}{32,}(?!${BASE64URL})`, 'gu'),
    replacement: (match) => (looksRandom(match) ? PLACEHOLDER.token : match),
  },
]

/** Where credentials typically sit in a log line: authorization headers, query strings, guest link paths. */
const LOG_TOKEN_RULES: readonly Rule[] = [
  { pattern: /(\bbearer\s+)[A-Za-z0-9._~+/=\-]{8,}/giu, replacement: `$1${PLACEHOLDER.token}` },
  {
    pattern: /((?<![A-Za-z0-9])(?:sig|signature|token|access_token|api_?key|key|secret|password|passcode|code)=)[^&\s"'<>]+/giu,
    replacement: `$1${PLACEHOLDER.token}`,
  },
  { pattern: new RegExp(`(/g/)${BASE64URL}{16,}`, 'gu'), replacement: `$1${PLACEHOLDER.token}` },
]

// ---------------------------------------------------------------------------------------------------
// Bank and card numbers
// ---------------------------------------------------------------------------------------------------

// Only the bank code right after the check digits may consist of letters alone, and only in upper case.
// Otherwise the four-letter words that follow an IBAN in a sentence would be swallowed with it.
const IBAN_GROUP = '(?:[A-Z0-9]{4}|(?=[A-Za-z0-9]{0,3}\\d)[A-Za-z0-9]{4})'
const IBAN_TAIL = '(?:[A-Z0-9]{1,3}|(?=[A-Za-z0-9]{0,2}\\d)[A-Za-z0-9]{1,3})'
const IBAN_SHAPE = new RegExp(
  `${BEFORE_TOKEN}[A-Za-z]{2}\\d{2}(?:[ \\u00A0\\-]?${IBAN_GROUP}){2,7}(?:[ \\u00A0\\-]?${IBAN_TAIL})?${AFTER_TOKEN}`,
  'gu',
)

function ibanOrSelf(match: string): string {
  const compact = match.replace(/[^A-Za-z0-9]/g, '')
  const digits = compact.replace(/\D/g, '').length
  return compact.length >= 15 && compact.length <= 34 && digits >= 8 ? PLACEHOLDER.iban : match
}

function passesLuhn(digits: string): boolean {
  let sum = 0
  for (let index = 0; index < digits.length; index += 1) {
    const digit = digits.charCodeAt(digits.length - 1 - index) - 48
    const doubled = index % 2 === 1 ? digit * 2 : digit
    sum += doubled > 9 ? doubled - 9 : doubled
  }
  return sum % 10 === 0
}

/** 16 to 19 digits are treated as a card in any case; 13 to 15 only with a valid check digit (else a phone). */
function cardOrSelf(match: string): string {
  const digits = match.replace(/\D/g, '')
  return digits.length >= 16 || passesLuhn(digits) ? PLACEHOLDER.card : match
}

const IBAN_RULE: Rule = { pattern: IBAN_SHAPE, replacement: ibanOrSelf }
const CARD_RULE: Rule = {
  pattern: new RegExp(`${BEFORE_TOKEN}\\d(?:[ \\u00A0\\-]?\\d){12,18}${AFTER_TOKEN}`, 'gu'),
  replacement: cardOrSelf,
}

// ---------------------------------------------------------------------------------------------------
// Phone numbers
// ---------------------------------------------------------------------------------------------------

const MAX_PHONE_DIGITS = 15

/** "+49 151 ..." and "0049 151 ...": an explicit international prefix and seven to fifteen digits. */
const INTERNATIONAL_PHONE_RULE: Rule = {
  pattern: new RegExp(`(?:\\+|${BEFORE_TOKEN}00)\\s?[1-9](?:[\\s./()\\-]{0,3}\\d){6,14}`, 'gu'),
  replacement: PLACEHOLDER.phone,
}

/**
 * Digit groups joined by single separators. Phone-like means: nine or more digits in total, or a trunk
 * prefix ("030", "0151") followed by more digits. Times ("14.30"), short ranges ("10-12") and unit numbers
 * stay below both limits.
 */
function phoneOrSelf(match: string): string {
  const groups = match.match(/\d+/g) ?? []
  const total = groups.reduce((sum, group) => sum + group.length, 0)
  const first = groups[0] ?? ''
  if (total >= 9) return total <= MAX_PHONE_DIGITS ? PLACEHOLDER.phone : PLACEHOLDER.number
  const hasTrunkPrefix = groups.length >= 2 && first.startsWith('0') && first.length >= 3
  return hasTrunkPrefix && total >= 7 ? PLACEHOLDER.phone : match
}

const NATIONAL_PHONE_RULE: Rule = {
  pattern: new RegExp(`${BEFORE_TOKEN}\\(?\\d+\\)?(?:[ \\u00A0./\\-]{1,3}\\(?\\d+\\)?)*${AFTER_TOKEN}`, 'gu'),
  replacement: phoneOrSelf,
  shielded: true,
}

// ---------------------------------------------------------------------------------------------------
// Codes
// ---------------------------------------------------------------------------------------------------

const UMLAUT = '\\u0308?e?'
const CODE_OWNER = `(?:haustu${UMLAUT}r|tu${UMLAUT}r|door|zugangs|access|eingangs|entry|schlu${UMLAUT}ssel|key|safe|tresor|lockbox|box|sicherheits|security|wohnungs|pin|sms|besta${UMLAUT}tigungs|verification)`
const CODE_WORD = `(?:(?:${CODE_OWNER}[\\s\\-]?)?code|pin|passcode|otp|tan|geheimzahl|zahlenkombination|kombination|combination)`
const CODE_FILLER = `[\\s:=#"'„“(]{0,4}(?:(?:ist|lautet|war|is|was)[\\s:]{1,2})?["'„“(]?`
// Either groups of one to three digits ("47 11", "4-7-1-1") or one run. A run of four or more digits is not
// continued across a space, so that "Code 4711 12 Uhr" keeps its time.
const CODE_DIGITS = '(?:\\d{1,3}(?:[\\s.\\-]\\d{1,3}){1,7}|\\d{3,12})(?!\\d)'

/** "Türcode: 47 11", "PIN 123", "code is 482-913": digits that are announced as a code, in any grouping. */
const ANNOUNCED_CODE_RULE: Rule = {
  pattern: new RegExp(`((?<![\\p{L}\\p{M}])${CODE_WORD}${CODE_FILLER})${CODE_DIGITS}`, 'giu'),
  replacement: `$1${PLACEHOLDER.code}`,
  shielded: true,
}

const SPOKEN_DIGIT = '(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|null|eins?|zwei|zwo|drei|vier|fu\\u0308?e?nf|sechs|sieben|acht|neun|\\d)'
const ANNOUNCED_SPOKEN_CODE: Rule = {
  pattern: new RegExp(`((?<!(?:error|fault|status|http|fehler)[\\s-]{1,3})${BEFORE_TOKEN}${CODE_WORD}${CODE_FILLER})${SPOKEN_DIGIT}(?:[\\s-]{1,3}${SPOKEN_DIGIT}){2,11}${AFTER_TOKEN}`, 'giu'),
  replacement: `$1${PLACEHOLDER.code}`,
}

/** A free-standing run of four to eight digits that is not part of a decimal number, a date or an amount. */
const STANDALONE_CODE_RULE: Rule = {
  pattern: new RegExp(`${BEFORE_TOKEN}(?<!\\d[.,])\\d{4,8}${AFTER_TOKEN}(?![.,]\\d)`, 'gu'),
  replacement: PLACEHOLDER.code,
  shielded: true,
}

/** Whatever long digit run is left, e.g. a number glued to a word. */
const LONG_NUMBER_RULE: Rule = { pattern: /\d{9,}/gu, replacement: PLACEHOLDER.number }

// ---------------------------------------------------------------------------------------------------

/** Everything after e-mail addresses. Order matters: wider and more specific shapes first. */
export const NUMBER_RULES: readonly Rule[] = [
  IBAN_RULE,
  ...TOKEN_RULES,
  INTERNATIONAL_PHONE_RULE,
  CARD_RULE,
  NATIONAL_PHONE_RULE,
  ANNOUNCED_SPOKEN_CODE,
  ANNOUNCED_CODE_RULE,
  STANDALONE_CODE_RULE,
  LONG_NUMBER_RULE,
]

export const GENERIC_RULES: readonly Rule[] = [...EMAIL_RULES, ...NUMBER_RULES]

/**
 * Unix times in seconds or milliseconds from 2017 to 2033 ("exp=1764331200"). Log lines are full of them,
 * while a phone number written with its country code or its trunk prefix never looks like this.
 */
const UNIX_TIME = /^1[5-9](?:\d{8}|\d{11})$/

const LOG_PHONE_RULE: Rule = {
  ...NATIONAL_PHONE_RULE,
  replacement: (match) => (UNIX_TIME.test(match) ? match : phoneOrSelf(match)),
}

/** For log lines: contact data and credentials, but not every four-digit number (ports, counts, durations). */
export const LOG_RULES: readonly Rule[] = [
  ...EMAIL_RULES,
  ...LOG_TOKEN_RULES,
  ...TOKEN_RULES,
  INTERNATIONAL_PHONE_RULE,
  LOG_PHONE_RULE,
]
