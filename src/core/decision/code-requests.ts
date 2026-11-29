import type { CaseState, LocalizedText, VerificationPurpose } from '@core/contracts'
import { codeRequestLimitReached } from '@core/policy'
import { VERIFICATION_REASON } from './messages'
import { MESSAGES } from './reactions/messages'

/**
 * HOW MANY ONE-TIME CODES THE ASSISTANT HAS ASKED FOR IN A CASE.
 *
 * The case state keeps one entry per purpose (the latest request), so the count is read from the
 * conversation: every request of the assistant goes out with a sentence that says a code is on its way
 * (execute-office.ts runSystemAction, reactions/context.ts requestVerification). Those sentences, within the
 * policy's window, are the count.
 *
 * What this does not see: a code the guest asked for with "Send a new code" on their page. The engine counts
 * every code it sends and stops at the same limit (src/server/engine/io/outbound.ts), so the limit holds
 * either way; here it only decides whether the assistant announces another one.
 */

const texts = (text: LocalizedText): string[] => Object.values(text).filter((value): value is string => typeof value === 'string' && value !== '')

/** The sentences that announce a code for this purpose, in every language. */
function announcements(purpose: VerificationPurpose): string[] {
  return [...texts(VERIFICATION_REASON[purpose]), ...texts(MESSAGES.verificationSent)]
}

/** When the assistant announced a one-time code for this purpose in this case (ms). */
export function codeRequestTimes(c: CaseState, purpose: VerificationPurpose): number[] {
  const known = announcements(purpose)
  return c.transcript
    .filter(turn => turn.from === 'agent' && turn.historical !== true && known.some(text => turn.text.includes(text)))
    .map(turn => Date.parse(turn.at))
}

/** The assistant has asked for as many codes as the policy lets out within its window: no further one now. */
export function codeLimitReached(c: CaseState, purpose: VerificationPurpose, now: Date): boolean {
  return codeRequestLimitReached(codeRequestTimes(c, purpose), now.getTime())
}
