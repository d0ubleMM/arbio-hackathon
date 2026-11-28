import type { Logger, ResolvedOutbound } from '@core/contracts'
import { VonageError } from './errors'
import { phoneDigits } from './phone'
import { numberedOptions, withNumberedOptions, type QuickReply } from './numbered'
import { singleLine, truncateAtWord, uniqueLabels } from './text'

/**
 * Request bodies for POST /v1/messages (Messages API v1), built from ResolvedOutbound.
 *
 * Shapes confirmed against the OpenAPI document behind https://developer.vonage.com/en/api/messages
 * (version 1.22.0) and https://developer.vonage.com/en/messages/guides/working-with-whatsapp-interactive-messages :
 * - text:   { message_type: "text", text }
 * - image:  { message_type: "image", image: { url, caption? } }
 * - custom: { message_type: "custom", custom: { type: "interactive", interactive: { type: "button", ... } } }
 *   The custom object is handed to WhatsApp unchanged, so its inside follows Meta's reference for
 *   interactive reply buttons (body, up to three buttons, limits below). No header is used (see whatsAppPlan).
 * `to` and `from` are E.164 numbers without a leading plus. The caller adds client_ref.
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

/**
 * What one send puts on the wire, in order. The id of the last message is the one returned to the caller
 * (a button tap or swipe-reply refers to it).
 */
export interface OutboundPlan {
  messages: MessageBody[]
  /** Set when the options went out as numbered lines: the caller remembers them to map a typed "1". */
  numbered?: QuickReply[]
  /** For a reply-button message: what to send instead when the provider refuses it (as numbered text). */
  fallback?: { message: MessageBody; numbered: QuickReply[] }
}

export interface PlanOptions {
  style: InteractiveStyle
  /** Line under numbered options. */
  hint: string
  logger: Logger
}

/**
 * WhatsApp. A job card with a picture goes out as two messages: the picture on its own, then the
 * interactive message with body and reply buttons. No Vonage source shows an interactive message with an
 * image header working in the sandbox (verify-vonage V2b), while plain images and button messages without a
 * header are both shown; two messages cost one more of the sandbox's 100 per month but do not hinge on an
 * undocumented combination.
 */
export function whatsAppPlan(content: ResolvedOutbound, route: Route, options: PlanOptions): OutboundPlan {
  const envelope = { to: route.to, from: route.from, channel: 'whatsapp' }
  const wrap = (part: MessageBody): MessageBody => ({ ...envelope, ...part })
  switch (content.kind) {
    case 'text':
      return { messages: [wrap(textPart(content.text, WHATSAPP_LIMITS.text))] }
    case 'image':
      return { messages: [wrap(imagePart(content.imageUrl, content.caption))] }
    case 'interactive':
      return interactivePlan(content, options, wrap)
  }
}

/** SMS carries text only: pictures become a link, quick replies become numbered lines. */
export function smsPlan(content: ResolvedOutbound, route: Route, options: PlanOptions): OutboundPlan {
  const message = (text: string): MessageBody => ({ to: route.to, from: route.from, channel: 'sms', ...textPart(text, SMS_TEXT_LIMIT) })
  switch (content.kind) {
    case 'text':
      return { messages: [message(content.text)] }
    case 'image':
      return { messages: [message(joinLines(content.caption === undefined ? undefined : truncateAtWord(content.caption, smsRoom(content.imageUrl)), content.imageUrl))] }
    case 'interactive': {
      if (content.text.trim().length === 0) throw invalid('empty_text')
      assertDistinctIds(content.quickReplies)
      const numbered = numberedOptions(content.quickReplies)
      // The link and the options are what the recipient acts on, so the text gives way first.
      const text = joinLines(withNumberedOptions(content.text, numbered, options.hint, smsRoom(content.imageUrl)), content.imageUrl)
      return numbered.length > 0 ? { messages: [message(text)], numbered } : { messages: [message(text)] }
    }
  }
}

/** Characters left for the text of an SMS that ends with this link on its own line. */
function smsRoom(link: string | undefined): number {
  return link === undefined ? SMS_TEXT_LIMIT : Math.max(1, SMS_TEXT_LIMIT - link.length - 1)
}

