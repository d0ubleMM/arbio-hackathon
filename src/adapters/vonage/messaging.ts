import { z } from 'zod'
import type { AdapterDeps, MessagingChannel, ResolvedOutbound, VonageConfig } from '@core/contracts'
import { createVonageAuth, type PrivateKeyReader } from './auth'
import { VonageError, isVonageError } from './errors'
import { callApi, type Fetch } from './http'
import { parseInboundMessages, parseStatusUpdates, type ParsedChannel } from './inbound'
import { createMediaDownloader } from './media'
import { recipientNumber, smsBody, whatsAppBody, type InteractiveStyle, type MessageBody, type Route } from './outbound'
import { phoneDigits } from './phone'
import { createWebhookVerifier } from './webhook'

/**
 * WhatsApp (and, prepared, SMS) through the Vonage Messages API v1.
 *
 * Endpoints, from https://developer.vonage.com/en/messages/concepts/messages-api-sandbox and the API
 * reference: production POST https://api.nexmo.com/v1/messages, sandbox POST
 * https://messages-sandbox.nexmo.com/v1/messages; both answer 202 { message_uuid }. The sandbox takes one
 * message per second and 100 per month (HTTP 429 beyond that), has no templates and no SMS. Its sender
 * number is shown in the dashboard and belongs in config.whatsappNumber.
 */

export const MESSAGES_ENDPOINT = 'https://api.nexmo.com/v1/messages'
export const MESSAGES_SANDBOX_ENDPOINT = 'https://messages-sandbox.nexmo.com/v1/messages'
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
   *   same content is sent once more as a plain message. Whether the sandbox takes interactive messages is
   *   not documented, and a job that arrives without buttons beats a job that does not arrive.
   * - 'buttons': reply buttons only; a refusal is an error.
   * - 'plain': always an ordinary picture or text message with the options listed as lines. The craftsman
   *   then answers in words.
   */
  interactive?: InteractiveMode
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
  body: (content: ResolvedOutbound, route: Route, style: InteractiveStyle) => MessageBody
  interactive: InteractiveMode
  minSendIntervalMs: number
}

const acceptedSchema = z.object({ message_uuid: z.string().min(1).max(128) })

export function createVonageMessaging(config: VonageConfig, deps: AdapterDeps, options: VonageMessagingOptions = {}): MessagingChannel {
  return createChannel(config, deps, options, {
    channel: 'whatsapp',
    endpoint: config.sandbox ? MESSAGES_SANDBOX_ENDPOINT : MESSAGES_ENDPOINT,
    sender: () => senderNumber(config.whatsappNumber),
    body: (content, route, style) => whatsAppBody(content, route, style, deps.logger),
    interactive: options.interactive ?? 'auto',
    minSendIntervalMs: options.minSendIntervalMs ?? (config.sandbox ? SANDBOX_SEND_INTERVAL_MS : 0),
  })
}

/** Extension: plain SMS through the same API. The sandbox has no SMS, so this always talks to production. */
export function createVonageSms(config: VonageConfig, deps: AdapterDeps, options: VonageSmsOptions = {}): MessagingChannel {
  return createChannel(config, deps, options, {
    channel: 'sms',
    endpoint: MESSAGES_ENDPOINT,
    sender: () => smsSender(options.from ?? config.whatsappNumber),
    body: smsBody,
    interactive: 'plain',
    minSendIntervalMs: options.minSendIntervalMs ?? 0,
  })
}

function createChannel(config: VonageConfig, deps: AdapterDeps, options: VonageMessagingOptions, spec: ChannelSpec): MessagingChannel {
  const fetchImpl = options.fetch ?? deps.fetch ?? fetch
  // Real time on purpose (not deps.clock): token times and webhook age are compared with the provider's clock.
  const now = options.now ?? (() => new Date())
  const auth = createVonageAuth(config, { logger: deps.logger, now }, options.readPrivateKey)
  const pace = createPacer(spec.minSendIntervalMs, now, options.sleep ?? sleep)
  const inboundDeps = { logger: deps.logger, now: () => deps.clock?.now() ?? now() }

  async function post(body: MessageBody): Promise<{ providerMessageId: string }> {
    const authorization = auth.apiAuthorization(OPERATION)
    await pace()
    const response = await callApi(
      fetchImpl,
      { operation: OPERATION, method: 'POST', url: spec.endpoint, authorization, body, timeoutMs: options.requestTimeoutMs },
      now,
    )
    const accepted = acceptedSchema.safeParse(response.json)
    // The message may be on its way although the answer is unreadable, so this is not retried.
    if (!accepted.success) throw new VonageError({ kind: 'invalid_response', retryable: false, operation: OPERATION, status: response.status })
    return { providerMessageId: accepted.data.message_uuid }
  }

  async function deliver(toE164: string, content: ResolvedOutbound): Promise<{ providerMessageId: string }> {
    const route = { to: recipientNumber(toE164), from: spec.sender() }
    try {
      return await post(spec.body(content, route, spec.interactive === 'plain' ? 'plain' : 'buttons'))
    } catch (error) {
      if (spec.interactive !== 'auto' || !isRefusedButtonMessage(error, content)) throw error
      deps.logger.warn('vonage interactive message refused, sending it as a plain message', { status: error.status, code: error.code })
      return post(spec.body(content, route, 'plain'))
    }
  }

  return {
    channel: spec.channel,
    async send({ toE164, content }) {
      try {
        const sent = await deliver(toE164, content)
        deps.logger.info('vonage message accepted', { channel: spec.channel, contentKind: content.kind })
        return sent
      } catch (error) {
        if (isVonageError(error)) deps.logger.warn('vonage send failed', { ...error.logFields(), channel: spec.channel, contentKind: content.kind })
        throw error
      }
    },
    verifyWebhook: createWebhookVerifier(config, { logger: deps.logger, now }, {
      maxAgeSeconds: options.webhookMaxAgeSeconds,
      clockSkewSeconds: options.webhookClockSkewSeconds,
    }),
    parseInbound: (body) => parseInboundMessages(body, spec.channel, inboundDeps),
    parseStatus: (body) => parseStatusUpdates(body, spec.channel, inboundDeps),
    downloadMedia: createMediaDownloader(
      { fetch: fetchImpl, logger: deps.logger, authorization: () => auth.mediaAuthorization() },
      { maxBytes: options.maxMediaBytes, timeoutMs: options.mediaTimeoutMs },
    ),
  }
}

/**
 * True only for a button message that the provider itself turned down as invalid: then nothing was sent
 * and the plain form is worth a try. Errors without an HTTP status are our own checks, and after a timeout
 * or a server error the first message may be on its way.
 */
function isRefusedButtonMessage(error: unknown, content: ResolvedOutbound): error is VonageError {
  if (content.kind !== 'interactive' || content.quickReplies.length === 0) return false
  return isVonageError(error) && error.kind === 'invalid_request' && error.status !== undefined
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
