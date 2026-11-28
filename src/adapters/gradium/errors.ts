/**
 * One typed error for everything that can go wrong in this adapter, so that callers branch on `kind`
 * instead of parsing text. Messages are written here and are safe to log: they never contain the API key,
 * transcripts or texts to be spoken. What the provider said is kept apart in `providerMessage`.
 */
export type GradiumErrorKind =
  /** Key missing, invalid, revoked or expired. */
  | 'auth'
  /** The key is fine but the request is not allowed (e.g. wrong region endpoint). */
  | 'forbidden'
  /** Plan limit: credits, subscription, or a session above the plan's cap. */
  | 'quota'
  | 'rate_limited'
  /** The provider refused the request as sent. Sending it again will not help. */
  | 'rejected'
  /** The provider answered with a redirect. It is never followed, so the key header cannot go elsewhere. */
  | 'redirect'
  /** The recording is in a form that neither the provider nor ffmpeg can read. */
  | 'unsupported_media'
  /** Above a size, duration or length limit; nothing was sent. */
  | 'too_large'
  /** Empty or malformed input from our own caller; nothing was sent. */
  | 'invalid_input'
  | 'timeout'
  | 'network'
  | 'server'
  /** The provider answered with something this adapter does not understand. */
  | 'bad_response'
  | 'ffmpeg_missing'
  | 'ffmpeg_failed'
  | 'ffmpeg_timeout'

export interface GradiumErrorDetails {
  retryable?: boolean
  /** HTTP status. */
  status?: number
  /** Gradium error code (1008 policy, 1011 internal) or socket close code. */
  code?: number
  providerMessage?: string
  cause?: unknown
}

const RETRYABLE: ReadonlySet<GradiumErrorKind> = new Set(['rate_limited', 'timeout', 'network'])

export class GradiumError extends Error {
  readonly kind: GradiumErrorKind
  /** Whether the same call may succeed later without any change. Advice for the caller, nothing is retried here. */
  readonly retryable: boolean
  readonly status?: number
  readonly code?: number
  /** Cleaned, shortened text from the provider. For a developer's eyes; do not show it to guests. */
  readonly providerMessage?: string

  constructor(kind: GradiumErrorKind, message: string, details: GradiumErrorDetails = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'GradiumError'
    this.kind = kind
    this.retryable = details.retryable ?? RETRYABLE.has(kind)
    if (details.status !== undefined) this.status = details.status
    if (details.code !== undefined) this.code = details.code
    if (details.providerMessage !== undefined && details.providerMessage !== '') this.providerMessage = details.providerMessage
  }
}

export function isGradiumError(value: unknown): value is GradiumError {
  return value instanceof GradiumError
}

/** Makes provider text safe to keep: one line, no control characters, bounded, known secrets removed. */
export function cleanProviderText(text: string, secrets: readonly string[] = []): string {
  let cleaned = text
  for (const secret of secrets) {
    if (secret.length >= 4) cleaned = cleaned.split(secret).join('[redacted]')
  }
  return cleaned
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
}

interface Classification {
  kind: GradiumErrorKind
  retryable?: boolean
}

/**
 * Reads the kind out of the provider's wording and code (https://docs.gradium.ai/guides/errors).
 * 1008 covers many different refusals, so the text decides first.
 */
export function classifyProviderText(text: string, code: number | undefined, fallback: Classification): Classification {
  const lower = text.toLowerCase()
  if (/api[ _-]?key|authenticat|unauthori[sz]ed|credential/.test(lower)) return { kind: 'auth' }
  if (/session is too long|upgrade your plan|credit|quota|subscription/.test(lower)) return { kind: 'quota' }
  if (/concurren|too many|rate limit/.test(lower)) return { kind: 'rate_limited' }
  if (/unsupported content type|audio format|unsupported format/.test(lower)) return { kind: 'unsupported_media' }
  if (/region endpoint/.test(lower)) return { kind: 'forbidden' }
  if (code === 1011) return { kind: 'server', retryable: true }
  if (code === 1008 || code === 1002) return { kind: 'rejected' }
  return fallback
}

const UPSTREAM_ERROR = /^error from server (\d+):\s*([\s\S]*)$/i

