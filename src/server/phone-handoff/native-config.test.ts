import { describe, expect, it } from 'vitest'
import { FIXED_NOW, TEST_SIGNATURE_SECRET, recordingLogger, utf8, webhookToken } from '@adapters/vonage/testing'
import { deskWhatsAppConfig, whatsappConfig } from '../whatsapp/provider'
import { nativeWhatsAppCallingConfig, phoneConfigFromEnv, validWebhook } from './provider'

const env = {
  ARBIO_WHATSAPP: '1',
  ARBIO_WHATSAPP_CALLING: '1',
  VONAGE_WHATSAPP_SANDBOX: '0',
  VONAGE_WHATSAPP_NUMBER: '+447700900042',
  VONAGE_APPLICATION_ID: 'aaaaaaaa-bbbb-cccc-dddd-0123456789ab',
  VONAGE_API_KEY: 'a1b2c3d',
  VONAGE_SIGNATURE_SECRET: TEST_SIGNATURE_SECRET,
  VONAGE_PRIVATE_KEY_PATH: '/fictional/key',
  PUBLIC_BASE_URL: 'https://desk.example.org/',
  ARBIO_WHATSAPP_CALLING_SIP_URI: 'sip:reception@pbx.example.org:5061;transport=tls;media=srtp',
}

describe('native WhatsApp calling configuration', () => {
  it.each([
    [undefined, true], ['operator', true], ['auto', true], ['Automatic', true], ['automatic', false],
  ] as const)('requires operator approval for call tickets with setting %s: %s', (setting, expected) => {
    const config = deskWhatsAppConfig({ ...env, ARBIO_WHATSAPP_CALL_TICKETS: setting }, recordingLogger())
    expect(config?.operatorFiling).toBe(expected)
  })

  it.each([
    { overrides: { VONAGE_WHATSAPP_SANDBOX: '1' }, reason: 'sandbox' },
    { overrides: { ARBIO_WHATSAPP_CALLING_SIP_URI: '' }, reason: 'not_configured' },
  ])('reports a disabled calling opt-in once on startup ($reason)', ({ overrides, reason }) => {
    const log = recordingLogger()
    const cfg = deskWhatsAppConfig({ ...env, ...overrides }, log)
    expect(cfg?.whatsappNumber).toBe('447700900042')
    expect(cfg?.nativeCalling).toBeUndefined()
    expect(log.entries).toEqual([{ level: 'warn', message: 'start.whatsapp_calling_disabled', fields: { reason } }])
  })

  it('only warns when an explicit native calling opt-in cannot be honored', () => {
    const log = recordingLogger()
    deskWhatsAppConfig({ ...env, ARBIO_WHATSAPP_CALLING: '0' }, log)
    deskWhatsAppConfig(env, log)
    expect(log.entries).toEqual([])
  })

  it('uses the enabled business sender and operator-provisioned internal SIP desk', () => {
    expect(whatsappConfig(env)?.nativeCalling).toEqual({
      number: '447700900042',
      origin: 'https://desk.example.org',
      signature: env.VONAGE_SIGNATURE_SECRET,
      apiKey: env.VONAGE_API_KEY,
      applicationId: env.VONAGE_APPLICATION_ID,
      endpoint: { type: 'sip', uri: env.ARBIO_WHATSAPP_CALLING_SIP_URI },
    })
    expect(phoneConfigFromEnv(env)).toBeUndefined()
  })

  it('uses a provisioned Client SDK user as an alternative destination', () => {
    const inputs = { ...env, ARBIO_WHATSAPP_CALLING_SIP_URI: '', ARBIO_WHATSAPP_CALLING_APP_USER: 'Berlin_Desk' }
    expect(whatsappConfig(inputs)?.nativeCalling?.endpoint).toEqual({ type: 'app', user: 'Berlin_Desk' })
  })

  it.each([
    { ARBIO_WHATSAPP_CALLING: '0' },
    { ARBIO_WHATSAPP_CALLING_SIP_URI: '', ARBIO_VOICE_NUMBER: '447700900041', ARBIO_BACKOFFICE_PHONE: '447700900043' },
    { ARBIO_WHATSAPP_CALLING_APP_USER: 'Berlin_Desk' },
    { ARBIO_WHATSAPP_CALLING_SIP_URI: '', ARBIO_WHATSAPP_CALLING_APP_USER: 'tel:+447700900043' },
    { ARBIO_WHATSAPP_CALLING_SIP_URI: 'tel:+447700900043' },
    { ARBIO_WHATSAPP_CALLING_SIP_URI: 'sip:447700900043@pbx.example.org' },
    { ARBIO_WHATSAPP_CALLING_SIP_URI: 'sip:desk@pbx.example.org;user=phone' },
    { ARBIO_WHATSAPP_CALLING_SIP_URI: 'sip:desk@pbx.example.org?Route=other' },
    { ARBIO_WHATSAPP_CALLING_SIP_URI: 'sip:desk@pbx.example.org:65536' },
    { ARBIO_WHATSAPP_CALLING_SIP_URI: 'sip:desk@pbx.example.org;transport=tls;transport=tcp' },
    { VONAGE_WHATSAPP_SANDBOX: '1' },
    { VONAGE_API_KEY: '' },
    { PUBLIC_BASE_URL: 'http://desk.example.org' },
    { PUBLIC_BASE_URL: 'https://admin:example@desk.example.org' },
    { PUBLIC_BASE_URL: 'https://desk.example.org/callback' },
  ])('keeps messaging available with an unprovisioned or invalid voice leg %#', (overrides) => {
    const messaging = whatsappConfig({ ...env, ...overrides })
    expect(messaging?.whatsappNumber).toBe('447700900042')
    expect(messaging?.nativeCalling).toBeUndefined()
  })

  it.each(['ARBIO_WHATSAPP', 'VONAGE_WHATSAPP_NUMBER', 'VONAGE_SIGNATURE_SECRET', 'VONAGE_APPLICATION_ID'])(
    'requires %s before enabling calling',
    (field) => expect(nativeWhatsAppCallingConfig({ ...env, [field]: '' })).toBeUndefined(),
  )
})

