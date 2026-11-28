import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { AdapterDeps, LanguageTag, VerificationService, VonageConfig } from '@core/contracts'
import { createVonageAuth, type PrivateKeyReader } from './auth'
import { VonageError, isVonageError } from './errors'
import { callApi, type Fetch } from './http'
import { phoneDigits } from './phone'

/**
 * One-time codes with Verify v2. Confirmed against the OpenAPI document behind
 * https://developer.vonage.com/en/api/verify.v2 (version 2.1.1):
 * - start:  POST /v2/verify { brand, workflow: [{ channel, to, from? }], code_length, channel_timeout, locale }
 *           -> 202 { request_id }; 409 while another verification to the same number is running.
 * - check:  POST /v2/verify/{request_id} { code } -> 200 { status: "completed" };
 *           400 invalid-code, 404 request-not-found, 410 expired ("incorrect code ... too many times").
 * - cancel: DELETE /v2/verify/{request_id} -> 204; only after 30 seconds and before the second step.
 * Codes, phone numbers and request ids never reach the log.
 */

export const VERIFY_ENDPOINT = 'https://api.nexmo.com/v2/verify'
export const VERIFY_CODE_LENGTH = 6
/** Seconds one workflow step waits before the next one starts (API default 180, allowed 15 to 900). */
export const DEFAULT_CHANNEL_TIMEOUT_SECONDS = 120

const BRAND_MAX_LENGTH = 18
/** A 404 for a request we started ourselves is reported as "expired" for this long after its end. */
const REMEMBER_EXPIRED_MS = 60 * 60 * 1000
const REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/
const CODE = /^[A-Za-z0-9]{4,10}$/
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/

/**
 * Locales with a default template for SMS, voice, e-mail and WhatsApp, from
 * https://developer.vonage.com/en/verify/guides/verify-v2-languages .
 */
const VERIFY_LOCALES: ReadonlySet<string> = new Set([
  'ar-xa', 'cs-cz', 'da-dk', 'de-de', 'el-gr', 'en-au', 'en-gb', 'en-in', 'en-us', 'es-es', 'es-mx', 'es-us',
  'fi-fi', 'fil-ph', 'fr-ca', 'fr-fr', 'hi-in', 'hu-hu', 'id-id', 'it-it', 'ja-jp', 'ko-kr', 'nb-no', 'nl-nl',
  'pl-pl', 'pt-br', 'pt-pt', 'ro-ro', 'ru-ru', 'sv-se', 'th-th', 'tr-tr', 'vi-vn', 'zh-cn',
])

const LOCALE_BY_LANGUAGE: Partial<Record<string, string>> = {
  ar: 'ar-xa', cs: 'cs-cz', da: 'da-dk', de: 'de-de', el: 'el-gr', en: 'en-gb', es: 'es-es', fi: 'fi-fi',
  fil: 'fil-ph', fr: 'fr-fr', hi: 'hi-in', hu: 'hu-hu', id: 'id-id', it: 'it-it', ja: 'ja-jp', ko: 'ko-kr',
  nb: 'nb-no', no: 'nb-no', nl: 'nl-nl', pl: 'pl-pl', pt: 'pt-pt', ro: 'ro-ro', ru: 'ru-ru', sv: 'sv-se',
  th: 'th-th', tr: 'tr-tr', vi: 'vi-vn', zh: 'zh-cn',
}

/**
 * The Verify locale for a language tag: the tag itself if Vonage has it ("pt-BR" -> "pt-br"), else the
 * default for its language ("de-AT" -> "de-de"). Undefined for anything else; the request then goes out
 * without a locale and Vonage picks one from the country prefix of the number.
 */
export function verifyLocale(language: LanguageTag): string | undefined {
  const tag = language.trim().toLowerCase().replace(/_/g, '-')
  if (VERIFY_LOCALES.has(tag)) return tag
  return LOCALE_BY_LANGUAGE[tag.split('-')[0] ?? '']
}

/** Vonage rejects a brand containing / { } : $ and allows 18 characters. */
export function verifyBrand(brand: string): string {
  return brand.replace(/[/{}:$]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, BRAND_MAX_LENGTH).trim()
}

