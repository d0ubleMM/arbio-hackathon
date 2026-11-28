import type { LocalizedText } from '@core/contracts'
import { fill, pick } from '@shared/i18n'
import { assertQuerySafe, type ApplianceParts, type OutageKind, type OutageParts, type QueryLanguage, type TradespeopleParts } from './inputs'

/**
 * QUERY TEMPLATES. A query is a fixed sentence with validated closed values in its slots; no caller can
 * hand over a query of their own. In every template a word stands between two slots that may hold digits,
 * so that two harmless values cannot join into something that reads like a phone number.
 */

/** Far below the provider's documented limit of 1500 characters. */
export const MAX_QUERY_LENGTH = 400

export interface LookupQuery {
  query: string
  language: QueryLanguage
}

export interface ApplianceQuery extends LookupQuery {
  /** What the passages taken from a manual page are ranked by. */
  passageQuery: string
  isErrorCode: boolean
}

const TRADESPEOPLE: { urgent: LocalizedText; regular: LocalizedText } = {
  urgent: { en: '{{trade}} emergency service {{place}}', de: '{{trade}} Notdienst {{place}}' },
  regular: { en: '{{trade}} company {{place}}', de: '{{trade}} Fachbetrieb {{place}}' },
}

const APPLIANCE: { errorCode: LocalizedText; symptom: LocalizedText } = {
  errorCode: {
    en: '{{brand}} {{model}} error code {{code}} meaning cause manual',
    de: '{{brand}} {{model}} Fehlercode {{code}} Bedeutung Ursache Bedienungsanleitung',
  },
  symptom: {
    en: '{{brand}} {{model}} problem {{symptom}} troubleshooting manual',
    de: '{{brand}} {{model}} Problem {{symptom}} Störung beheben Bedienungsanleitung',
  },
}

const PASSAGE: { errorCode: LocalizedText; symptom: LocalizedText } = {
  errorCode: { en: 'error code {{code}} meaning cause what to do', de: 'Fehlercode {{code}} Bedeutung Ursache Abhilfe' },
  symptom: { en: '{{symptom}} cause what to do', de: '{{symptom}} Ursache Abhilfe' },
}

const OUTAGE: Record<OutageKind, LocalizedText> = {
  power: { en: 'power outage {{place}} current {{provider}}', de: 'Stromausfall {{place}} aktuell Störung {{provider}}' },
  water: { en: 'water supply outage {{place}} current {{provider}}', de: 'Wasserversorgung Störung {{place}} aktuell {{provider}}' },
  internet: { en: 'internet outage {{place}} current {{provider}}', de: 'Internet Störung {{place}} aktuell {{provider}}' },
}

const CODE_PREFIX = /^(?:fehler(?:code|meldung)?|st[öo]rung(?:scode)?|error(?:\s+code)?|fault(?:\s+code)?|code)\s*:?\s*/iu
const ERROR_CODE = /^(?:[A-Za-z]{1,3}[ .:-]?\d{1,4}[A-Za-z]?|\d{1,4}[A-Za-z]{0,2}|(?=.*[A-Z])[A-Za-z]{2})$/

/** "F28", "E:21", "Fehler F.75", "6A", "error 227": a short code gets the error-code template. */
export function errorCodeOf(symptom: string): string | undefined {
  const candidate = symptom.replace(CODE_PREFIX, '').trim()
  return ERROR_CODE.test(candidate) ? candidate : undefined
}

function render(template: LocalizedText, language: QueryLanguage, params: Record<string, string>): string {
  const query = fill(pick(template, language), params).replace(/\s+/g, ' ').trim()
  assertQuerySafe(query, MAX_QUERY_LENGTH)
  return query
}

/** Postal code first ("10115 Berlin"): a place name is then never followed by a number. */
function placeOf(parts: { city: string; postalCode?: string }): string {
  return parts.postalCode ? `${parts.postalCode} ${parts.city}` : parts.city
}

export function tradespeopleQuery(parts: TradespeopleParts, language: QueryLanguage): LookupQuery {
  const template = parts.urgent ? TRADESPEOPLE.urgent : TRADESPEOPLE.regular
  return { query: render(template, language, { trade: parts.trade, place: placeOf(parts) }), language }
}

export function applianceHelpQuery(parts: ApplianceParts): ApplianceQuery {
  const { brand, model, symptom, language } = parts
  const code = errorCodeOf(symptom)
  if (code !== undefined) {
    return {
      query: render(APPLIANCE.errorCode, language, { brand, model, code }),
      passageQuery: render(PASSAGE.errorCode, language, { code }),
      language,
      isErrorCode: true,
    }
  }
  return {
    query: render(APPLIANCE.symptom, language, { brand, model, symptom }),
    passageQuery: render(PASSAGE.symptom, language, { symptom }),
    language,
    isErrorCode: false,
  }
}

export function outageQuery(parts: OutageParts, language: QueryLanguage): LookupQuery {
  const params = { place: placeOf(parts), provider: parts.provider ?? '' }
  return { query: render(OUTAGE[parts.kind], language, params), language }
}
