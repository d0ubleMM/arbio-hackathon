import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { HttpDeps } from '@core/contracts'
import { createVonageAuth } from '../../adapters/vonage/auth'
import { phoneDigits } from '../../adapters/vonage/phone'

export const NATIVE_MEDIA_PATH = '/voice/whatsapp/media'

export interface PhoneConfig {
  origin: string
  number: string
  desk: string
  extension?: string
  apiKey: string
  signature: string
  applicationId: string
  privateKeyPath: string
}

export interface NativeWhatsAppCallingConfig {
  number: string
  origin: string
  signature: string
  apiKey: string
  applicationId: string
  endpoint: { type: 'sip'; uri: string } | { type: 'app'; user: string }
}

function httpsOrigin(value: string | undefined) {
  if (!value || !URL.canParse(value)) return
  const url = new URL(value)
  if (url.protocol === 'https:' && url.href === url.origin + '/') return url.origin
}

// Only named desks or short internal extensions. SIP headers and dial-through URI parameters are excluded.
function deskEndpoint(sip?: string, user?: string): NativeWhatsAppCallingConfig['endpoint'] | undefined {
  if (user && !sip && /^[a-z\d][\w.-]{0,99}$/i.test(user)) return { type: 'app', user }
  if (!sip || user || sip.length > 512) return
  const [address, ...parameters] = sip.split(';')
  const match = /^sip:([a-z\d_.-]+)@([a-z\d.-]+|\[[a-f\d:]+\])(?::(\d{1,5}))?$/i.exec(address)
  if (!match || !URL.canParse('https://' + match[2]) || (match[3] && (+match[3] === 0 || +match[3] > 65535))) return
  if (!/[a-z]/i.test(match[1]) && !/^\d{1,6}$/.test(match[1])) return
  if (parameters.some((p) => !/^(?:transport=(?:tls|tcp|udp)|media=srtp)$/.test(p))) return
  if (new Set(parameters.map((p) => p.split('=')[0])).size !== parameters.length) return
  return { type: 'sip', uri: sip }
}

export function nativeWhatsAppCallingConfig(env: Record<string, string | undefined>): NativeWhatsAppCallingConfig | undefined {
  if (env.ARBIO_WHATSAPP !== '1' || env.ARBIO_WHATSAPP_CALLING !== '1' || (env.VONAGE_WHATSAPP_SANDBOX ?? '0') !== '0') return
  const number = (env.VONAGE_WHATSAPP_NUMBER?.trim() || '').replace(/^\+/, '')
  const origin = httpsOrigin(env.PUBLIC_BASE_URL)
  const apiKey = env.VONAGE_API_KEY?.trim()
  const signature = env.VONAGE_SIGNATURE_SECRET?.trim()
  const applicationId = env.VONAGE_APPLICATION_ID?.trim()
  const endpoint = deskEndpoint(env.ARBIO_WHATSAPP_CALLING_SIP_URI?.trim(), env.ARBIO_WHATSAPP_CALLING_APP_USER?.trim())
  if (!/^[1-9]\d{6,14}$/.test(number) || !origin || !apiKey || !signature || !applicationId || !endpoint) return
  return { number, origin, signature, apiKey, applicationId, endpoint }
}

