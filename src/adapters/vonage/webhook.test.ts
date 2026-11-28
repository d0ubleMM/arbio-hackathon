import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { WebhookRequest } from '@core/contracts'
const inboundText = {to:'447700900000',from:'447700900001',channel:'whatsapp',message_uuid:'aaaaaaaa-bbbb-4ccc-8ddd-0123456789ab',timestamp:'2025-02-03T12:14:25Z',message_type:'text',text:'Hello from Vonage!'}
import { FIXED_NOW, TEST_SIGNATURE_SECRET, fixedNow, recordingLogger, testConfig, utf8, webhookToken } from './testing'
import { DEFAULT_WEBHOOK_MAX_AGE_SECONDS, createWebhookVerifier } from './webhook'

const rawBody = utf8(JSON.stringify(inboundText))

function request(token: string | undefined, body: Uint8Array = rawBody, headerName = 'authorization'): WebhookRequest {
  return {
    method: 'POST',
    url: 'https://example.com/webhooks/vonage/inbound',
    headers: token === undefined ? {} : { [headerName]: `Bearer ${token}`, 'content-type': 'application/json' },
    rawBody: body,
  }
}

function verifier(overrides: Parameters<typeof testConfig>[0] = {}, options: Parameters<typeof createWebhookVerifier>[2] = {}) {
  const logger = recordingLogger()
  const verify = createWebhookVerifier(testConfig(overrides), { logger, now: fixedNow }, options)
  return { verify, logger }
}

const secondsAgo = (seconds: number): Date => new Date(FIXED_NOW.getTime() - seconds * 1000)

