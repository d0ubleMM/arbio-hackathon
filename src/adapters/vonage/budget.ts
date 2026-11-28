import type { Logger, MessagingChannel } from '@core/contracts'
import { SendBudgetExceededError, isVonageError } from './errors'

/**
 * Extension: a send budget around any MessagingChannel.
 *
 * The Messages API sandbox allows 100 messages per month and answers HTTP 429 once they are gone
 * (https://developer.vonage.com/en/messages/concepts/messages-api-sandbox). A rehearsal that burns through
 * them leaves nothing for the demo, so the wrapper refuses sends beyond `maxSends` before they reach the
 * provider. The count lives in memory: it starts again with the process and knows nothing of what other
 * processes on the same account send.
 */

export interface BudgetedMessagingChannel extends MessagingChannel {
  /** Sends left before the budget refuses. */
  remainingSends(): number
}

export function withSendBudget(channel: MessagingChannel, maxSends: number, logger: Logger): BudgetedMessagingChannel {
  const limit = Number.isFinite(maxSends) ? Math.max(0, Math.floor(maxSends)) : 0
  let used = 0

  function reserve(): void {
    if (used >= limit) {
      logger.warn('send refused: send budget used up', { channel: channel.channel, maxSends: limit })
      throw new SendBudgetExceededError(limit)
    }
    // Taken before the call, so that sends running in parallel cannot overshoot together.
    used += 1
    if (used === limit) logger.warn('send budget reached: further sends will be refused', { channel: channel.channel, maxSends: limit })
  }

  return {
    channel: channel.channel,
    async send(input) {
      reserve()
      try {
        return await channel.send(input)
      } catch (error) {
        if (providerDidNotTakeIt(error)) used -= 1
        throw error
      }
    },
    verifyWebhook: (request) => channel.verifyWebhook(request),
    parseInbound: (body) => channel.parseInbound(body),
    parseStatus: (body) => channel.parseStatus(body),
    downloadMedia: (ref) => channel.downloadMedia(ref),
    remainingSends: () => limit - used,
  }
}

/**
 * A refused or never-sent message gives its unit back. A send that got no readable answer keeps it: the
 * message may be on its way and count at the provider.
 */
function providerDidNotTakeIt(error: unknown): boolean {
  return isVonageError(error) && error.kind !== 'network' && error.kind !== 'invalid_response'
}