function joinLines(...parts: (string | undefined)[]): string {
  return parts.filter((part): part is string => part !== undefined && part.length > 0).join('\n')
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

function interactivePlan(content: Interactive, options: PlanOptions, wrap: (part: MessageBody) => MessageBody): OutboundPlan {
  if (content.text.trim().length === 0) throw invalid('empty_text')
  const imageUrl = usableHeaderImage(content.imageUrl, options.logger)
  // A button message needs at least one button; without any the content is an ordinary message.
  if (content.quickReplies.length === 0) return { messages: numberedMessages(content.text, [], imageUrl, options.hint).map(wrap) }
  assertDistinctIds(content.quickReplies)
  const numbered = numberedOptions(content.quickReplies)
  if (numbered.length < content.quickReplies.length) {
    options.logger.warn('vonage quick replies dropped', { given: content.quickReplies.length, limit: numbered.length })
  }
  const unfit = options.style === 'buttons' ? whyNotButtons(content) : undefined
  if (unfit !== undefined) options.logger.warn('vonage quick replies sent as numbered text', { reason: unfit })
  if (options.style === 'plain' || unfit !== undefined) return { messages: numberedMessages(content.text, numbered, imageUrl, options.hint).map(wrap), numbered }
  const buttons = wrap(buttonMessage(content.text, content.quickReplies, options.logger))
  const fallback = { message: wrap(textPart(withNumberedOptions(content.text, numbered, options.hint, WHATSAPP_LIMITS.text), WHATSAPP_LIMITS.text)), numbered }
  const messages = imageUrl === undefined ? [buttons] : [wrap(imagePart(imageUrl, undefined)), buttons]
  return { messages, fallback }
}

/**
 * Reply buttons cannot carry this content without losing part of it: more options than WhatsApp's three
 * buttons, or a brief longer than the button body allows. Dropping an option or cutting the craftsman's
 * brief is worse than numbered replies, which carry up to nine options and 4096 characters.
 */
function whyNotButtons(content: Interactive): string | undefined {
  if (content.quickReplies.length > WHATSAPP_LIMITS.buttons) return 'too_many_options'
  if (content.text.length > WHATSAPP_LIMITS.interactiveBody) return 'body_too_long'
  return undefined
}

/**
 * Numbered options in one picture with caption when they fit the caption, otherwise the picture first
 * and then the full text: the brief is not cut to the caption limit.
 */
function numberedMessages(text: string, numbered: QuickReply[], imageUrl: string | undefined, hint: string): MessageBody[] {
  const full = withNumberedOptions(text, numbered, hint)
  if (imageUrl !== undefined && full.length <= WHATSAPP_LIMITS.caption) return [imagePart(imageUrl, full)]
  const message = textPart(withNumberedOptions(text, numbered, hint, WHATSAPP_LIMITS.text), WHATSAPP_LIMITS.text)
  return imageUrl === undefined ? [message] : [imagePart(imageUrl, undefined), message]
}

/** The picture is optional. A link WhatsApp cannot fetch would sink the whole job message, so it is left out. */
function usableHeaderImage(imageUrl: string | undefined, logger: Logger): string | undefined {
  if (imageUrl === undefined || isHttpsUrl(imageUrl)) return imageUrl
  logger.warn('vonage interactive message sent without picture', { reason: 'image_url_not_https' })
  return undefined
}

function buttonMessage(text: string, quickReplies: Interactive['quickReplies'], logger: Logger): MessageBody {
  const interactive = {
    type: 'button',
    body: { text: bodyText(text, logger) },
    action: { buttons: replyButtons(quickReplies, logger) },
  }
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
  assertDistinctIds(shown)
  if (shown.some((reply) => reply.id.length > WHATSAPP_LIMITS.buttonId)) throw invalid('quick_reply_id_too_long')
  if (shown.some((reply) => singleLine(reply.label).length === 0)) throw invalid('quick_reply_label_empty')
  const titles = uniqueLabels(shown.map((reply) => reply.label), WHATSAPP_LIMITS.buttonTitle)
  return shown.map((reply, index) => ({ type: 'reply', reply: { id: reply.id, title: titles[index] } }))
}

/** A reply must map back to exactly one option, whether it comes as a tap or as a typed number. */
function assertDistinctIds(quickReplies: QuickReply[]): void {
  const ids = quickReplies.map((reply) => reply.id)
  if (ids.some((id) => id.length === 0)) throw invalid('quick_reply_id_empty')
  if (new Set(ids).size !== ids.length) throw invalid('quick_reply_id_duplicate')
}
