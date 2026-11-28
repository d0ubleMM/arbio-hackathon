/**
 * The one error type this adapter throws. It never carries provider messages, request bodies or the API
 * key: provider text can echo what was sent, so only closed-vocabulary fields are kept and logged.
 */
export type GeminiErrorKind =
  /** No answer within the time limit. Not retried. */
  | 'timeout'
  /** The connection failed, also after the one retry. */
  | 'network'
  /** The provider answered 5xx, also after the one retry. */
  | 'server'
  | 'rate_limited'
  /** The provider refuses this key or project (401, 402, 403). */
  | 'auth'
  /** The provider rejected the request (other 4xx): wrong model name, schema too complex, bad media. */
  | 'bad_request'
  /** A provider content filter stopped the request. */
  | 'blocked'
  /** The answer is missing, cut off or does not fit the schema. */
  | 'invalid_response'
  /** A decision that points outside the menu. */
  | 'invalid_choice'
  /** A decision was asked for with a menu that is empty or larger than the API allows. */
  | 'invalid_menu'

export type RejectedParameter = 'thinking_level'

export interface GeminiErrorDetails {
  status?: number
  /** Provider error code such as "safety" or "invalid_request". */
  code?: string
  rejectedParameter?: RejectedParameter
}

export class GeminiError extends Error {
  readonly kind: GeminiErrorKind
  readonly status?: number
  readonly code?: string
  readonly rejectedParameter?: RejectedParameter

  constructor(kind: GeminiErrorKind, details: GeminiErrorDetails = {}) {
    super(describe(kind, details))
    this.name = 'GeminiError'
    this.kind = kind
    this.status = details.status
    this.code = details.code
    this.rejectedParameter = details.rejectedParameter
  }
}

export function isGeminiError(error: unknown): error is GeminiError {
  return error instanceof GeminiError
}

function describe(kind: GeminiErrorKind, details: GeminiErrorDetails): string {
  const parts = [
    details.status === undefined ? undefined : `status ${details.status}`,
    details.code === undefined ? undefined : `code ${details.code}`,
  ].filter((part) => part !== undefined)
  return parts.length === 0 ? `Gemini request failed: ${kind}` : `Gemini request failed: ${kind} (${parts.join(', ')})`
}

/** Codes with which the API reports that a content filter stopped a request (docs: API errors, generation blocked codes). */
const BLOCKED_CODES = new Set([
  'safety',
  'jailbreak',
  'prohibited_content',
  'blocklist',
  'spii',
  'recitation',
  'language',
  'image_safety',
  'image_prohibited_content',
  'image_recitation',
  'image_other',
  'content_blocked',
])

interface ProviderError {
  code?: string
  mentionsThinking: boolean
}

/**
 * Turns whatever a client threw into a GeminiError. The original error is deliberately not kept as
 * `cause`: SDK errors hold the provider's message and the raw response.
 */
export function toGeminiError(error: unknown): GeminiError {
  if (error instanceof GeminiError) return error
  const status = readStatus(error)
  if (status === undefined) return new GeminiError('network')
  const provider = readProviderError(error)
  const kind = kindForStatus(status, provider.code)
  const rejectedParameter = kind === 'bad_request' && provider.mentionsThinking ? 'thinking_level' : undefined
  return new GeminiError(kind, { status, code: provider.code, rejectedParameter })
}

function kindForStatus(status: number, code: string | undefined): GeminiErrorKind {
  if (status >= 500) return 'server'
  if (status < 300) return 'invalid_response'
  if (code !== undefined && BLOCKED_CODES.has(code)) return 'blocked'
  if (status === 401 || status === 402 || status === 403) return 'auth'
  if (status === 408) return 'timeout'
  if (status === 429) return 'rate_limited'
  return 'bad_request'
}

function readStatus(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined
  const status = error.status
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined
}

/** The SDK exposes the error body as a JSON string (`body`) and, on the legacy file path, as the message. */
function readProviderError(error: unknown): ProviderError {
  if (!isRecord(error)) return { mentionsThinking: false }
  const parsed = parseJson(error.body) ?? parseJson(error.message)
  const inner = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined
  if (inner === undefined) return { mentionsThinking: false }
  const message = typeof inner.message === 'string' ? inner.message : ''
  return { code: safeCode(inner.code), mentionsThinking: /thinking/i.test(message) }
}

function safeCode(code: unknown): string | undefined {
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code.toLowerCase() : undefined
}

function parseJson(text: unknown): unknown {
  if (typeof text !== 'string' || !text.startsWith('{')) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
