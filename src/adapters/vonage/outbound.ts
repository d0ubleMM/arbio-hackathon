import type { Logger, ResolvedOutbound } from '@core/contracts'
import { VonageError } from './errors'
import { phoneDigits } from './phone'
import { singleLine, truncate, truncateAtWord, uniqueLabels } from './text'

/**
 * Request bodies for POST /v1/messages (Messages API v1), built from ResolvedOutbound.
 *
 * Shapes confirmed against the OpenAPI document behind https://developer.vonage.com/en/api/messages
 * (version 1.22.0) and https://developer.vonage.com/en/messages/guides/working-with-whatsapp-interactive-messages :
 * - text:   { message_type: "text", text }
 * - image:  { message_type: "image", image: { url, caption? } }
 * - custom: { message_type: "custom", custom: { type: "interactive", interactive: { type: "button", ... } } }
 *   The custom object is handed to WhatsApp unchanged, so its inside follows Meta's reference for
 *   interactive reply buttons (header by link, body, up to three buttons, limits below).
 * `to` and `from` are E.164 numbers without a leading plus.
 */

export const WHATSAPP_LIMITS = {
  /** Vonage: text "limited to 4096 characters". */
  text: 4096,
  /** Vonage: image.caption maxLength 3000. */
  caption: 3000,
  /** Meta: interactive body text, "Maximum 1024 characters". */
  interactiveBody: 1024,
  /** Meta: "Supports up to 3 buttons." */
  buttons: 3,
  /** Meta: button label text, "Maximum 20 characters", unique within the message. */
  buttonTitle: 20,
  /** Meta: button id, "Maximum 256 characters". */
  buttonId: 256,
} as const

/** Vonage: SMS text "limited to 3200 characters". */
export const SMS_TEXT_LIMIT = 3200

export type InteractiveStyle = 'buttons' | 'plain'

export type MessageBody = Record<string, unknown>

export interface Route {
  /** Sender, digits only. */
  from: string
  /** Recipient, digits only. */
  to: string
}

const OPERATION = 'messages.send'

function invalid(code: string): VonageError {
  return new VonageError({ kind: 'invalid_request', retryable: false, operation: OPERATION, code })
}

