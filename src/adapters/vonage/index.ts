/**
 * Vonage adapter: craftsmen are reached on WhatsApp (Messages API), guests are verified with one-time
 * codes (Verify v2). The module manifest asks for createVonageMessaging and createVonageVerification;
 * createVonageSms and withSendBudget are prepared extensions.
 *
 * Built on fetch and node:crypto rather than the installed @vonage/server-sdk; the reasons are in auth.ts.
 */
export {
  createVonageMessaging,
  createVonageSms,
  DEFAULT_INTERACTIVE_RETRY_AFTER_MS,
  MESSAGES_ENDPOINT,
  MESSAGES_SANDBOX_ENDPOINT,
  SANDBOX_SEND_INTERVAL_MS,
  SANDBOX_WHATSAPP_NUMBER,
} from './messaging'
export type {
  InteractiveMode,
  VonageMessagingChannel,
  VonageMessagingOptions,
  VonageSendInput,
  VonageSendResult,
  VonageSmsOptions,
} from './messaging'
export type { VonageChannelStatus } from './inbound'
export { createVonageVerification, verifyBrand, verifyLocale, VERIFY_CODE_LENGTH, VERIFY_ENDPOINT } from './verification'
export type { VonageVerificationOptions } from './verification'
export { withSendBudget } from './budget'
export type { BudgetedMessagingChannel } from './budget'
export { CreditExhaustedError, InteractiveRejectedError, SendBudgetExceededError, VonageError, isVonageError } from './errors'
export type { VonageErrorKind } from './errors'
export { SMS_TEXT_LIMIT, WHATSAPP_LIMITS } from './outbound'
export type { InteractiveStyle } from './outbound'
export { DEFAULT_NUMBERED_REPLY_HINT } from './numbered'
export { DEFAULT_MAX_MEDIA_BYTES, VONAGE_MEDIA_HOST_SUFFIXES, allowedMediaUrl } from './media'
export type { PrivateKeyReader } from './auth'