export function phoneConfigFromEnv(env: Record<string, string | undefined>): PhoneConfig | undefined {
  if (!env.ARBIO_VOICE_NUMBER && !env.ARBIO_BACKOFFICE_PHONE) return
  const number = phoneDigits(env.ARBIO_VOICE_NUMBER ?? ''),
    desk = phoneDigits(env.ARBIO_BACKOFFICE_PHONE ?? '')
  const origin = httpsOrigin(env.PUBLIC_BASE_URL)
  const extension = env.ARBIO_BACKOFFICE_EXTENSION?.trim()
  if (
    !number ||
    !desk ||
    number === desk ||
    !origin ||
    !env.VONAGE_API_KEY ||
    !env.VONAGE_SIGNATURE_SECRET ||
    !env.VONAGE_APPLICATION_ID ||
    !env.VONAGE_PRIVATE_KEY_PATH ||
    (extension && !/^\d{1,12}$/.test(extension))
  )
    return
  return {
    number,
    desk,
    extension,
    origin,
    apiKey: env.VONAGE_API_KEY,
    signature: env.VONAGE_SIGNATURE_SECRET,
    applicationId: env.VONAGE_APPLICATION_ID,
    privateKeyPath: env.VONAGE_PRIVATE_KEY_PATH,
  }
}
export function validWebhook(token: string | undefined, body: string | Uint8Array, config: PhoneConfig | NativeWhatsAppCallingConfig, now: number) {
  if (!token || token.length > 6000 || !token.startsWith('Bearer ')) return false
  const parts = token.slice(7).split('.')
  if (parts.length !== 3 || parts.some((p) => !/^[a-zA-Z0-9_-]+$/.test(p))) return false
  const expected = createHmac('sha256', config.signature)
    .update(parts[0] + '.' + parts[1])
    .digest()
  const actual = Buffer.from(parts[2], 'base64url')
  if (actual.length !== expected.length || !timingSafeEqual(expected, actual)) return false
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString()),
      p = JSON.parse(Buffer.from(parts[1], 'base64url').toString())
    return (
      header.alg === 'HS256' &&
      p.iss === 'Vonage' &&
      p.api_key === config.apiKey &&
      (p.application_id === config.applicationId || ('endpoint' in config && p.application_id === undefined)) &&
      typeof p.jti === 'string' &&
      p.jti.length > 0 &&
      Number.isInteger(p.iat) &&
      Math.abs(now / 1000 - p.iat) <= 300 &&
      p.payload_hash === createHash('sha256').update(body).digest('hex')
    )
  } catch {
    return false
  }
}
const uuid = /^(?:[\da-f]{32}|[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/i
export const legId = z.string().regex(uuid)
const fileHosts = new Set(['api.nexmo.com', 'api-us.nexmo.com', 'api-eu.nexmo.com', 'api-ap.nexmo.com'])
export function fileUrl(value: unknown) {
  if (typeof value !== 'string' || !URL.canParse(value)) return
  const url = new URL(value)
  if (
    url.protocol === 'https:' &&
    fileHosts.has(url.hostname) &&
    !url.port &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.pathname.startsWith('/v1/files/') &&
    uuid.test(url.pathname.slice('/v1/files/'.length))
  )
    return url.href
}
export class CallbackRejected extends Error {}

/** The caller supplies the case's verified handset and a server-generated UUID. No callback URLs come from clients. */
export function phoneProvider(config: PhoneConfig, deps: Pick<HttpDeps, 'logger' | 'clock'>, send = fetch) {
  const auth = createVonageAuth(config, { logger: deps.logger, now: () => deps.clock.now() })
  const authHeader = () => {
    const h = auth.mediaAuthorization()
    if (!h) throw Error('Phone provider unavailable')
    return h
  }
  return {
    async dialGuest(number: string, call: string): Promise<string> {
      if (
        phoneDigits(number) !== number ||
        !legId.safeParse(call).success ||
        number === config.desk ||
        number === config.number
      )
        throw new CallbackRejected('Invalid callback destination')
      const authorization = auth.mediaAuthorization()
      if (!authorization) throw new CallbackRejected('Voice application credentials unavailable')
      const hook = config.origin + '/api/phone/' + call
      const response = await send('https://api.nexmo.com/v1/calls', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify({
          to: [{ type: 'phone', number }],
          from: { type: 'phone', number: config.number },
          answer_url: [hook + '/callback-answer'],
          answer_method: 'POST',
          event_url: [hook + '/callback-event'],
          event_method: 'POST',
          ringing_timer: 40,
          length_timer: 3600,
        }),
      })
      if ([400, 401, 403, 404, 422, 429].includes(response.status))
        throw new CallbackRejected('Voice provider rejected the request')
      if (!response.ok) throw Error('Voice provider submission unconfirmed')
      const leg = z.object({ uuid: legId }).safeParse(await response.json())
      if (!leg.success) throw Error('Voice provider submission unconfirmed')
      return leg.data.uuid
    },
    async transcript(url: string): Promise<unknown> {
      if (!fileUrl(url)) throw Error('Invalid transcript reference')
      const response = await send(url, {
        headers: { authorization: authHeader() },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      })
      if (!response.ok || !response.body) throw Error('Transcript unavailable')
      const parts: Buffer[] = []
      let count = 0
      for await (const chunk of response.body) {
        count += chunk.length
        if (count > 5 * 1024 * 1024) throw Error('Transcript too large')
        parts.push(Buffer.from(chunk))
      }
      return JSON.parse(Buffer.concat(parts).toString())
    },
    async hangup(uuid: string) {
      if (!legId.safeParse(uuid).success) throw Error('Invalid call leg')
      const response = await send('https://api.nexmo.com/v1/calls/' + uuid, {
        method: 'PUT',
        redirect: 'error',
        headers: { authorization: authHeader(), 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'hangup' }),
        signal: AbortSignal.timeout(5000),
      })
      if (!response.ok && response.status !== 404) throw Error('Call release unavailable')
    },
  }
}
export type PhoneProvider = ReturnType<typeof phoneProvider>
