import {enrolledCrew} from './crew-config'
import type {ContractorId} from '@core/contracts'
import { z } from 'zod'
import type { Logger, VonageConfig } from '@core/contracts'
import { createVonageAuth } from '@adapters/vonage/auth'
import { createWebhookVerifier } from '@adapters/vonage/webhook'
import { nativeWhatsAppCallingConfig, type NativeWhatsAppCallingConfig } from '../phone-handoff/provider'

export function digits(input: string) {
  return input.replace(/^\+/, '')
}
const number = /^[1-9]\d{6,14}$/
export type WhatsAppConfig = VonageConfig & {
  nativeCalling?: NativeWhatsAppCallingConfig
  operatorFiling?: boolean
  crewPhones?:ReadonlyMap<string,ContractorId>
  testPhone?: string
  testStay?: string
  testLanguage?: string
  joinPhrase?: string
}
export function whatsappConfig(env: NodeJS.ProcessEnv): WhatsAppConfig | undefined {
  if (env.ARBIO_WHATSAPP !== '1') return
  const sandbox = env.VONAGE_WHATSAPP_SANDBOX === '1'
  const sender = digits(env.VONAGE_WHATSAPP_NUMBER?.trim() || '')
  const signatureSecret = env.VONAGE_SIGNATURE_SECRET?.trim()
  const applicationId = env.VONAGE_APPLICATION_ID?.trim() ?? '',
    privateKeyPath = env.VONAGE_PRIVATE_KEY_PATH?.trim() ?? ''
  const apiKey = env.VONAGE_API_KEY?.trim(),
    apiSecret = env.VONAGE_API_SECRET?.trim()
  if (!number.test(sender) || !((sandbox && apiKey && apiSecret) || (applicationId && privateKeyPath)))
    throw Error('Configure the Vonage WhatsApp sender and credentials')
  if (!signatureSecret) throw Error('Configure VONAGE_SIGNATURE_SECRET for signed WhatsApp webhooks')
  const testPhone = digits(env.ARBIO_WHATSAPP_TEST_PHONE?.trim() || ''),
    testStay = env.ARBIO_WHATSAPP_TEST_STAY?.trim()
  const testLanguage = env.ARBIO_WHATSAPP_TEST_LANGUAGE?.trim()
  if (testLanguage && (!testPhone || !/^[a-z]{2}(?:-[A-Z]{2})?$/.test(testLanguage)))
    throw Error('Set a language tag for the designated sandbox handset')
  if ((testPhone || testStay) && !(sandbox && number.test(testPhone) && testStay))
    throw Error('A sandbox handset requires one explicit number and reservation')
  return {
    nativeCalling: nativeWhatsAppCallingConfig(env),
    operatorFiling: env.ARBIO_WHATSAPP_CALL_TICKETS !== 'automatic',
    crewPhones:enrolledCrew(env.ARBIO_WHATSAPP_CREW_PHONES,testPhone),
    applicationId,
    privateKeyPath,
    apiKey,
    apiSecret,
    whatsappNumber: sender,
    sandbox,
    signatureSecret,
    ...(sandbox && env.VONAGE_WHATSAPP_SANDBOX_JOIN ? { joinPhrase: env.VONAGE_WHATSAPP_SANDBOX_JOIN.trim() } : {}),
    ...(testPhone ? { testPhone, testStay, testLanguage } : {}),
  }
}
/** Optional transport: a configuration error disables its receiver and sender together. */
export function deskWhatsAppConfig(env: NodeJS.ProcessEnv, logger: Pick<Logger, 'warn'>): WhatsAppConfig | undefined {
  let config: WhatsAppConfig | undefined
  try {
    config = whatsappConfig(env)
  } catch {
    const reason = env.VONAGE_SIGNATURE_SECRET?.trim() ? 'invalid_configuration' : 'missing_signature_secret'
    logger.warn('start.whatsapp_disabled', { reason })
  }
  if (env.ARBIO_WHATSAPP_CALLING === '1' && !config?.nativeCalling)
    logger.warn('start.whatsapp_calling_disabled', { reason: env.VONAGE_WHATSAPP_SANDBOX === '1' ? 'sandbox' : 'not_configured' })
  return config
}

export class SendError extends Error {
  constructor(
    readonly certainty: 'retry' | 'rejected' | 'unknown',
    readonly status?: number,
  ) {
    super('WhatsApp submission ' + certainty)
  }
}
export function createWhatsAppProvider(config: WhatsAppConfig, logger: Logger, request: typeof fetch = fetch) {
  const clock = { logger, now: () => new Date() }
  const auth = createVonageAuth(config, clock)
  const verify = createWebhookVerifier(config, clock)
  const endpoint = config.sandbox
    ? 'https://messages-sandbox.nexmo.com/v1/messages'
    : 'https://api.nexmo.com/v1/messages'
  return {
    authorized(raw: Uint8Array, bearer: string) {
      return verify({ method: 'POST', url: '', headers: { authorization: bearer }, rawBody: raw })
    },
    async send(phone: string, body: string, ref: string) {
      const authorization =
        config.sandbox && config.apiKey && config.apiSecret
          ? 'Basic ' + Buffer.from(config.apiKey + ':' + config.apiSecret).toString('base64')
          : auth.apiAuthorization('whatsapp')
      let res: Response
      try {
        res = await request(endpoint, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
          headers: { authorization, 'content-type': 'application/json' },
          body: JSON.stringify({
            channel: 'whatsapp',
            from: config.whatsappNumber,
            to: phone,
            message_type: 'text',
            text: body,
            client_ref: ref,
          }),
        })
      } catch {
        throw new SendError('unknown')
      }
      if (!res.ok) {
        await res.body?.cancel()
        throw new SendError(res.status === 429 ? 'retry' : res.status >= 500 ? 'unknown' : 'rejected', res.status)
      }
      const result = z.object({ message_uuid: z.uuid() }).safeParse(await res.json().catch(() => null))
      if (!result.success) throw new SendError('unknown')
      return result.data.message_uuid
    },
  }
}
