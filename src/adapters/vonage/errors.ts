/**
 * Typed errors of the Vonage adapter.
 *
 * Callers only need two things from an error: `retryable` (does trying again make sense?) and `kind`
 * (why it failed, as a closed vocabulary). `message` is built from that vocabulary alone, so it is safe to
 * store in an event or a log: it never contains a phone number, message text, a code, a token or a key.
 */

export type VonageErrorKind =
  /** Credentials were rejected (401, 403). */
  | 'auth'
  /** The account has no credit (402). */
  | 'payment'
  /** The provider refused the request as invalid; sending the same thing again fails the same way. */
  | 'invalid_request'
  /** The request collides with something in flight (409). */
  | 'conflict'
  /** Rate limit or monthly cap (429). */
  | 'rate_limited'
  /** The provider failed (5xx). */
  | 'provider'
  /** The request did not get an answer (connection error, timeout). */
  | 'network'
  /** A success answer that does not have the documented shape. */
  | 'invalid_response'
  /** A media download was refused by this adapter's own guards (host, size, redirect). */
  | 'media_rejected'
  /** Configuration is unusable (private key unreadable, sender missing). */
  | 'config'
  /** The local send budget is used up. */
  | 'budget_exhausted'

export interface VonageErrorInit {
  kind: VonageErrorKind
  retryable: boolean
  /** What was attempted, e.g. "messages.send". Closed vocabulary. */
  operation: string
  status?: number
  /** Short machine-readable code, e.g. the fragment of the provider's error type URL ("1340", "invalid-code"). */
  code?: string
  retryAfterSeconds?: number
  /** Provider's own wording with digit runs masked. For logs only. */
  detail?: string
}

export class VonageError extends Error {
  readonly kind: VonageErrorKind
  readonly retryable: boolean
  readonly operation: string
  readonly status?: number
  readonly code?: string
  readonly retryAfterSeconds?: number
  readonly detail?: string

  constructor(init: VonageErrorInit) {
    super(describe(init))
    this.name = 'VonageError'
    this.kind = init.kind
    this.retryable = init.retryable
    this.operation = init.operation
    this.status = init.status
    this.code = init.code
    this.retryAfterSeconds = init.retryAfterSeconds
    this.detail = init.detail
  }

  /** Fields for a structured log line. */
  logFields(): Record<string, string | number | boolean | undefined> {
    return {
      operation: this.operation,
      kind: this.kind,
      retryable: this.retryable,
      status: this.status,
      code: this.code,
      retryAfterSeconds: this.retryAfterSeconds,
      detail: this.detail,
    }
  }
}

/** Thrown by withSendBudget when no sends are left. */
export class SendBudgetExceededError extends VonageError {
  readonly maxSends: number

  constructor(maxSends: number) {
    super({ kind: 'budget_exhausted', retryable: false, operation: 'messages.send', code: 'send_budget_exhausted' })
    this.name = 'SendBudgetExceededError'
    this.maxSends = maxSends
  }
}

/**
 * Thrown when the provider refuses a WhatsApp interactive (reply button) message as invalid. With the
 * default interactive mode 'auto' the adapter catches it and sends numbered text replies instead; with
 * 'buttons' it reaches the caller. Nothing of the button message was sent.
 */
export class InteractiveRejectedError extends VonageError {
  /** The provider's own error code, e.g. "1440". */
  readonly providerCode?: string

  constructor(cause: VonageError) {
    super({
      kind: 'invalid_request',
      retryable: false,
      operation: cause.operation,
      status: cause.status,
      code: 'interactive_rejected',
      detail: cause.detail,
    })
    this.name = 'InteractiveRejectedError'
    this.providerCode = cause.code
  }
}

/**
 * HTTP 402: the account's credit is used up (on a trial account EUR 2 lasts a few dozen verifications).
 * Not retryable until somebody tops up or redeems a coupon.
 */
export class CreditExhaustedError extends VonageError {
  constructor(init: Omit<VonageErrorInit, 'kind' | 'retryable'>) {
    super({ ...init, kind: 'payment', retryable: false })
    this.name = 'CreditExhaustedError'
  }
}

export function isVonageError(error: unknown): error is VonageError {
  return error instanceof VonageError
}

function describe(init: VonageErrorInit): string {
  const parts = [`vonage ${init.operation} failed: ${init.kind}`]
  if (init.status !== undefined) parts.push(`http ${init.status}`)
  if (init.code !== undefined) parts.push(`code ${init.code}`)
  parts.push(init.retryable ? 'retryable' : 'not retryable')
  return parts.join(', ')
}

const SAFE_CODE = /^[A-Za-z0-9_-]{1,48}$/

/** Keeps a code only if it is a short token, so that nothing free-form ends up in messages. */
export function safeCode(value: string | undefined): string | undefined {
  return value !== undefined && SAFE_CODE.test(value) ? value : undefined
}

/**
 * Provider wording for the log: e-mail addresses and all digits (they could be part of a phone number or
 * a code) are masked and the text is cut short. Never used in Error.message.
 */
export function scrubDetail(...parts: (string | undefined)[]): string | undefined {
  const text = parts
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join(' | ')
    .replace(/\S+@\S+/g, '[email]')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length === 0) return undefined
  return text.length > 200 ? `${text.slice(0, 199)}…` : text
}
