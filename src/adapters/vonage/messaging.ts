import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { AdapterDeps, MessagingChannel, ResolvedOutbound, VonageConfig } from '@core/contracts'
import { createVonageAuth, type PrivateKeyReader } from './auth'
import { InteractiveRejectedError, VonageError, isVonageError } from './errors'
import { callApi, type Fetch } from './http'
import { parseInboundMessages, parseStatusUpdates, type ParsedChannel, type VonageChannelStatus } from './inbound'
import { createMediaDownloader } from './media'
import { createNumberedReplyMemory, DEFAULT_NUMBERED_REPLY_HINT } from './numbered'
import {
  recipientNumber,
  smsPlan,
  whatsAppPlan,
  type InteractiveStyle,
  type MessageBody,
  type OutboundPlan,
  type PlanOptions,
  type Route,
} from './outbound'
import { phoneDigits } from './phone'
import { createWebhookVerifier } from './webhook'

/**
 * WhatsApp (and, prepared, SMS) through the Vonage Messages API v1.
 *
 * Endpoints, from https://developer.vonage.com/en/messages/concepts/messages-api-sandbox and the API
 * reference: production POST https://api.nexmo.com/v1/messages, sandbox POST
 * https://messages-sandbox.nexmo.com/v1/messages; both answer 202 { message_uuid }. The sandbox takes one
 * message per second and 100 per month (HTTP 429 beyond that), has no templates and no SMS. Its sender
 * is the shared number SANDBOX_WHATSAPP_NUMBER, used when config.whatsappNumber is empty.
 *
 * WhatsApp's 24-hour window: free-form messages reach a craftsman only within 24 hours of their last message
 * to us. The API still answers 202 outside it; the refusal arrives later as status "rejected" with error
 * code 1340 (see parseStatus, errorCode).
 */

export const MESSAGES_ENDPOINT = 'https://api.nexmo.com/v1/messages'
export const MESSAGES_SANDBOX_ENDPOINT = 'https://messages-sandbox.nexmo.com/v1/messages'
/** The shared WhatsApp number of the Messages API sandbox (verify-vonage V1a). */
export const SANDBOX_WHATSAPP_NUMBER = '14157386102'
/** A little more than the sandbox's documented one message per second. */
export const SANDBOX_SEND_INTERVAL_MS = 1100

const OPERATION = 'messages.send'
/** Alphanumeric sender ids for SMS are at most 11 characters. */
const SMS_SENDER_ID = /^[A-Za-z0-9 ]{1,11}$/

export interface VonageMessagingOptions {
  /** Overrides deps.fetch and the global fetch. For tests. */
  fetch?: Fetch
  /** Reads the private key file. Defaults to fs.readFileSync. For tests. */
  readPrivateKey?: PrivateKeyReader
  /** Wall clock for token times, webhook age and send spacing. Defaults to real time. For tests. */
  now?: () => Date
  /** Waits between two sends. Defaults to a timer. For tests. */
  sleep?: (milliseconds: number) => Promise<void>
  /**
   * How quick replies go out.
   * - 'auto' (default): as WhatsApp reply buttons; if the provider refuses that message as invalid, the
   *   options are sent once more as numbered text ("1. Annehmen"), and for interactiveRetryAfterMs every
   *   job goes out that way. Whether the sandbox takes interactive messages is not documented, and a job
   *   that arrives without buttons beats a job that does not arrive.
   * - 'buttons': reply buttons only; a refusal is an InteractiveRejectedError.
   * - 'plain': always an ordinary picture or text message with numbered options.
   * A typed number from the recipient comes back from parseInbound as the option's quickReplyId.
   */
  interactive?: InteractiveMode
  /** Line under numbered options. Defaults to DEFAULT_NUMBERED_REPLY_HINT. */
  numberedReplyHint?: string
  /** How long numbered text is used after a refusal before buttons are tried again. */
  interactiveRetryAfterMs?: number
  /** Minimum time between two sends. Defaults to SANDBOX_SEND_INTERVAL_MS in the sandbox and to 0 otherwise. */
  minSendIntervalMs?: number
  maxMediaBytes?: number
  requestTimeoutMs?: number
  mediaTimeoutMs?: number
  webhookMaxAgeSeconds?: number
  webhookClockSkewSeconds?: number
}

export type InteractiveMode = InteractiveStyle | 'auto'

export interface VonageSmsOptions extends Omit<VonageMessagingOptions, 'interactive'> {
  /** Sender: a number in E.164 or an alphanumeric sender id of up to 11 characters. Defaults to config.whatsappNumber. */
  from?: string
}

interface ChannelSpec {
  channel: ParsedChannel
  endpoint: string
  /** Resolved at the first send, so that a bad sender fails the send and not the start of the server. */
  sender: () => string
  plan: (content: ResolvedOutbound, route: Route, options: PlanOptions) => OutboundPlan
  interactive: InteractiveMode
  minSendIntervalMs: number
}

