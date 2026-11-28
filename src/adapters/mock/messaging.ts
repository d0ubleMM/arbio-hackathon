import { z } from 'zod'
import {
  isoTime,
  type ChannelMediaRef,
  type ChannelStatus,
  type Clock,
  type InboundChannelMessage,
  type MockMessagingChannel,
  type ResolvedOutbound,
} from '@core/contracts'

/**
 * WhatsApp without WhatsApp: sends are recorded, inbound bodies are already-normalised message arrays (what
 * the demo and the day replayer hand to the engine), and media is whatever was registered under its URL.
 *
 * The mock has no provider and therefore nothing that could sign a webhook: verifyWebhook always answers false.
 * The day replayer and the dev route call engine.handleContractorMessages directly, so nothing legitimate posts
 * to the webhook route of a server that runs on this channel.
 */

export interface MockMessagingOptions {
  clock?: Clock
  channel?: 'whatsapp' | 'sms'
}

export interface MockMessaging extends MockMessagingChannel {
  /** Makes downloadMedia return these bytes for the URL. */
  registerMedia(url: string, bytes: Uint8Array, mime: string): void
}

const E164 = /^\+[1-9]\d{6,14}$/
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const MAX_TEXT = 4_096

const mediaSchema = z.strictObject({
  kind: z.enum(['image', 'audio', 'video', 'file']),
  url: z.string().min(1).max(2_048),
  mime: z.string().min(1).max(128).optional(),
})

const inboundSchema = z.strictObject({
  providerMessageId: z.string().min(1).max(256),
  fromE164: z.string().regex(E164),
  at: z.string().regex(ISO),
  text: z.string().max(MAX_TEXT).optional(),
  media: mediaSchema.optional(),
  quickReplyId: z.string().min(1).max(256).optional(),
  replyToProviderMessageId: z.string().min(1).max(256).optional(),
})

const statusSchema = z.strictObject({
  providerMessageId: z.string().min(1).max(256),
  status: z.enum(['submitted', 'delivered', 'read', 'rejected', 'undeliverable']),
  at: z.string().regex(ISO),
})

/** An array, a single entry or { messages: [...] }. */
function entriesOf(body: unknown, field: string): unknown[] {
  if (Array.isArray(body)) return body
  if (typeof body === 'object' && body !== null && field in body) {
    const inner: unknown = Reflect.get(body, field)
    return Array.isArray(inner) ? inner : []
  }
  return body === undefined || body === null ? [] : [body]
}

function toInbound(entry: unknown): InboundChannelMessage | undefined {
  const parsed = inboundSchema.safeParse(entry)
  if (!parsed.success) return undefined
  const { at, media, ...rest } = parsed.data
  const message: InboundChannelMessage = { ...rest, at: isoTime(new Date(at)) }
  if (media !== undefined) {
    const ref: ChannelMediaRef = { kind: media.kind, url: media.url, ...(media.mime === undefined ? {} : { mime: media.mime }) }
    message.media = ref
  }
  return message.text === undefined && message.media === undefined && message.quickReplyId === undefined ? undefined : message
}

function toStatus(entry: unknown): ChannelStatus | undefined {
  const parsed = statusSchema.safeParse(entry)
  return parsed.success ? { ...parsed.data, at: isoTime(new Date(parsed.data.at)) } : undefined
}

function copyContent(content: ResolvedOutbound): ResolvedOutbound {
  if (content.kind === 'interactive') return { ...content, quickReplies: content.quickReplies.map(reply => ({ ...reply })) }
  return { ...content }
}

const systemClock: Clock = { now: () => new Date() }

export function createMockMessaging(options: MockMessagingOptions = {}): MockMessaging {
  const clock = options.clock ?? systemClock
  const sent: { at: string; toE164: string; content: ResolvedOutbound; providerMessageId: string }[] = []
  const media = new Map<string, { bytes: Uint8Array; mime: string }>()
  let counter = 0

  return {
    channel: options.channel ?? 'whatsapp',

    async send({ toE164, content }) {
      counter += 1
      const providerMessageId = `mock-msg-${String(counter).padStart(6, '0')}`
      sent.push({ at: isoTime(clock.now()), toE164, content: copyContent(content), providerMessageId })
      return { providerMessageId }
    },

    verifyWebhook() {
      // Never true: an unverifiable request must not be taken for a craftsman's message (see the note above).
      return false
    },

    parseInbound(body) {
      return entriesOf(body, 'messages')
        .map(toInbound)
        .filter((message): message is InboundChannelMessage => message !== undefined)
    },

    parseStatus(body) {
      return entriesOf(body, 'statuses')
        .map(toStatus)
        .filter((status): status is ChannelStatus => status !== undefined)
    },

    async downloadMedia(ref) {
      const found = media.get(ref.url)
      if (found === undefined) throw new Error('mock messaging: no media registered for this URL')
      return { bytes: found.bytes.slice(), mime: found.mime }
    },

    registerMedia(url, bytes, mime) {
      media.set(url, { bytes: bytes.slice(), mime })
    },

    sent() {
      return sent.map(entry => ({ ...entry, content: copyContent(entry.content) }))
    },

    clear() {
      // The counter keeps running so that provider ids stay unique across a demo reset.
      sent.length = 0
    },
  }
}
