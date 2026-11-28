/**
 * Vonage adapter: craftsmen are reached on WhatsApp (Messages API), guests are verified with one-time
 * codes (Verify v2). The module manifest asks for createVonageMessaging and createVonageVerification;
 * createVonageSms and withSendBudget are prepared extensions.
 *
 * Built on fetch and node:crypto rather than the installed @vonage/server-sdk; the reasons are in auth.ts.
 */
export { createVonageMessaging, createVonageSms, MESSAGES_ENDPOINT, MESSAGES_SANDBOX_ENDPOINT, SANDBOX_SEND_INTERVAL_MS } from './messaging'
export type { InteractiveMode, VonageMessagingOptions, VonageSmsOptions } from './messaging'
export { createVonageVerification, verifyBrand, verifyLocale, VERIFY_CODE_LENGTH, VERIFY_ENDPOINT } from './verification'
export type { VonageVerificationOptions } from './verification'
export { withSendBudget } from './budget'
export type { BudgetedMessagingChannel } from './budget'
export { SendBudgetExceededError, VonageError, isVonageError } from './errors'
export type { VonageErrorKind } from './errors'
export { SMS_TEXT_LIMIT, WHATSAPP_LIMITS } from './outbound'
export type { InteractiveStyle } from './outbound'
export { VONAGE_MEDIA_HOST_SUFFIXES, allowedMediaUrl } from './media'
export type { PrivateKeyReader } from './auth'