/** Extension of the port's send input: a reference that comes back in every status of this message. */
export interface VonageSendInput {
  toE164: string
  content: ResolvedOutbound
  /** Up to 100 characters of [A-Za-z0-9_.:-]; generated when absent. Never put personal data in it. */
  clientRef?: string
}

export interface VonageSendResult {
  /** The message a tap or a swipe-reply refers to (for a job card with a picture: the button message). */
  providerMessageId: string
  /** The client_ref set on every message of this send. */
  clientRef: string
  /** How many messages the provider took for this send (a picture plus buttons is two). */
  acceptedMessages: number
}

export interface VonageMessagingChannel extends MessagingChannel {
  send(input: VonageSendInput): Promise<VonageSendResult>
  parseStatus(body: unknown): VonageChannelStatus[]
}

/** Documented for the Messages API: client_ref, up to 100 characters, "present in every message status". */
const CLIENT_REF = /^[A-Za-z0-9_.:-]{1,100}$/
/** After the provider refused reply buttons, jobs go out as numbered text for this long before buttons are tried again. */
export const DEFAULT_INTERACTIVE_RETRY_AFTER_MS = 60 * 60 * 1000

const acceptedSchema = z.object({ message_uuid: z.string().min(1).max(128) })

export function createVonageMessaging(config: VonageConfig, deps: AdapterDeps, options: VonageMessagingOptions = {}): VonageMessagingChannel {
  return createChannel(config, deps, options, {
    channel: 'whatsapp',
    endpoint: config.sandbox ? MESSAGES_SANDBOX_ENDPOINT : MESSAGES_ENDPOINT,
    sender: () => whatsAppSender(config),
    plan: whatsAppPlan,
    interactive: options.interactive ?? 'auto',
    minSendIntervalMs: options.minSendIntervalMs ?? (config.sandbox ? SANDBOX_SEND_INTERVAL_MS : 0),
  })
}

/** Extension: plain SMS through the same API. The sandbox has no SMS, so this always talks to production. */
export function createVonageSms(config: VonageConfig, deps: AdapterDeps, options: VonageSmsOptions = {}): VonageMessagingChannel {
  return createChannel(config, deps, options, {
    channel: 'sms',
    endpoint: MESSAGES_ENDPOINT,
    sender: () => smsSender(options.from ?? config.whatsappNumber),
    plan: smsPlan,
    interactive: 'plain',
    minSendIntervalMs: options.minSendIntervalMs ?? 0,
  })
}