/** "+49 151 1234567" -> "491511234567". The error names the field only, never the value. */
export function recipientNumber(toE164: string): string {
  const digits = phoneDigits(toE164)
  if (digits === undefined) throw invalid('invalid_recipient')
  return digits
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

export function whatsAppBody(content: ResolvedOutbound, route: Route, style: InteractiveStyle, logger: Logger): MessageBody {
  const envelope = { to: route.to, from: route.from, channel: 'whatsapp' }
  switch (content.kind) {
    case 'text':
      return { ...envelope, ...textPart(content.text, WHATSAPP_LIMITS.text) }
    case 'image':
      return { ...envelope, ...imagePart(content.imageUrl, content.caption) }
    case 'interactive':
      return { ...envelope, ...interactivePart(content, style, logger) }
  }
}

/** SMS carries text only: pictures become a link, quick replies become lines the recipient can answer in words. */
export function smsBody(content: ResolvedOutbound, route: Route): MessageBody {
  return { to: route.to, from: route.from, channel: 'sms', ...textPart(smsText(content), SMS_TEXT_LIMIT) }
}

function smsText(content: ResolvedOutbound): string {
  switch (content.kind) {
    case 'text':
      return content.text
    case 'image':
      return [content.caption, content.imageUrl].filter((part) => part !== undefined && part.length > 0).join('\n')
    case 'interactive':
      return [withOptionLines(content.text, content.quickReplies), content.imageUrl]
        .filter((part) => part !== undefined && part.length > 0)
        .join('\n')
  }
}

function textPart(text: string, limit: number): MessageBody {
  if (text.trim().length === 0) throw invalid('empty_text')
  return { message_type: 'text', text: truncateAtWord(text, limit) }
}

function imagePart(imageUrl: string, caption: string | undefined): MessageBody {
  if (!isHttpsUrl(imageUrl)) throw invalid('image_url_not_https')
  const image: Record<string, string> = { url: imageUrl }
  if (caption !== undefined && caption.trim().length > 0) image.caption = truncateAtWord(caption, WHATSAPP_LIMITS.caption)
  return { message_type: 'image', image }
}

type Interactive = Extract<ResolvedOutbound, { kind: 'interactive' }>

function interactivePart(content: Interactive, style: InteractiveStyle, logger: Logger): MessageBody {
  if (content.text.trim().length === 0) throw invalid('empty_text')
  const imageUrl = usableHeaderImage(content.imageUrl, logger)
  // A button message needs at least one button; without any the content is an ordinary message.
  if (style === 'plain' || content.quickReplies.length === 0) {
    const text = withOptionLines(content.text, content.quickReplies)
    return imageUrl === undefined ? textPart(text, WHATSAPP_LIMITS.text) : imagePart(imageUrl, text)
  }
  return buttonMessage(content.text, imageUrl, content.quickReplies, logger)
}

/** The header picture is optional. A link WhatsApp cannot fetch would sink the whole job message, so it is left out. */
function usableHeaderImage(imageUrl: string | undefined, logger: Logger): string | undefined {
  if (imageUrl === undefined || isHttpsUrl(imageUrl)) return imageUrl
  logger.warn('vonage interactive message sent without picture', { reason: 'image_url_not_https' })
  return undefined
}

function buttonMessage(
  text: string,
  imageUrl: string | undefined,
  quickReplies: Interactive['quickReplies'],
  logger: Logger,
): MessageBody {
  const interactive: Record<string, unknown> = {
    type: 'button',
    body: { text: bodyText(text, logger) },
    action: { buttons: replyButtons(quickReplies, logger) },
  }
  if (imageUrl !== undefined) interactive.header = { type: 'image', image: { link: imageUrl } }
  return { message_type: 'custom', custom: { type: 'interactive', interactive } }
}

function bodyText(text: string, logger: Logger): string {
  if (text.length > WHATSAPP_LIMITS.interactiveBody) {
    logger.warn('vonage interactive body truncated', { length: text.length, limit: WHATSAPP_LIMITS.interactiveBody })
  }
  return truncateAtWord(text, WHATSAPP_LIMITS.interactiveBody)
}

/** Ids pass through untouched (the engine encodes the ticket in them), so an unusable id is an error, never a cut. */
function replyButtons(quickReplies: Interactive['quickReplies'], logger: Logger): unknown[] {
  if (quickReplies.length > WHATSAPP_LIMITS.buttons) {
    logger.warn('vonage quick replies dropped', { given: quickReplies.length, limit: WHATSAPP_LIMITS.buttons })
  }
  const shown = quickReplies.slice(0, WHATSAPP_LIMITS.buttons)
  assertUsableIds(shown.map((reply) => reply.id))
  if (shown.some((reply) => singleLine(reply.label).length === 0)) throw invalid('quick_reply_label_empty')
  const titles = uniqueLabels(shown.map((reply) => reply.label), WHATSAPP_LIMITS.buttonTitle)
  return shown.map((reply, index) => ({ type: 'reply', reply: { id: reply.id, title: titles[index] } }))
}

function assertUsableIds(ids: string[]): void {
  if (ids.some((id) => id.length === 0)) throw invalid('quick_reply_id_empty')
  if (ids.some((id) => id.length > WHATSAPP_LIMITS.buttonId)) throw invalid('quick_reply_id_too_long')
  if (new Set(ids).size !== ids.length) throw invalid('quick_reply_id_duplicate')
}

/** The text followed by one line per option, for channels and modes without buttons. */
function withOptionLines(text: string, quickReplies: Interactive['quickReplies']): string {
  const lines = quickReplies.map((reply) => singleLine(reply.label)).filter((label) => label.length > 0)
  if (lines.length === 0) return text
  return `${text}\n\n${lines.map((label) => `• ${truncate(label, 60)}`).join('\n')}`
}