describe('signed Voice POSTs', () => {
  const cfg = nativeWhatsAppCallingConfig(env)!
  const pstn = phoneConfigFromEnv({ ...env, ARBIO_VOICE_NUMBER: '447700900041', ARBIO_BACKOFFICE_PHONE: '447700900043' })!
  const body = utf8('{"channel":"whatsapp","display_name":"Gästin"}')
  const now = FIXED_NOW.getTime()
  const bearer = (claims: Record<string, unknown>) => 'Bearer ' + webhookToken(body, { claims })

  it('accepts the provider’s optional application claim for native calls, retaining strict PSTN binding', () => {
    expect(validWebhook(bearer({}), body, cfg, now)).toBe(true)
    expect(validWebhook(bearer({ application_id: undefined }), body, cfg, now)).toBe(true)
    expect(validWebhook(bearer({}), body, pstn, now)).toBe(true)
    expect(validWebhook(bearer({ application_id: undefined }), body, pstn, now)).toBe(false)
  })

  it.each([
    { application_id: 'different-app' },
    { application_id: null },
    { application_id: undefined, api_key: 'different-account' },
    { application_id: undefined, iss: 'Other' },
    { application_id: undefined, iat: now / 1000 - 301 },
    { application_id: undefined, jti: '' },
  ])('rejects invalid native bindings or freshness %#', (claims) => {
    expect(validWebhook(bearer(claims), body, cfg, now)).toBe(false)
  })

  it('rejects an unsigned request, a different signer and a bytewise change', () => {
    expect(validWebhook(undefined, body, cfg, now)).toBe(false)
    const wrongSigner = webhookToken(body, { secret: 'different-fixture-secret' })
    expect(validWebhook('Bearer ' + wrongSigner, body, cfg, now)).toBe(false)
    expect(validWebhook(bearer({}), Buffer.concat([body, Buffer.from(' ')]), cfg, now)).toBe(false)
  })
})
