import type { LanguageTag } from '@core/contracts'
import { LookupInputError, type LookupField, type LookupInputReason } from './errors'

/**
 * INPUT GUARD for web lookups.
 *
 * A search query leaves the server, so it may only be built from closed inputs: a trade, a city, a postal
 * code, an appliance brand and model, a symptom or error code, a utility provider. Every input is checked
 * here before any query exists. Anything that looks like contact data or an address is rejected with a
 * LookupInputError instead of being cleaned up: silently repairing a value would hide that personal data
 * reached this point at all.
 *
 * What a pattern cannot see (a bare surname, for instance) is the caller's responsibility: pass playbook
 * values, unit attributes and error codes, never text a guest wrote.
 */

export type TextField = 'trade' | 'city' | 'postalCode' | 'brand' | 'model' | 'symptom' | 'provider'
export type QueryLanguage = 'de' | 'en'
export type OutageKind = 'power' | 'water' | 'internet'

interface FieldRule {
  maxLength: number
  maxWords: number
  /** The closed alphabet of the field, as a whole-value pattern. */
  alphabet: RegExp
}

const LETTERS = '\\p{L}\\p{M}'

const RULES: Record<TextField, FieldRule> = {
  // No digits in a trade or a city: neither can then carry a house number or a phone number.
  trade: { maxLength: 40, maxWords: 4, alphabet: new RegExp(`^[${LETTERS}][${LETTERS} .&/-]*$`, 'u') },
  city: { maxLength: 60, maxWords: 6, alphabet: new RegExp(`^[${LETTERS}][${LETTERS} .'()/-]*$`, 'u') },
  postalCode: { maxLength: 10, maxWords: 2, alphabet: /^(?=.*\d)[A-Za-z0-9][A-Za-z0-9 -]{1,8}[A-Za-z0-9]$/ },
  // "!" for type names such as "FRITZ!Box".
  brand: { maxLength: 40, maxWords: 4, alphabet: new RegExp(`^[${LETTERS}0-9][${LETTERS}0-9 .&'+!-]*$`, 'u') },
  model: { maxLength: 60, maxWords: 8, alphabet: new RegExp(`^[${LETTERS}0-9][${LETTERS}0-9 .,_+()/#!-]*$`, 'u') },
  symptom: { maxLength: 80, maxWords: 10, alphabet: new RegExp(`^[${LETTERS}0-9][${LETTERS}0-9 .,:;!?%°'+()/-]*$`, 'u') },
  provider: { maxLength: 60, maxWords: 5, alphabet: new RegExp(`^[${LETTERS}0-9][${LETTERS}0-9 .&'+-]*$`, 'u') },
}

const OUTAGE_KINDS: readonly OutageKind[] = ['power', 'water', 'internet']

const CONTROL_OR_INVISIBLE = /[\p{C}\p{Zl}\p{Zp}]/u
const EMAIL_LIKE = /@|[([{]\s*(?:at|ät)\s*[)\]}]|\s(?:at|ät)\s.+\s(?:dot|punkt)\s/iu
const URL_LIKE =
  /:\/\/|\bwww\.|\b(?:site|inurl|intitle|intext|filetype|cache|related):|\b[a-z0-9-]+\.(?:com|net|org|info|biz|io|app|dev|de|at|ch|eu|uk|fr|it|es|nl|pl)\b/iu
const DIGIT_RUN = /\d(?:[\d\s()./-]*\d)?/g
const HONORIFIC_AND_NAME = /(?<![\p{L}])(?:[Hh]errn?|[Ff]rau|[Mm]rs?|[Mm]iss|[Dd]r|[Pp]rof)\.?\s+\p{Lu}[\p{L}'-]+/u

const HOUSE_NUMBER = '\\d{1,4}\\s?[a-z]?(?![\\p{L}\\d])'

/** Street words that are nothing but street words, in any spelling: "Musterstraße 12", "Hauptstr. 5a". */
const STREET_PATTERNS: readonly RegExp[] = [
  new RegExp(`(?:stra(?:ß|ss)e|allee|gasse|chaussee|straat|laan)\\s*,?\\s+${HOUSE_NUMBER}`, 'iu'),
  new RegExp(`(?:[\\p{L}]{3,}str|(?<![\\p{L}])str)\\.?\\s+${HOUSE_NUMBER}`, 'iu'),
  new RegExp(`str\\.\\s*${HOUSE_NUMBER}`, 'iu'),
  // "12 Baker Street", "100 Main Rd"
  new RegExp(
    `(?<![\\p{L}\\d])\\d{1,5}\\s?[a-z]?,?\\s+(?:[\\p{L}.'-]+\\s+){1,3}(?:street|st|avenue|ave|road|rd|lane|ln|boulevard|blvd)\\.?(?![\\p{L}])`,
    'iu',
  ),
  // "Rue de Rivoli 10", "Calle Mayor 5" and "10 rue de Rivoli"
  new RegExp(`(?<![\\p{L}])(?:rue|calle|avenida|piazza|plaza)\\s+(?:[\\p{L}.'-]+\\s+){0,4}\\d{1,4}(?![\\p{L}\\d])`, 'iu'),
  new RegExp(`(?<![\\p{L}\\d])\\d{1,4}\\s*,?\\s+(?:rue|avenue|boulevard|calle|avenida)(?![\\p{L}])`, 'iu'),
]

/**
 * Street words that are also ordinary word endings ("during 3 days", "bearing 2"). They only count when
 * the word is capitalised, as a street name is: "Savignyplatz 5", "Mühlenweg 3", "Berliner Ring 12".
 */
const AMBIGUOUS_STREET = new RegExp(
  `(?<![\\p{L}])([\\p{L}'-]*(?:weg|platz|ring|damm|ufer|steig|promenade))\\s*,?\\s+${HOUSE_NUMBER}`,
  'giu',
)

function startsUppercase(word: string): boolean {
  const first = word.charAt(0)
  return first !== first.toLowerCase()
}

function looksLikeStreetAddress(value: string): boolean {
  if (STREET_PATTERNS.some(pattern => pattern.test(value))) return true
  for (const match of value.matchAll(AMBIGUOUS_STREET)) {
    if (startsUppercase(match[1] ?? '')) return true
  }
  return false
}

/**
 * Seven or more digits in one run (separators allowed) read as a phone number. A run glued to a letter is
 * a type designation ("WAW28570/01") and is only refused from nine digits on.
 */
function looksLikePhone(value: string): boolean {
  for (const match of value.matchAll(DIGIT_RUN)) {
    const digits = match[0].replace(/\D/g, '').length
    const gluedToLetter = match.index > 0 && /\p{L}/u.test(value.charAt(match.index - 1))
    if (digits >= 9 || (digits >= 7 && !gluedToLetter)) return true
  }
  return false
}

/** The first reason for which a text must not leave the server, or undefined. Used per field and per query. */
export function personalDataReason(value: string): LookupInputReason | undefined {
  if (EMAIL_LIKE.test(value)) return 'email_like'
  if (URL_LIKE.test(value)) return 'url_like'
  if (looksLikePhone(value)) return 'phone_like'
  if (looksLikeStreetAddress(value)) return 'street_address'
  return undefined
}

function normalize(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[‐-―]/g, '-')
    .trim()
}

