import { z } from 'zod'
import { CreditExhaustedError, VonageError, safeCode, scrubDetail, type VonageErrorKind } from './errors'

/**
 * One JSON call to a Vonage API and the mapping of what can go wrong to VonageError.
 * Error bodies are RFC 7807 problem documents: { type, title, detail, instance }. The fragment of `type`
 * is the provider's error code (e.g. ".../api-errors/verify-v2#invalid-code").
 */

export type Fetch = typeof fetch

export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

export interface ApiRequest {
  /** Closed vocabulary, used in errors and logs: "messages.send", "verify.start", ... */
  operation: string
  method: 'GET' | 'POST' | 'DELETE'
  url: string
  authorization: string
  body?: unknown
  timeoutMs?: number
}

export interface ApiResponse {
  status: number
  /** Parsed JSON body, or undefined when the body is empty or not JSON. */
  json: unknown
}

const problemSchema = z.object({
  type: z.string().optional(),
  title: z.string().optional(),
  detail: z.string().optional(),
})

/** Sends the request and returns the answer for any 2xx status. Everything else throws VonageError. */
export async function callApi(fetchImpl: Fetch, request: ApiRequest, now: () => Date): Promise<ApiResponse> {
  const response = await send(fetchImpl, request)
  const text = await readText(response, request.operation)
  const json = parseJson(text)
  if (response.status >= 200 && response.status < 300) return { status: response.status, json }
  throw errorFromResponse(request.operation, response, json, now)
}

async function send(fetchImpl: Fetch, request: ApiRequest): Promise<Response> {
  const headers: Record<string, string> = { Authorization: request.authorization, Accept: 'application/json' }
  if (request.body !== undefined) headers['Content-Type'] = 'application/json'
  try {
    return await fetchImpl(request.url, {
      method: request.method,
      headers,
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      // The APIs do not redirect. A redirect is reported as an error instead of carrying credentials elsewhere.
      redirect: 'manual',
      signal: AbortSignal.timeout(request.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw networkError(request.operation, error)
  }
}

async function readText(response: Response, operation: string): Promise<string> {
  try {
    return await response.text()
  } catch (error) {
    throw networkError(operation, error)
  }
}

function parseJson(text: string): unknown {
  if (text.trim().length === 0) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** A request that got no answer may or may not have reached the provider; trying again is the safe default. */
export function networkError(operation: string, error: unknown): VonageError {
  if (error instanceof VonageError) return error
  const name = error instanceof Error ? error.name : ''
  const timedOut = name === 'TimeoutError' || name === 'AbortError'
  return new VonageError({ kind: 'network', retryable: true, operation, code: timedOut ? 'timeout' : 'fetch_failed' })
}

export function errorFromResponse(operation: string, response: Response, json: unknown, now: () => Date): VonageError {
  const problem = problemSchema.safeParse(json)
  const type = problem.success ? problem.data.type : undefined
  const { kind, retryable } = classifyStatus(response.status)
  const init = {
    operation,
    status: response.status,
    code: safeCode(type?.split('#')[1]),
    retryAfterSeconds: response.status === 429 ? retryAfterSeconds(response.headers, now()) : undefined,
    detail: problem.success ? scrubDetail(problem.data.title, problem.data.detail) : undefined,
  }
  if (response.status === 402) return new CreditExhaustedError(init)
  return new VonageError({ ...init, kind, retryable })
}

export function classifyStatus(status: number): { kind: VonageErrorKind; retryable: boolean } {
  if (status >= 300 && status < 400) return { kind: 'invalid_response', retryable: false }
  if (status === 401 || status === 403) return { kind: 'auth', retryable: false }
  if (status === 402) return { kind: 'payment', retryable: false }
  if (status === 408) return { kind: 'network', retryable: true }
  if (status === 409) return { kind: 'conflict', retryable: false }
  if (status === 429) return { kind: 'rate_limited', retryable: true }
  if (status >= 500) return { kind: 'provider', retryable: true }
  return { kind: 'invalid_request', retryable: false }
}

const MAX_RETRY_AFTER_SECONDS = 24 * 60 * 60

/** Retry-After in seconds, or the documented X-RateLimit-Reset (Unix time at which the limit resets). */
function retryAfterSeconds(headers: Headers, now: Date): number | undefined {
  const retryAfter = numericHeader(headers, 'retry-after')
  if (retryAfter !== undefined && retryAfter >= 0) return Math.min(Math.ceil(retryAfter), MAX_RETRY_AFTER_SECONDS)
  const reset = numericHeader(headers, 'x-ratelimit-reset')
  if (reset === undefined) return undefined
  const delta = Math.ceil(reset - now.getTime() / 1000)
  return delta >= 0 && delta <= MAX_RETRY_AFTER_SECONDS ? delta : undefined
}

function numericHeader(headers: Headers, name: string): number | undefined {
  const value = headers.get(name)
  if (value === null || value.trim().length === 0) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}