/** Pulls the readable part out of an error body: JSON {"detail": ...} or plain text. */
function errorBodyText(body: string): string {
  const trimmed = body.trim()
  if (!trimmed.startsWith('{')) return trimmed
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed !== 'object' || parsed === null) return trimmed
    for (const key of ['detail', 'message', 'error']) {
      const value: unknown = Reflect.get(parsed, key)
      if (typeof value === 'string') return value
    }
    return trimmed
  } catch {
    return trimmed
  }
}

function classifyStatus(status: number, text: string, code: number | undefined): Classification {
  if (status === 401) return { kind: 'auth' }
  if (status === 402) return { kind: 'quota' }
  if (status === 403) return { kind: 'forbidden' }
  if (status === 408 || status === 504) return { kind: 'timeout' }
  if (status === 413) return { kind: 'too_large' }
  if (status === 415) return { kind: 'unsupported_media' }
  if (status === 429) return { kind: 'rate_limited' }
  if (status === 502 || status === 503) return { kind: 'server', retryable: true }
  // Gradium answers 500 with a plain-text body for refusals before the stream starts, including a bad key.
  if (status >= 500) return classifyProviderText(text, code, { kind: 'server', retryable: false })
  return classifyProviderText(text, code, { kind: 'rejected' })
}

/** Maps a non-2xx answer. `action` names what was attempted, e.g. "transcription". */
export function errorFromHttp(status: number, body: string, action: string, secrets: readonly string[] = []): GradiumError {
  const text = errorBodyText(body)
  const upstream = UPSTREAM_ERROR.exec(text)
  const code = upstream?.[1] === undefined ? undefined : Number(upstream[1])
  const reason = upstream?.[2] ?? text
  const { kind, retryable } = classifyStatus(status, reason, code)
  const suffix = code === undefined ? '' : `, provider code ${code}`
  return new GradiumError(kind, `Gradium refused the ${action} request (HTTP ${status}${suffix}): ${kind}`, {
    status,
    providerMessage: cleanProviderText(reason, secrets),
    ...(code === undefined ? {} : { code }),
    ...(retryable === undefined ? {} : { retryable }),
  })
}

/** Maps an {"type":"error"} message from a response stream or from the socket. */
export function errorFromProviderMessage(
  message: string | undefined,
  code: number | undefined,
  action: string,
  secrets: readonly string[] = [],
): GradiumError {
  const text = message ?? ''
  const { kind, retryable } = classifyProviderText(text, code, { kind: 'server', retryable: false })
  const suffix = code === undefined ? '' : ` (provider code ${code})`
  return new GradiumError(kind, `Gradium reported an error during ${action}${suffix}: ${kind}`, {
    providerMessage: cleanProviderText(text, secrets),
    ...(code === undefined ? {} : { code }),
    ...(retryable === undefined ? {} : { retryable }),
  })
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : ''
}

/** Maps a rejected fetch or a failed body read: a time limit, or the network. */
export function errorFromTransport(error: unknown, action: string): GradiumError {
  if (isGradiumError(error)) return error
  const name = errorName(error)
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new GradiumError('timeout', `Gradium did not finish the ${action} request in time`, { cause: error })
  }
  return new GradiumError('network', `The ${action} request to Gradium failed on the network`, { cause: error })
}

/** Maps a socket that closed without our asking (close codes: https://docs.gradium.ai/guides/errors). */
export function errorFromSocketClose(
  code: number | undefined,
  reason: string | undefined,
  action: string,
  secrets: readonly string[] = [],
): GradiumError {
  const text = reason ?? ''
  const fallback: Classification = code === 1008 || code === 1002 ? { kind: 'rejected' } : { kind: 'network' }
  const { kind, retryable } = classifyProviderText(text, code, fallback)
  const shown = code === undefined ? 'no code' : `code ${code}`
  return new GradiumError(kind, `The Gradium ${action} connection closed unexpectedly (${shown}): ${kind}`, {
    providerMessage: cleanProviderText(text, secrets),
    ...(code === undefined ? {} : { code }),
    ...(retryable === undefined ? {} : { retryable }),
  })
}