function rejectionReason(field: TextField, value: string): LookupInputReason | undefined {
  const rule = RULES[field]
  if (value.length === 0) return 'empty'
  if (CONTROL_OR_INVISIBLE.test(value)) return 'invalid_characters'
  // Personal data is named as such even when the value is also too long: that is the reason worth auditing.
  const personal = personalDataReason(value)
  if (personal) return personal
  if (field === 'symptom' && HONORIFIC_AND_NAME.test(value)) return 'person_like'
  if (value.length > rule.maxLength) return 'too_long'
  if (!rule.alphabet.test(value)) return 'invalid_characters'
  if (value.split(' ').length > rule.maxWords) return 'too_long'
  return undefined
}

/** Returns the normalised value or throws a LookupInputError. Never returns a repaired value. */
export function cleanField(field: TextField, value: unknown): string {
  if (typeof value !== 'string') throw new LookupInputError(field, 'not_text')
  // Checked before normalising so that an oversized value costs nothing.
  if (value.length > RULES[field].maxLength * 4) throw new LookupInputError(field, 'too_long')
  const normalized = normalize(value).replace(/ {2,}/g, ' ')
  const reason = rejectionReason(field, normalized)
  if (reason) throw new LookupInputError(field, reason)
  return normalized
}

export function cleanOptionalField(field: TextField, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string' && value.trim() === '') return undefined
  return cleanField(field, value)
}

/** The assembled query is checked once more: two harmless parts must not add up to an address or a number. */
export function assertQuerySafe(query: string, maxLength: number): void {
  if (query.length === 0) throw new LookupInputError('query', 'empty')
  if (query.length > maxLength) throw new LookupInputError('query', 'too_long')
  const reason = personalDataReason(query)
  if (reason) throw new LookupInputError('query', reason)
}

/** Query templates exist in German and English; every other language falls back to English. */
export function toQueryLanguage(language: LanguageTag | undefined): QueryLanguage {
  if (typeof language !== 'string') return 'en'
  return language.trim().toLowerCase().split(/[-_]/)[0] === 'de' ? 'de' : 'en'
}

export interface TradespeopleParts {
  trade: string
  city: string
  postalCode?: string
  urgent: boolean
}

export interface ApplianceParts {
  brand: string
  model: string
  symptom: string
  language: QueryLanguage
}

export interface OutageParts {
  kind: OutageKind
  city: string
  postalCode?: string
  provider?: string
}

export function validateTradespeopleInput(input: { trade: unknown; city: unknown; postalCode?: unknown; urgent?: unknown }): TradespeopleParts {
  const parts: TradespeopleParts = {
    trade: cleanField('trade', input.trade),
    city: cleanField('city', input.city),
    urgent: input.urgent === true,
  }
  const postalCode = cleanOptionalField('postalCode', input.postalCode)
  if (postalCode !== undefined) parts.postalCode = postalCode
  return parts
}

export function validateApplianceInput(input: { brand: unknown; model: unknown; symptom: unknown; language?: LanguageTag }): ApplianceParts {
  return {
    brand: cleanField('brand', input.brand),
    model: cleanField('model', input.model),
    symptom: cleanField('symptom', input.symptom),
    language: toQueryLanguage(input.language),
  }
}

export function validateOutageInput(input: { kind: unknown; city: unknown; postalCode?: unknown; provider?: unknown }): OutageParts {
  const kind = OUTAGE_KINDS.find(candidate => candidate === input.kind)
  if (!kind) throw new LookupInputError('kind', 'unknown_value')
  const parts: OutageParts = { kind, city: cleanField('city', input.city) }
  const postalCode = cleanOptionalField('postalCode', input.postalCode)
  if (postalCode !== undefined) parts.postalCode = postalCode
  const provider = cleanOptionalField('provider', input.provider)
  if (provider !== undefined) parts.provider = provider
  return parts
}
