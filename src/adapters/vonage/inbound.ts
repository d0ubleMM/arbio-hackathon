import { z } from 'zod'
import { isoTime, type ChannelMediaRef, type ChannelStatus, type InboundChannelMessage, type IsoTime, type Logger } from '@core/contracts'
import { safeCode, scrubDetail } from './errors'
import { toE164 } from './phone'

/**
 * Inbound message and status webhooks of the Messages API v1, parsed against closed schemas.
 *
 * Field names confirmed against the OpenAPI document behind https://developer.vonage.com/en/api/messages
 * (webhooks "inbound-message" and "message-status", version 1.22.0):
 * common fields message_uuid, from, to, channel, timestamp (ISO 8601), message_type, and for a quoted
 * message context.message_uuid; per type text | image.url | audio.url | video.url | file.url |
 * reply.{id,title} (interactive button or list) | button.{payload,text} (template quick reply).
 * Everything a webhook says is untrusted: only the fields named in the schemas below are read.
 */

export type ParsedChannel = 'whatsapp' | 'sms'

const MAX_TEXT = 8192

const messageId = z.string().min(1).max(128)

const envelopeSchema = z.object({
  channel: z.string().max(32),
  // Missing in the documented inbound SMS example; SMS is text only, so it defaults to "text" there.
  message_type: z.string().max(32).optional(),
  message_uuid: messageId,
  from: z.string().min(1).max(64),
  // A broken timestamp or context must not cost us the message itself.
  timestamp: z.string().max(64).optional().catch(undefined),
  context: z.object({ message_uuid: messageId }).optional().catch(undefined),
  whatsapp: z
    .object({ sender: z.object({ wa_id: z.string().max(64).optional() }).optional() })
    .optional()
    .catch(undefined),
})

/**
 * `caption` is documented for MMS only; WhatsApp captions are accepted in the same place if they come.
 * The URL only has to be an https URL here. Whether it may be fetched is decided at download time
 * (media.ts), where the host is checked against the provider's.
 */
const mediaSchema = z.object({
  url: z.string().max(2048).refine(isHttpsUrl),
  caption: z.string().max(MAX_TEXT).optional(),
})

const textSchema = z.object({ text: z.string().max(MAX_TEXT) })
const replySchema = z.object({ reply: z.object({ id: z.string().min(1).max(512), title: z.string().max(256).optional() }) })
/** A Flows button carries an object payload; only the string payload of a template quick reply is an id. */
const buttonSchema = z.object({ button: z.object({ payload: z.string().min(1).max(512), text: z.string().max(256).optional() }) })

/** message_type and the name of the property that holds the attachment are the same word. */
const MEDIA_KINDS = ['image', 'audio', 'video', 'file'] as const
type MediaKind = (typeof MEDIA_KINDS)[number]

const anyObjectSchema = z.record(z.string(), z.unknown())

const statusSchema = z.object({
  channel: z.string().max(32),
  message_uuid: messageId,
  status: z.enum(['submitted', 'delivered', 'read', 'rejected', 'undeliverable']),
  timestamp: z.string().max(64).optional().catch(undefined),
  // Set by this adapter at send time (messaging.ts); anything else of that name is dropped, not trusted.
  client_ref: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/).optional().catch(undefined),
  error: z
    .object({ type: z.string().max(256).optional(), title: z.string().max(256).optional() })
    .optional()
    .catch(undefined),
})

const isoDateTime = z.iso.datetime({ offset: true })

/**
 * ChannelStatus plus what the Messages API adds: the client_ref given at send time ("present in every
 * message status") and, for rejected or undeliverable messages, the provider's error code, e.g. "1340"
 * (outside the 24-hour customer-care window). Both are closed tokens, never free text.
 */
export interface VonageChannelStatus extends ChannelStatus {
  clientRef?: string
  errorCode?: string
}

type Content = Pick<InboundChannelMessage, 'text' | 'media' | 'quickReplyId'>

export interface InboundDeps {
  logger: Logger
  /** Used only when the provider's timestamp is missing or unreadable. */
  now: () => Date
}

