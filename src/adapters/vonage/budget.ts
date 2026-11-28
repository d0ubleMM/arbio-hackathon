import type { Logger, MessagingChannel, ResolvedOutbound } from '@core/contracts'
import { SendBudgetExceededError, isVonageError } from './errors'

/**
 * Extension: a send budget around any MessagingChannel.
 *
 * The Messages API sandbox allows 100 messages per month and answers HTTP 429 once they are gone
 * (https://developer.vonage.com/en/messages/concepts/messages-api-sandbox). A rehearsal that burns through
 * them leaves nothing for the demo, so the wrapper refuses sends beyond `maxSends` before they reach the
 * provider. The count lives in memory: it starts again with the process and knows nothing of what other
 * processes on the same account send.
 *
 * The unit is the provider message, because that is what the sandbox counts. A job card with a picture
 * goes out as two messages (see outbound.ts), so it is reserved as two; when the wrapped channel reports
 * how many messages it really sent (acceptedMessages, as the Vonage channel does), the count is set to that.
 */

export interface BudgetedMessagingChannel extends MessagingChannel {
  /** Provider messages left before the budget refuses. */
  remainingSends(): number
}

export function withSendBudget(channel: MessagingChannel, maxSends: number, logger: Logger): BudgetedMessagingChannel {
  const limit = Number.isFinite(maxSends) ? Math.max(0, Math.floor(maxSends)) : 0
  let used = 0

  function reserve(units: number): void {
    if (used + units > limit) {
      logger.warn('send refused: send budget used up', { channel: channel.channel, maxSends: limit, remaining: limit - used })
      throw new SendBudgetExceededError(limit)
    }
    // Taken before the call, so that sends running in parallel cannot overshoot together.
    used += units
    if (used >= limit) logger.warn('send budget reached: further sends will be refused', { channel: channel.channel, maxSends: limit })
  }

  return {
    channel: channel.channel,
    async send(input) {
      const reserved = expectedMessages(input.content)
      reserve(reserved)
      try {
        const result = await channel.send(input)
        const actual = reportedMessages(result)
        if (actual !== undefined) used += actual - reserved
        return result
      } catch (error) {
        used -= refund(error, reserved)
        throw error
      }
    },
    verifyWebhook: (request) => channel.verifyWebhook(request),
    parseInbound: (body) => channel.parseInbound(body),
    parseStatus: (body) => channel.parseStatus(body),
    downloadMedia: (ref) => channel.downloadMedia(ref),
    remainingSends: () => Math.max(0, limit - used),
  }
}

/**
 * Interactive content with a picture can be two messages: the picture plus the button message, or the
 * picture plus a text too long for its caption. Reserved as two; the channel's own count corrects it.
 */
function expectedMessages(content: ResolvedOutbound): number {
  return content.kind === 'interactive' && content.imageUrl !== undefined ? 2 : 1
}

/** The number of provider messages a send result reports, if it reports one. */
function reportedMessages(result: object): number | undefined {
  if (!('acceptedMessages' in result)) return undefined
  const value = result.acceptedMessages
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

/**
 * Units a failed send gives back. Refused by the adapter's own checks (no HTTP status): nothing went out.
 * Refused by the provider: one unit back; with two messages planned the picture may have gone out first.
 * No readable answer (network, invalid response, anything unknown): nothing back, the message may be on
 * its way and count at the provider.
 */
function refund(error: unknown, reserved: number): number {
  if (!isVonageError(error) || error.kind === 'network' || error.kind === 'invalid_response') return 0
  return error.status === undefined ? reserved : 1
}
