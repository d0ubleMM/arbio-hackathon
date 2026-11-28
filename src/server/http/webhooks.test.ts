import { describe, expect, it } from 'vitest'
import type { HttpDeps, MessagingChannel } from '@core/contracts'
import { createMockMessaging } from '@adapters/mock'
import { createVonageMessaging } from '@adapters/vonage'
import { TEST_SIGNATURE_SECRET, utf8, webhookToken } from '@adapters/vonage/testing'
import { createApp } from './app'
import { createFakeChannel, createHarness, GOOD_SIGNATURE, type Harness } from './test-support'

/**
 * The contractor webhook is the one route an outsider can use to speak as a craftsman. These tests pin down
 * that a request nobody can verify is never accepted: not from the mock channel, not from Vonage without a
 * signature secret, and not at all when no provider is configured.
 */

/** A request on this machine: loopback socket, no proxy headers (the replayer, the dev page, curl). */
const LOCAL_ENV = { incoming: { socket: { remoteAddress: '127.0.0.1' } } }
/** The same socket as seen through cloudflared: the tunnel adds the caller's address and a ray id. */
const TUNNEL = { 'cf-connecting-ip': '203.0.113.9', 'cf-ray': '8f0c1d2e3a4b5c6d-TXL', 'x-forwarded-for': '203.0.113.9' }

const VONAGE_ENV = { VONAGE_APPLICATION_ID: 'app', VONAGE_PRIVATE_KEY_PATH: '/nonexistent.key' }
const VONAGE_CONFIG = { applicationId: 'app', privateKeyPath: '/nonexistent.key', whatsappNumber: '14157386102' }
const CONTRACTOR = '+491555550151'
const FORGED = JSON.stringify([{ providerMessageId: 'forged-1', fromE164: CONTRACTOR, at: '2026-11-28T12:00:00.000Z', text: 'Erledigt.' }])
const VONAGE_BODY = JSON.stringify({
  channel: 'whatsapp',
  message_type: 'text',
  message_uuid: 'aaaaaaaa-bbbb-4ccc-8ddd-0123456789ab',
  from: CONTRACTOR.slice(1),
  to: '14157386102',
  text: 'Erledigt.',
  timestamp: '2026-11-28T12:00:00Z',
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 15))

function appWith(h: Harness, contractorChannel: MessagingChannel) {
  const deps: HttpDeps = { ...h.deps, contractorChannel }
  return createApp(deps, { pingMs: 50, webDistDir: '/nonexistent-web-dist' })
}

function post(route: 'inbound' | 'status', body: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost/webhooks/vonage/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body })
}

const contractorCalls = (h: Harness) => h.engine.calls.filter((call) => call.method === 'handleContractorMessages')

describe('contractor webhook with the mock channel (demo without a provider)', () => {
  it('refuses a forged craftsman message that arrives through the tunnel', async () => {
    const h = createHarness()
    const app = appWith(h, createMockMessaging())
    const response = await app.fetch(post('inbound', FORGED, TUNNEL), LOCAL_ENV)
    expect(response.status).toBe(401)
    await settle()
    expect(contractorCalls(h)).toEqual([])
  })

  it('refuses the same request made on this machine: nothing legitimate posts to the mock webhook', async () => {
    const h = createHarness()
    const app = appWith(h, createMockMessaging())
    expect((await app.fetch(post('inbound', FORGED), LOCAL_ENV)).status).toBe(401)
    expect((await app.fetch(post('status', '[]'), LOCAL_ENV)).status).toBe(401)
    await settle()
    expect(contractorCalls(h)).toEqual([])
  })

  it('refuses the status route through the tunnel as well', async () => {
    const h = createHarness()
    const app = appWith(h, createMockMessaging())
    const status = JSON.stringify([{ providerMessageId: 'mock-msg-000001', status: 'read', at: '2026-11-28T12:00:00.000Z' }])
    expect((await app.fetch(post('status', status, TUNNEL), LOCAL_ENV)).status).toBe(401)
    expect(h.logger.calls.some((call) => call.message === 'http.delivery_status')).toBe(false)
  })
})