/** One webhook carries one message. Anything that does not match the schemas yields an empty array. */
export function parseInboundMessages(body: unknown, channel: ParsedChannel, deps: InboundDeps): InboundChannelMessage[] {
  const raw = decodeBody(body)
  const envelope = envelopeSchema.safeParse(raw)
  if (!envelope.success || envelope.data.channel !== channel) return []
  const content = readContent(messageType(channel, envelope.data.message_type), raw)
  if (content === undefined) return []

  const fromE164 = toE164(envelope.data.from) ?? toE164(envelope.data.whatsapp?.sender?.wa_id ?? '')
  if (fromE164 === undefined) {
    // "from" can be a WhatsApp business-scoped user id; without a phone number nobody can be looked up.
    deps.logger.warn('vonage inbound message dropped', { reason: 'sender_not_a_phone_number', channel })
    return []
  }
  const message: InboundChannelMessage = {
    providerMessageId: envelope.data.message_uuid,
    fromE164,
    at: toIsoTime(envelope.data.timestamp, deps.now),
    ...content,
  }
  const quoted = envelope.data.context?.message_uuid
  if (quoted !== undefined) message.replyToProviderMessageId = quoted
  return [message]
}

export function parseStatusUpdates(body: unknown, channel: ParsedChannel, deps: InboundDeps): VonageChannelStatus[] {
  const status = statusSchema.safeParse(decodeBody(body))
  if (!status.success || status.data.channel !== channel) return []
  const failed = status.data.status === 'rejected' || status.data.status === 'undeliverable'
  // The documented example carries an error object on every status; only a failure's error means something.
  const errorCode = failed ? safeCode(status.data.error?.type?.split('#')[1]) : undefined
  if (failed) {
    deps.logger.warn('vonage message not delivered', {
      channel,
      status: status.data.status,
      code: errorCode,
      detail: scrubDetail(status.data.error?.title),
    })
  }
  const parsed: VonageChannelStatus = {
    providerMessageId: status.data.message_uuid,
    status: status.data.status,
    at: toIsoTime(status.data.timestamp, deps.now),
  }
  if (status.data.client_ref !== undefined) parsed.clientRef = status.data.client_ref
  if (errorCode !== undefined) parsed.errorCode = errorCode
  return [parsed]
}

/** SMS is text and nothing else; a picture message would arrive on the "mms" channel. */
function messageType(channel: ParsedChannel, declared: string | undefined): string | undefined {
  if (channel === 'sms') return declared === undefined || declared === 'text' ? 'text' : undefined
  return declared
}

function readContent(type: string | undefined, raw: unknown): Content | undefined {
  if (type === 'text') return textContent(raw)
  if (type === 'reply') return replyContent(raw)
  if (type === 'button') return buttonContent(raw)
  const kind = MEDIA_KINDS.find((candidate) => candidate === type)
  return kind === undefined ? undefined : mediaContent(kind, raw)
}

function textContent(raw: unknown): Content | undefined {
  const parsed = textSchema.safeParse(raw)
  return parsed.success && parsed.data.text.length > 0 ? { text: parsed.data.text } : undefined
}

function replyContent(raw: unknown): Content | undefined {
  const parsed = replySchema.safeParse(raw)
  if (!parsed.success) return undefined
  return withText({ quickReplyId: parsed.data.reply.id }, parsed.data.reply.title)
}

function buttonContent(raw: unknown): Content | undefined {
  const parsed = buttonSchema.safeParse(raw)
  if (!parsed.success) return undefined
  return withText({ quickReplyId: parsed.data.button.payload }, parsed.data.button.text)
}

function mediaContent(kind: MediaKind, raw: unknown): Content | undefined {
  const container = anyObjectSchema.safeParse(raw)
  if (!container.success) return undefined
  const parsed = mediaSchema.safeParse(container.data[kind])
  if (!parsed.success) return undefined
  const media: ChannelMediaRef = { kind, url: parsed.data.url }
  return withText({ media }, parsed.data.caption)
}

function withText(content: Content, text: string | undefined): Content {
  return text !== undefined && text.length > 0 ? { ...content, text } : content
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

function toIsoTime(value: string | undefined, now: () => Date): IsoTime {
  const valid = value !== undefined && isoDateTime.safeParse(value).success
  return isoTime(valid ? new Date(value) : now())
}

/** The HTTP layer may hand over the parsed object, the JSON text or the raw bytes. */
function decodeBody(body: unknown): unknown {
  if (typeof body === 'string') return parseJson(body)
  if (body instanceof Uint8Array) return parseJson(Buffer.from(body).toString('utf8'))
  return body
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}
