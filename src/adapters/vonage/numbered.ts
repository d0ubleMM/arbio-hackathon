import { createHash } from 'node:crypto'
import type { InboundChannelMessage } from '@core/contracts'
import { phoneDigits } from './phone'
import { singleLine, truncate, truncateAtWord } from './text'

/**
 * Numbered text replies: the fallback where reply buttons are not available (provider refuses interactive
 * content, SMS, interactive mode 'plain').
 *
 * The options go out as "1. Annehmen", "2. Ablehnen"; the craftsman answers "1". The adapter remembers, per
 * recipient, which ids the numbers stood for, and parseInbound turns a bare number from that sender into the
 * same quickReplyId a tapped button would have produced. So the engine sees one shape, whatever the channel.
 *
 * Only the latest numbered message per recipient is remembered (a "1" answers the newest question), for
 * as long as WhatsApp keeps the customer-care window open. Memory is per process.
 */

/** WhatsApp's customer-care window: free-form messages only within 24 hours of the user's last message. */
export const NUMBERED_REPLY_TTL_MS = 24 * 60 * 60 * 1000
/** More options than this are hard to answer by number on a phone. */
export const MAX_NUMBERED_OPTIONS = 9
/** Shown under the options. Arbio's craftsmen work in Berlin and Vienna; the job text itself is in their language. */
export const DEFAULT_NUMBERED_REPLY_HINT = 'Bitte mit der Nummer antworten / Reply with the number.'

/** "1", " 2.", "3)" — a reply that is only a number. */
const NUMBER_ONLY = /^\s*(\d{1,2})\s*[.)]?\s*$/

export interface QuickReply {
  id: string
  label: string
}

/**
 * The text followed by one numbered line per option and the hint, at most `maxLength` code units long.
 * When it does not fit, the text is shortened and never the options: a job whose numbers were cut off
 * cannot be answered.
 */
export function withNumberedOptions(text: string, quickReplies: QuickReply[], hint: string, maxLength: number = Number.POSITIVE_INFINITY): string {
  const shown = numberedOptions(quickReplies)
  if (shown.length === 0) return truncateAtWord(text, maxLength)
  const lines = shown.map((reply, index) => `${index + 1}. ${truncate(singleLine(reply.label), 60)}`)
  const footer = hint.trim().length > 0 ? `\n\n${hint.trim()}` : ''
  const suffix = `\n\n${lines.join('\n')}${footer}`
  const room = maxLength - suffix.length
  // Only with absurd limits; the caller's own length cap still applies then.
  if (room < 1) return `${text}${suffix}`
  return `${truncateAtWord(text, room)}${suffix}`
}

/** The options that get a number: labelled ones, at most MAX_NUMBERED_OPTIONS. */
export function numberedOptions(quickReplies: QuickReply[]): QuickReply[] {
  return quickReplies.filter((reply) => singleLine(reply.label).length > 0).slice(0, MAX_NUMBERED_OPTIONS)
}

interface Remembered {
  ids: string[]
  providerMessageId: string
  expiresAt: number
}

export interface NumberedReplyMemory {
  remember(toE164: string, quickReplies: QuickReply[], providerMessageId: string): void
  /**
   * Called after any other message reached this person: a later bare number answers that message (a
   * question of the agent, a job with buttons), not the older numbered options.
   */
  forget(toE164: string): void
  /** The message with quickReplyId filled in when it is a bare number answering the latest numbered message. */
  resolve(message: InboundChannelMessage): InboundChannelMessage
}

export function createNumberedReplyMemory(now: () => Date, ttlMs: number = NUMBERED_REPLY_TTL_MS): NumberedReplyMemory {
  const byRecipient = new Map<string, Remembered>()

  function prune(at: number): void {
    for (const [key, entry] of byRecipient) if (entry.expiresAt <= at) byRecipient.delete(key)
  }

  return {
    remember(toE164, quickReplies, providerMessageId) {
      const key = keyOf(toE164)
      const ids = numberedOptions(quickReplies).map((reply) => reply.id)
      if (key === undefined) return
      // Nothing numbered went out, but a message did: older numbers no longer apply.
      if (ids.length === 0) {
        byRecipient.delete(key)
        return
      }
      const at = now().getTime()
      prune(at)
      byRecipient.set(key, { ids, providerMessageId, expiresAt: at + ttlMs })
    },
    forget(toE164) {
      const key = keyOf(toE164)
      if (key !== undefined) byRecipient.delete(key)
    },
    resolve(message) {
      if (message.quickReplyId !== undefined || message.text === undefined || message.media !== undefined) return message
      const match = NUMBER_ONLY.exec(message.text)
      const key = keyOf(message.fromE164)
      if (match?.[1] === undefined || key === undefined) return message
      const entry = byRecipient.get(key)
      if (entry === undefined || entry.expiresAt <= now().getTime()) return message
      // A swipe-reply to some other message is about that message, not about the numbered options.
      if (message.replyToProviderMessageId !== undefined && message.replyToProviderMessageId !== entry.providerMessageId) return message
      const id = entry.ids[Number(match[1]) - 1]
      if (id === undefined) return message
      return { ...message, quickReplyId: id, replyToProviderMessageId: entry.providerMessageId }
    },
  }
}

/** Numbers are kept as a hash, so a memory dump does not list who was contacted. */
function keyOf(e164: string): string | undefined {
  const digits = phoneDigits(e164)
  return digits === undefined ? undefined : createHash('sha256').update(digits).digest('hex')
}