describe('contractor webhook without a provider configuration', () => {
  it('does not ask the channel at all, whatever the request carries and wherever it comes from', async () => {
    const h = createHarness()
    const body = '{"messages":["Erledigt."]}'
    const outside = await h.app.fetch(post('inbound', body, { ...TUNNEL, 'x-test-signature': GOOD_SIGNATURE }), LOCAL_ENV)
    const local = await h.app.fetch(post('inbound', body, { host: 'localhost:8787', 'x-test-signature': GOOD_SIGNATURE }), LOCAL_ENV)
    const noSocket = await h.app.fetch(post('status', '{}', { 'x-test-signature': GOOD_SIGNATURE }), {})
    expect([outside.status, local.status, noSocket.status]).toEqual([401, 401, 401])
    await settle()
    expect(h.channel.verified).toEqual([])
    expect(contractorCalls(h)).toEqual([])
  })

  it('refuses before it reads the body', async () => {
    const h = createHarness()
    const huge = 'x'.repeat(300 * 1024)
    expect((await h.app.fetch(post('inbound', huge, TUNNEL), LOCAL_ENV)).status).toBe(401)
  })

  it('flags refused requests at most once per interval and without any of their content', async () => {
    const h = createHarness()
    for (let i = 0; i < 3; i += 1) await h.app.fetch(post('inbound', FORGED, TUNNEL), LOCAL_ENV)
    expect(h.engine.events.map((event) => event.payload)).toEqual([
      { type: 'security.flagged', kind: 'webhook_signature_invalid', detail: 'vonage_inbound' },
    ])
    expect(h.logger.calls.filter((call) => call.message === 'http.webhook_unverifiable').map((call) => call.fields)).toEqual(
      Array.from({ length: 3 }, () => ({ route: 'vonage_inbound', reason: 'no_provider' })),
    )
    expect(JSON.stringify(h.logger.calls)).not.toContain(CONTRACTOR)
  })
})

describe('contractor webhook with Vonage but no signature secret', () => {
  it('refuses an unsigned request in sandbox mode, through the tunnel and on this machine', async () => {
    const h = createHarness({ env: VONAGE_ENV })
    expect(h.deps.config.vonage?.sandbox).toBe(true)
    expect(h.deps.config.vonage?.signatureSecret).toBeUndefined()
    const app = appWith(h, createVonageMessaging({ ...VONAGE_CONFIG, sandbox: true }, { logger: h.logger }))
    expect((await app.fetch(post('inbound', VONAGE_BODY, TUNNEL), LOCAL_ENV)).status).toBe(401)
    expect((await app.fetch(post('inbound', VONAGE_BODY), LOCAL_ENV)).status).toBe(401)
    await settle()
    expect(contractorCalls(h)).toEqual([])
  })

  it('refuses even when the channel itself would say yes', async () => {
    const h = createHarness({ env: VONAGE_ENV })
    const lenient = createFakeChannel()
    lenient.verifyWebhook = (request) => {
      lenient.verified.push(request)
      return true
    }
    const app = appWith(h, lenient)
    expect((await app.fetch(post('inbound', '{"messages":["Erledigt."]}', TUNNEL), LOCAL_ENV)).status).toBe(401)
    expect((await app.fetch(post('status', '{}', TUNNEL), LOCAL_ENV)).status).toBe(401)
    await settle()
    expect(lenient.verified).toEqual([])
    expect(contractorCalls(h)).toEqual([])
  })
})

describe('contractor webhook with Vonage and a signature secret', () => {
  const env = { ...VONAGE_ENV, VONAGE_SIGNATURE_SECRET: TEST_SIGNATURE_SECRET }

  function signedApp() {
    const h = createHarness({ env })
    const channel = createVonageMessaging({ ...VONAGE_CONFIG, sandbox: true, signatureSecret: TEST_SIGNATURE_SECRET }, { logger: h.logger, clock: h.clock })
    return { h, app: appWith(h, channel) }
  }

  it('accepts a signed message through the tunnel and hands it to the engine', async () => {
    const { h, app } = signedApp()
    const token = webhookToken(utf8(VONAGE_BODY), { issuedAt: h.clock.now() })
    const response = await app.fetch(post('inbound', VONAGE_BODY, { ...TUNNEL, authorization: `Bearer ${token}` }), LOCAL_ENV)
    expect(response.status).toBe(200)
    await settle()
    expect(contractorCalls(h)).toHaveLength(1)
    expect(JSON.stringify(contractorCalls(h)[0]?.input)).toContain(CONTRACTOR)
  })

  it('refuses the same body unsigned or signed with another secret', async () => {
    const { h, app } = signedApp()
    const forged = webhookToken(utf8(VONAGE_BODY), { issuedAt: h.clock.now(), secret: 'guessed-secret-0123456789abcdef0123' })
    expect((await app.fetch(post('inbound', VONAGE_BODY, TUNNEL), LOCAL_ENV)).status).toBe(401)
    expect((await app.fetch(post('inbound', VONAGE_BODY, { ...TUNNEL, authorization: `Bearer ${forged}` }), LOCAL_ENV)).status).toBe(401)
    await settle()
    expect(contractorCalls(h)).toEqual([])
  })
})