export interface VonageVerificationOptions {
  /** Overrides deps.fetch and the global fetch. For tests. */
  fetch?: Fetch
  /** Reads the private key file. Defaults to fs.readFileSync. For tests. */
  readPrivateKey?: PrivateKeyReader
  /** Wall clock for token times and request expiry. Defaults to real time. For tests. */
  now?: () => Date
  channelTimeoutSeconds?: number
  requestTimeoutMs?: number
}

type StartInput = Parameters<VerificationService['start']>[0]
type VerifyChannel = StartInput['channel']
type CheckResult = Awaited<ReturnType<VerificationService['check']>>
type CheckFailure = NonNullable<CheckResult['reason']>

type WorkflowStep = { channel: VerifyChannel; to: string; from?: string }

interface OpenRequest {
  requestId: string
  recipientKey: string
  expiresAt: number
}

const startedSchema = z.object({ request_id: z.string().regex(REQUEST_ID) })
const checkedSchema = z.object({ status: z.string().max(32).optional() })

export function createVonageVerification(
  config: VonageConfig,
  deps: AdapterDeps,
  options: VonageVerificationOptions = {},
): VerificationService {
  const fetchImpl = options.fetch ?? deps.fetch ?? fetch
  // Real time on purpose (not deps.clock): these values are compared with the provider's clock.
  const now = options.now ?? (() => new Date())
  const auth = createVonageAuth(config, { logger: deps.logger, now }, options.readPrivateKey)
  const channelTimeout = clamp(Math.round(options.channelTimeoutSeconds ?? DEFAULT_CHANNEL_TIMEOUT_SECONDS), 15, 900)
  const memory = createRequestMemory()

  function call(operation: string, method: 'POST' | 'DELETE', url: string, body?: unknown) {
    const authorization = auth.apiAuthorization(operation)
    return callApi(fetchImpl, { operation, method, url, authorization, body, timeoutMs: options.requestTimeoutMs }, now)
  }

  /** Logs a failure (never the recipient, the code or the request id) and hands it back for rethrowing. */
  function failed(error: unknown): unknown {
    if (isVonageError(error)) deps.logger.warn('vonage verification request failed', error.logFields())
    return error
  }

  async function begin(input: StartInput): Promise<{ requestId: string }> {
    const operation = 'verify.start'
    const recipient = recipientOf(input.channel, input.toE164, operation)
    const workflow = workflowFor(input.channel, recipient, config, operation)
    const locale = verifyLocale(input.locale)
    const body = startBody(input.brand, workflow, channelTimeout, locale, operation)
    const recipientKey = keyOf(recipient)
    const startedAt = now().getTime()
    memory.prune(startedAt)
    try {
      const response = await call(operation, 'POST', VERIFY_ENDPOINT, body)
      const started = startedSchema.safeParse(response.json)
      if (!started.success) throw new VonageError({ kind: 'invalid_response', retryable: false, operation, status: response.status })
      memory.remember({ requestId: started.data.request_id, recipientKey, expiresAt: startedAt + channelTimeout * workflow.length * 1000 })
      deps.logger.info('vonage verification started', { channel: input.channel, steps: workflow.length, locale: locale ?? 'auto' })
      return { requestId: started.data.request_id }
    } catch (error) {
      // Vonage allows one running verification per number. The one we started is still good: same phone, same proof.
      const running = isVonageError(error) && error.status === 409 ? memory.runningFor(recipientKey, startedAt) : undefined
      if (running === undefined) throw error
      deps.logger.info('vonage verification reused', { channel: input.channel })
      return { requestId: running.requestId }
    }
  }

  async function verdict(requestId: string, code: string): Promise<CheckResult> {
    try {
      const response = await call('verify.check', 'POST', `${VERIFY_ENDPOINT}/${requestId}`, { code })
      const checked = checkedSchema.safeParse(response.json)
      // Fails closed: only the documented "completed" counts as verified.
      if (!checked.success || checked.data.status !== 'completed') {
        deps.logger.warn('vonage verification check returned an unexpected answer', { status: response.status })
        return { ok: false }
      }
      memory.forget(requestId)
      return { ok: true }
    } catch (error) {
      const reason = isVonageError(error) ? checkFailure(error, memory.endedBefore(requestId, now().getTime())) : undefined
      if (reason === undefined) throw error
      if (reason !== 'wrong_code') memory.forget(requestId)
      return { ok: false, reason }
    }
  }

  return {
    async start(input) {
      try {
        return await begin(input)
      } catch (error) {
        throw failed(error)
      }
    },

    async check(input) {
      // Both values end up in a URL or are typed by a guest: anything of the wrong shape is answered here.
      if (!REQUEST_ID.test(input.requestId)) return { ok: false, reason: 'not_found' }
      const code = input.code.replace(/[\s-]/g, '')
      // A code of the wrong shape cannot be right; it is not worth one of the three tries Vonage allows.
      if (!CODE.test(code)) return { ok: false, reason: 'wrong_code' }
      try {
        return await verdict(input.requestId, code)
      } catch (error) {
        throw failed(error)
      }
    },

    async cancel(requestId) {
      if (!REQUEST_ID.test(requestId)) return
      try {
        await call('verify.cancel', 'DELETE', `${VERIFY_ENDPOINT}/${requestId}`)
      } catch (error) {
        // Already completed, expired or cancelled: nothing left to cancel.
        if (!(isVonageError(error) && error.status === 404)) throw failed(error)
      }
      memory.forget(requestId)
    },
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function startBody(brand: string, workflow: WorkflowStep[], channelTimeout: number, locale: string | undefined, operation: string) {
  const usableBrand = verifyBrand(brand)
  if (usableBrand.length === 0) throw new VonageError({ kind: 'invalid_request', retryable: false, operation, code: 'invalid_brand' })
  const body: Record<string, unknown> = { brand: usableBrand, workflow, code_length: VERIFY_CODE_LENGTH, channel_timeout: channelTimeout }
  if (locale !== undefined) body.locale = locale
  return body
}

/** Maps the documented answers of the check call to the reasons of the port. Undefined: not a verdict, rethrow. */
function checkFailure(error: VonageError, endedBefore: boolean): CheckFailure | undefined {
  // The status decides: the spec's 410 example carries the same "#invalid-code" type as the 400, so the
  // code fragment cannot tell "wrong, try again" from "workflow terminated".
  // 410: "An incorrect code has been provided too many times. Workflow terminated."
  if (error.status === 410) return 'too_many_attempts'
  if (error.status === 404) return endedBefore ? 'expired' : 'not_found'
  if (error.status === 400 || error.status === 422) return 'wrong_code'
  return undefined
}

function recipientOf(channel: VerifyChannel, to: string, operation: string): string {
  const recipient = channel === 'email' ? (EMAIL.test(to.trim()) ? to.trim() : undefined) : phoneDigits(to)
  if (recipient === undefined) throw new VonageError({ kind: 'invalid_request', retryable: false, operation, code: 'invalid_recipient' })
  return recipient
}

function workflowFor(channel: VerifyChannel, to: string, config: VonageConfig, operation: string): WorkflowStep[] {
  switch (channel) {
    case 'sms':
      // A code that does not arrive by SMS is read out in a call.
      return [{ channel: 'sms', to }, { channel: 'voice', to }]
    case 'voice':
    case 'email':
      return [{ channel, to }]
    case 'whatsapp': {
      const from = phoneDigits(config.whatsappNumber)
      if (from === undefined) throw new VonageError({ kind: 'config', retryable: false, operation, code: 'invalid_sender' })
      return [{ channel: 'whatsapp', to, from }]
    }
  }
}

/** Recipients are kept as a hash: enough to recognise "same number again", useless to anyone reading memory. */
function keyOf(recipient: string): string {
  return createHash('sha256').update(recipient).digest('hex')
}

function createRequestMemory() {
  const byId = new Map<string, OpenRequest>()

  return {
    remember(request: OpenRequest): void {
      byId.set(request.requestId, request)
    },
    forget(requestId: string): void {
      byId.delete(requestId)
    },
    /** A request to this recipient that has not run out yet. */
    runningFor(recipientKey: string, at: number): OpenRequest | undefined {
      return [...byId.values()].find((request) => request.recipientKey === recipientKey && request.expiresAt > at)
    },
    /** True if we started this request and its last step has timed out. */
    endedBefore(requestId: string, at: number): boolean {
      const request = byId.get(requestId)
      return request !== undefined && request.expiresAt <= at
    },
    prune(at: number): void {
      for (const [requestId, request] of byId) {
        if (request.expiresAt + REMEMBER_EXPIRED_MS <= at) byId.delete(requestId)
      }
    },
  }
}
