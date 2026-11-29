import { WORK_CHECK_UNAVAILABLE } from '@core/guest-turns'
import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { ErrorResponse } from '@core/contracts'
import { pick } from '@shared/i18n'
import type { AppEnv } from './types'

export type ErrorCode = ErrorResponse['error']['code']

/**
 * Safe, fixed messages per error code. A response never echoes input or names internals, so the same
 * request against a foreign or an unknown case yields byte-identical bodies.
 */
const MESSAGES: Record<ErrorCode, { en: string; de: string }> = {
  not_found: { en: 'We could not find this.', de: 'Das haben wir nicht gefunden.' },
  unauthorized: { en: 'This link or sign-in is not valid any more.', de: 'Dieser Link oder diese Anmeldung gilt nicht mehr.' },
  forbidden: { en: 'This is not allowed.', de: 'Das ist nicht erlaubt.' },
  completion_unavailable: WORK_CHECK_UNAVAILABLE,
  completion_changed: { en: 'That completion question has expired. Please check the current question before answering again.',
    de: 'Diese Abschlussfrage ist abgelaufen. Bitte prüfe die aktuelle Frage, bevor du erneut antwortest.' },
  invalid_request: { en: 'Something in this request is not right. Please try again.', de: 'Etwas an dieser Anfrage stimmt nicht. Bitte versuch es noch einmal.' },
  rate_limited: { en: 'Too many requests. Please wait a moment.', de: 'Zu viele Anfragen. Bitte warte einen Moment.' },
  too_large: { en: 'This file is too large.', de: 'Diese Datei ist zu groß.' },
  speech_unavailable: { en: 'Voice transcription is unavailable. Please type your message.', de: 'Spracherkennung ist gerade nicht verfügbar. Bitte schreibe deine Nachricht.' },
  unavailable: { en: 'This is not available right now. Please try again later.', de: 'Das ist gerade nicht verfügbar. Bitte versuch es später noch einmal.' },
  internal: { en: 'Something went wrong on our side. Please try again.', de: 'Bei uns ist etwas schiefgelaufen. Bitte versuch es noch einmal.' },
}

const STATUS: Record<ErrorCode, ContentfulStatusCode> = {
  not_found: 404,
  unauthorized: 401,
  forbidden: 403,
  invalid_request: 400,
  completion_unavailable: 409,
  completion_changed: 409,
  rate_limited: 429,
  too_large: 413,
  speech_unavailable: 503,
  unavailable: 503,
  internal: 500,
}

/** "de" if the client prefers German, otherwise English. */
export function requestLanguage(acceptLanguage: string | undefined): 'de' | 'en' {
  const first = acceptLanguage?.split(',')[0]?.trim().toLowerCase() ?? ''
  return first.startsWith('de') ? 'de' : 'en'
}

export function errorBody(code: ErrorCode, language: 'de' | 'en'): ErrorResponse {
  return { error: { code, message: pick(MESSAGES[code], language) } }
}

export function fail(c: Context<AppEnv>, code: ErrorCode, status: ContentfulStatusCode = STATUS[code]): Response {
  return c.json(errorBody(code, requestLanguage(c.req.header('accept-language'))), status)
}

/** 409 for a well-formed request that does not fit the current state (e.g. an outdated plan version). */
export function conflict(c: Context<AppEnv>): Response {
  return fail(c, 'invalid_request', 409)
}

export function rateLimited(c: Context<AppEnv>, retryAfterSeconds: number | undefined): Response {
  if (retryAfterSeconds !== undefined) c.header('Retry-After', String(Math.max(1, Math.ceil(retryAfterSeconds))))
  return fail(c, 'rate_limited')
}
