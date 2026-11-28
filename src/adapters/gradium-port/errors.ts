/**
 * The one error type of this adapter. `kind` is a closed vocabulary, so callers can branch on it and put it
 * into events and logs without carrying provider text around.
 */
export type GradiumErrorKind =
  /** The adapter was set up wrongly (key, base URL, an option out of range). */
  | 'config'
  /** Key missing, invalid or revoked, or the plan does not allow the request. */
  | 'auth'
  /** A plan or session limit: text or audio too long, too many sessions at once, no credits left. */
  | 'limit'
  /** The provider rejected the request itself (unknown voice, bad setting). */
  | 'invalid_request'
  /** Text in a language the speech model does not speak. */
  | 'unsupported_language'
  /** The recording is empty, unreadable or in a form nothing here can convert. */
  | 'unsupported_media'
  /** Rejected locally before anything was converted or sent. */
  | 'too_large'
  | 'ffmpeg_missing'
  | 'ffmpeg_failed'
  | 'timeout'
  | 'network'
  /** The provider answered with a redirect. It is never followed: the key header would travel with it. */
  | 'redirect'
  /** The provider failed on its side. */
  | 'server'
  /** The provider answered with something this adapter does not understand. */
  | 'bad_response'

const RETRYABLE: ReadonlySet<GradiumErrorKind> = new Set(['network', 'timeout', 'server'])

export class GradiumError extends Error {
  override readonly name = 'GradiumError'
  readonly kind: GradiumErrorKind
  /** HTTP status of a REST answer. */
  readonly status?: number
  /** Gradium's own code (1008 policy violation, 1011 internal error) or a socket close code. */
  readonly code?: number
  /** Whether the same call may succeed later. The adapter itself never retries. */
  readonly retryable: boolean

  constructor(kind: GradiumErrorKind, message: string, details: { status?: number; code?: number; cause?: unknown } = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.kind = kind
    this.status = details.status
    this.code = details.code
    this.retryable = RETRYABLE.has(kind)
  }

  /** Fields that are safe to log: categories and numbers, never provider text. */
  logFields(): Record<string, string | number | boolean | undefined> {
    return { kind: this.kind, status: this.status, code: this.code, retryable: this.retryable }
  }
}

export function isGradiumError(value: unknown): value is GradiumError {
  return value instanceof GradiumError
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

const REASON_LIMIT = 200

/** Provider text is untrusted: one line, bounded, and never the key should a server ever echo it. */
export function cleanReason(text: string, secret?: string): string {
  const withoutSecret = secret ? text.split(secret).join('[key]') : text
  const oneLine = withoutSecret.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return oneLine.length > REASON_LIMIT ? `${oneLine.slice(0, REASON_LIMIT)}…` : oneLine
}

/**
 * A 422 answer lists what is wrong with the request and repeats the rejected input next to it. Only the
 * location and the message are kept, so the text that was sent never ends up in an error or a log.
 */
function validationReason(items: unknown[]): string {
  const lines = items.filter(isRecord).map((item) => {
    const where = Array.isArray(item.loc) ? item.loc.filter((part) => typeof part === 'string' || typeof part === 'number').join('.') : ''
    const what = typeof item.msg === 'string' ? item.msg : 'invalid'
    return where ? `${where}: ${what}` : what
  })
  return lines.slice(0, 4).join('; ')
}

function jsonReason(body: string): string | undefined {
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    return undefined
  }
  if (!isRecord(value)) return undefined
  const detail = value.detail ?? value.error ?? value.message
  if (typeof detail === 'string') return detail
  return Array.isArray(detail) ? validationReason(detail) : undefined
}

const UPSTREAM = /^error from server (\d{3,4}):\s*([\s\S]*)$/i

/**
 * Reads the body of a failed REST call. The docs describe HTTP 500 with plain text, either
 * "error from server <code>: <reason>" or a bare message; in practice (and in Gradium's own scripts) JSON
 * bodies of the form {"detail": ...} with 400, 401 and 422 occur as well. Both are understood.
 */
export function readRestFailure(body: string): { code?: number; reason: string } {
  const fromJson = jsonReason(body)
  if (fromJson !== undefined) return { reason: fromJson }
  const upstream = UPSTREAM.exec(body.trim())
  if (upstream) return { code: Number(upstream[1]), reason: upstream[2] ?? '' }
  return { reason: body }
}

const LIMIT = /session is too long|upgrade your plan|credit|quota|concurren|too many|rate limit/i
const AUTH = /api key|authenticat|unauthori[sz]ed|forbidden|subscription|region endpoint|token/i
const MEDIA = /unsupported content type|audio format|invalid audio|could not decode|not a valid wav/i
const REQUEST = /embeddings not found|voice|json_config|not found|invalid|unknown|missing|required/i

function kindOf(failure: { status?: number; code?: number; reason: string }): GradiumErrorKind {
  const { status, code, reason } = failure
  if (LIMIT.test(reason) || status === 429 || status === 402) return 'limit'
  if (status === 401 || status === 403 || AUTH.test(reason)) return 'auth'
  if (MEDIA.test(reason) || status === 415) return 'unsupported_media'
  if (code === 1011) return 'server'
  if (code === 1008 || code === 1002) return 'invalid_request'
  if (status !== undefined && status >= 400 && status < 500) return 'invalid_request'
  if (REQUEST.test(reason)) return 'invalid_request'
  return 'server'
}

/** Turns a failure the provider reported (REST body, socket error message, close code) into a typed error. */
export function providerError(
  operation: string,
  failure: { status?: number; code?: number; reason?: string },
  secret?: string,
): GradiumError {
  const reason = cleanReason(failure.reason ?? '', secret)
  const kind = kindOf({ status: failure.status, code: failure.code, reason })
  const numbers = [failure.status === undefined ? '' : `HTTP ${failure.status}`, failure.code === undefined ? '' : `code ${failure.code}`]
    .filter(Boolean)
    .join(', ')
  const suffix = [numbers, reason].filter(Boolean).join(': ')
  return new GradiumError(kind, suffix ? `Gradium ${operation} failed (${suffix})` : `Gradium ${operation} failed`, {
    status: failure.status,
    code: failure.code,
  })
}

function errorName(error: unknown): string {
  return isRecord(error) && typeof error.name === 'string' ? error.name : ''
}

/** fetch rejects with a DOMException for timeouts and aborts and with a TypeError for everything on the network. */
export function transportError(operation: string, cause: unknown): GradiumError {
  if (isGradiumError(cause)) return cause
  const name = errorName(cause)
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new GradiumError('timeout', `Gradium ${operation} did not finish in time`, { cause })
  }
  return new GradiumError('network', `Gradium ${operation} could not reach the service`, { cause })
}