function createChannel(config: VonageConfig, deps: AdapterDeps, options: VonageMessagingOptions, spec: ChannelSpec): VonageMessagingChannel {
  const fetchImpl = options.fetch ?? deps.fetch ?? fetch
  // Real time on purpose (not deps.clock): token times and webhook age are compared with the provider's clock.
  const now = options.now ?? (() => new Date())
  const auth = createVonageAuth(config, { logger: deps.logger, now }, options.readPrivateKey)
  const pace = createPacer(spec.minSendIntervalMs, now, options.sleep ?? sleep)
  const inboundDeps = { logger: deps.logger, now: () => deps.clock?.now() ?? now() }
  const numberedReplies = createNumberedReplyMemory(now)
  const hint = options.numberedReplyHint ?? DEFAULT_NUMBERED_REPLY_HINT
  const retryButtonsAfterMs = options.interactiveRetryAfterMs ?? DEFAULT_INTERACTIVE_RETRY_AFTER_MS
  /** Until when interactive content is not tried again because the provider refused it. */
  let buttonsRefusedUntil = 0

  async function post(body: MessageBody, clientRef: string): Promise<string> {
    const authorization = auth.apiAuthorization(OPERATION)
    await pace()
    const response = await callApi(
      fetchImpl,
      { operation: OPERATION, method: 'POST', url: spec.endpoint, authorization, body: { ...body, client_ref: clientRef }, timeoutMs: options.requestTimeoutMs },
      now,
    )
    const accepted = acceptedSchema.safeParse(response.json)
    // The message may be on its way although the answer is unreadable, so this is not retried.
    if (!accepted.success) throw new VonageError({ kind: 'invalid_response', retryable: false, operation: OPERATION, status: response.status })
    return accepted.data.message_uuid
  }

  function style(): InteractiveStyle {
    if (spec.interactive === 'plain') return 'plain'
    if (spec.interactive === 'auto' && now().getTime() < buttonsRefusedUntil) return 'plain'
    return 'buttons'
  }

  async function deliver(input: VonageSendInput, clientRef: string): Promise<VonageSendResult> {
    const route = { to: recipientNumber(input.toE164), from: spec.sender() }
    // Built completely before the first message goes out, so that a bad id or text sends nothing at all.
    const plan = spec.plan(input.content, route, { style: style(), hint, logger: deps.logger })
    let accepted = 0
    let last: string | undefined
    for (const [index, message] of plan.messages.entries()) {
      const isLast = index === plan.messages.length - 1
      try {
        last = await post(message, clientRef)
        accepted += 1
      } catch (error) {
        if (!isLast && isRefusedByProvider(error)) {
          // The picture is a supplement; the job itself must still arrive.
          deps.logger.warn('vonage picture refused, sending the job without it', { status: error.status, code: error.code })
          continue
        }
        if (!isLast || plan.fallback === undefined || !isRefusedByProvider(error)) throw error
        if (spec.interactive !== 'auto') throw new InteractiveRejectedError(error)
        deps.logger.warn('vonage interactive message refused, sending numbered text replies', { status: error.status, code: error.code })
        last = await post(plan.fallback.message, clientRef)
        accepted += 1
        // Only now is it clear that the buttons were the problem: had the text been refused too, the cause
        // was the recipient or the account, and later jobs to other people should still get buttons.
        buttonsRefusedUntil = now().getTime() + retryButtonsAfterMs
        numberedReplies.remember(input.toE164, plan.fallback.numbered, last)
        return { providerMessageId: last, clientRef, acceptedMessages: accepted }
      }
    }
    if (last === undefined) throw new VonageError({ kind: 'invalid_response', retryable: false, operation: OPERATION })
    if (plan.numbered !== undefined) numberedReplies.remember(input.toE164, plan.numbered, last)
    else numberedReplies.forget(input.toE164)
    return { providerMessageId: last, clientRef, acceptedMessages: accepted }
  }

  return {
    channel: spec.channel,
    async send(input) {
      try {
        const clientRef = clientRefOf(input.clientRef)
        const sent = await deliver(input, clientRef)
        deps.logger.info('vonage message accepted', { channel: spec.channel, contentKind: input.content.kind, messages: sent.acceptedMessages })
        return sent
      } catch (error) {
        if (isVonageError(error)) deps.logger.warn('vonage send failed', { ...error.logFields(), channel: spec.channel, contentKind: input.content.kind })
        throw error
      }
    },
    verifyWebhook: createWebhookVerifier(config, { logger: deps.logger, now }, {
      maxAgeSeconds: options.webhookMaxAgeSeconds,
      clockSkewSeconds: options.webhookClockSkewSeconds,
    }),
    parseInbound: (body) => parseInboundMessages(body, spec.channel, inboundDeps).map((message) => numberedReplies.resolve(message)),
    parseStatus: (body) => parseStatusUpdates(body, spec.channel, inboundDeps),
    downloadMedia: createMediaDownloader(
      { fetch: fetchImpl, logger: deps.logger, authorization: () => auth.mediaAuthorization() },
      { maxBytes: options.maxMediaBytes, timeoutMs: options.mediaTimeoutMs },
    ),
  }
}

function clientRefOf(value: string | undefined): string {
  if (value === undefined) return randomUUID()
  if (!CLIENT_REF.test(value)) throw new VonageError({ kind: 'invalid_request', retryable: false, operation: OPERATION, code: 'invalid_client_ref' })
  return value
}

/**
 * True only when the provider itself turned the message down as invalid: then nothing was sent and
 * another form is worth a try. Errors without an HTTP status are our own checks, and after a timeout or a
 * server error the message may be on its way.
 */
function isRefusedByProvider(error: unknown): error is VonageError {
  return isVonageError(error) && error.kind === 'invalid_request' && error.status !== undefined
}

/** The configured number; in the sandbox the shared sandbox number when none is configured. */
function whatsAppSender(config: VonageConfig): string {
  if (config.sandbox && config.whatsappNumber.trim().length === 0) return SANDBOX_WHATSAPP_NUMBER
  return senderNumber(config.whatsappNumber)
}

function senderError(): VonageError {
  return new VonageError({ kind: 'config', retryable: false, operation: OPERATION, code: 'invalid_sender' })
}

function senderNumber(value: string): string {
  const digits = phoneDigits(value)
  if (digits === undefined) throw senderError()
  return digits
}

function smsSender(value: string): string {
  const digits = phoneDigits(value)
  if (digits !== undefined) return digits
  if (!SMS_SENDER_ID.test(value.trim())) throw senderError()
  return value.trim()
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

/** Hands out send slots at least `intervalMs` apart; a burst queues up instead of running into HTTP 429. */
function createPacer(intervalMs: number, now: () => Date, wait: (milliseconds: number) => Promise<void>): () => Promise<void> {
  let nextSlot = 0
  return async () => {
    if (intervalMs <= 0) return
    const at = now().getTime()
    const delay = Math.max(0, nextSlot - at)
    nextSlot = Math.max(at, nextSlot) + intervalMs
    if (delay > 0) await wait(delay)
  }
}