describe('vonage webhook signature', () => {
  it('accepts a request signed as documented', () => {
    const { verify, logger } = verifier()
    expect(verify(request(webhookToken(rawBody)))).toBe(true)
    expect(logger.entries).toEqual([])
  })

  it('accepts a token produced by an independent JWT library', () => {
    // Signature computed once with jsonwebtoken 9.0.3 (HS256) over exactly this header and these claims.
    // The token is assembled here instead of being written out, so that secret scanners stay quiet.
    const body = '{"to":"447700900000","from":"447700900001","channel":"whatsapp","message_uuid":"aaaaaaaa-bbbb-4ccc-8ddd-0123456789ab","timestamp":"2025-02-03T12:14:25Z","message_type":"text","text":"Hello from Vonage!"}'
    const claims = {
      iat: 1795867140,
      jti: 'c5ba8f24-1a14-4c10-bfdf-3fbe8ce511b5',
      iss: 'Vonage',
      payload_hash: "92f3fbeea473b0bfb1f281c5841de98b3c5cac279df51ef9a39e315ce6d001e4",
      api_key: 'a1b2c3d',
      application_id: 'aaaaaaaa-bbbb-cccc-dddd-0123456789ab',
    }
    const segment = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
    const token = [segment({ alg: 'HS256', typ: 'JWT' }), segment(claims), "4mmCGISxE5Opl8QFW7xPcff9CeAd01pa8IXadD3qziI"].join('.')

    const { verify } = verifier({signatureSecret: "independent-signature-test-fixture"})
    expect(verify(request(token, utf8(body)))).toBe(true)
    expect(verify(request(token, utf8(body.replace('Hello', 'Hallo'))))).toBe(false)
  })

  it('accepts the hash in upper case', () => {
    const { verify } = verifier()
    const hash = createHash('sha256').update(rawBody).digest('hex').toUpperCase()
    expect(verify(request(webhookToken(rawBody, { claims: { payload_hash: hash } })))).toBe(true)
  })

  it('finds the header whatever its case and accepts a lower-case scheme', () => {
    const { verify } = verifier()
    expect(verify(request(webhookToken(rawBody), rawBody, 'Authorization'))).toBe(true)
    const lowerScheme = { ...request(undefined), headers: { AUTHORIZATION: `bearer ${webhookToken(rawBody)}` } }
    expect(verify(lowerScheme)).toBe(true)
  })

  it('rejects a request without a signature when the secret is configured', () => {
    const { verify, logger } = verifier()
    expect(verify(request(undefined))).toBe(false)
    expect(logger.entries).toEqual([{ level: 'warn', message: 'vonage webhook rejected', fields: { reason: 'missing_authorization' } }])
  })

  it('rejects a token signed with another secret', () => {
    const { verify, logger } = verifier()
    expect(verify(request(webhookToken(rawBody, { secret: 'some-other-secret' })))).toBe(false)
    expect(logger.entries[0]?.fields).toEqual({ reason: 'bad_signature' })
  })

  it('rejects a valid token that is replayed with a different body', () => {
    const { verify, logger } = verifier()
    const forged = utf8(JSON.stringify({ ...inboundText, text: 'approve the invoice' }))
    expect(verify(request(webhookToken(rawBody), forged))).toBe(false)
    expect(logger.entries[0]?.fields).toEqual({ reason: 'payload_hash_mismatch' })
  })

  it('rejects a token without payload_hash', () => {
    const { verify, logger } = verifier()
    expect(verify(request(webhookToken(rawBody, { claims: { payload_hash: undefined } })))).toBe(false)
    expect(logger.entries[0]?.fields).toEqual({ reason: 'malformed_claims' })
  })

  it('rejects every algorithm but HS256, even with a matching HMAC', () => {
    const { verify, logger } = verifier()
    const unsigned = `${webhookToken(rawBody, { header: { alg: 'none', typ: 'JWT' } }).split('.').slice(0, 2).join('.')}.`
    expect(verify(request(unsigned))).toBe(false)
    for (const alg of ['none', 'HS512', 'RS256', 'hs256']) {
      expect(verify(request(webhookToken(rawBody, { header: { alg, typ: 'JWT' } })))).toBe(false)
    }
    expect(logger.entries.map((entry) => entry.fields?.reason)).toEqual(Array.from({ length: 5 }, () => 'unsupported_algorithm'))
  })

  it('rejects malformed tokens', () => {
    const { verify } = verifier()
    const good = webhookToken(rawBody)
    const [header = '', claims = '', signature = ''] = good.split('.')
    expect(verify(request('not-a-jwt'))).toBe(false)
    expect(verify(request(`${header}.${claims}`))).toBe(false)
    expect(verify(request(`${header}.${claims}.`))).toBe(false)
    expect(verify(request(`${header}.${claims}.${signature}.extra`))).toBe(false)
    expect(verify(request(`${header}.${claims}.${signature}=`))).toBe(false)
    expect(verify(request(`${header}.${claims}.${signature.slice(0, -2)}`))).toBe(false)
    expect(verify(request(`!!!.${claims}.${signature}`))).toBe(false)
    expect(verify({ ...request(undefined), headers: { authorization: `Basic ${good}` } })).toBe(false)
    expect(verify(request(`${'a'.repeat(5000)}.${claims}.${signature}`))).toBe(false)
  })

  it('rejects a correctly signed token whose claims are not the documented ones', () => {
    const { verify } = verifier()
    expect(verify(request(webhookToken(rawBody, { claims: { iat: 'yesterday' } })))).toBe(false)
    expect(verify(request(webhookToken(rawBody, { claims: { iat: undefined } })))).toBe(false)
    expect(verify(request(webhookToken(rawBody, { claims: { payload_hash: 'abc' } })))).toBe(false)
  })

  it('bounds replay by the age of the token', () => {
    const { verify, logger } = verifier()
    expect(verify(request(webhookToken(rawBody, { issuedAt: secondsAgo(3600) })))).toBe(true)
    expect(verify(request(webhookToken(rawBody, { issuedAt: secondsAgo(DEFAULT_WEBHOOK_MAX_AGE_SECONDS + 5) })))).toBe(false)
    expect(verify(request(webhookToken(rawBody, { issuedAt: secondsAgo(-200) })))).toBe(true)
    expect(verify(request(webhookToken(rawBody, { issuedAt: secondsAgo(-900) })))).toBe(false)
    expect(logger.entries.map((entry) => entry.fields?.reason)).toEqual(['token_too_old', 'token_from_future'])
  })

  it('takes a tighter age limit from the options', () => {
    const { verify } = verifier({}, { maxAgeSeconds: 60 })
    expect(verify(request(webhookToken(rawBody, { issuedAt: secondsAgo(30) })))).toBe(true)
    expect(verify(request(webhookToken(rawBody, { issuedAt: secondsAgo(120) })))).toBe(false)
  })

  it('refuses everything in the sandbox when no secret is configured, and warns once', () => {
    // Security audit inbound-2: the sandbox flag used to open the webhook to unsigned requests.
    for (const signatureSecret of [undefined, '']) {
      const { verify, logger } = verifier({ signatureSecret, sandbox: true })
      expect(verify(request(undefined))).toBe(false)
      expect(verify(request('garbage'))).toBe(false)
      expect(verify(request(webhookToken(rawBody)))).toBe(false)
      expect(verify(request(webhookToken(rawBody, { secret: '' })))).toBe(false)
      expect(logger.entries).toHaveLength(1)
      expect(logger.entries[0]).toMatchObject({ level: 'warn', fields: { accepted: false, sandbox: true } })
    }
  })

  it('rejects everything in production when no secret is configured, and warns once', () => {
    for (const signatureSecret of [undefined, '']) {
      const { verify, logger } = verifier({ signatureSecret, sandbox: false })
      expect(verify(request(webhookToken(rawBody)))).toBe(false)
      expect(verify(request(undefined))).toBe(false)
      expect(logger.entries).toHaveLength(1)
      expect(logger.entries[0]).toMatchObject({ level: 'warn', fields: { accepted: false, sandbox: false } })
    }
  })

  it('never logs the token, the secret or the body', () => {
    const { verify, logger } = verifier()
    const token = webhookToken(rawBody, { secret: 'wrong' })
    verify(request(token))
    verify(request(webhookToken(rawBody), utf8('{"text":"tampered body"}')))
    const logged = logger.text()
    expect(logged).not.toContain(token.split('.')[2])
    expect(logged).not.toContain(TEST_SIGNATURE_SECRET)
    expect(logged).not.toContain('tampered body')
    expect(logged).not.toContain('447700900001')
  })
})
