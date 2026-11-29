import { describe, expect, it } from 'vitest'
import { createMockMessaging } from '@adapters/mock'
import { createDirectory } from '@server/directory'
import { buildTinyReference } from '@server/directory/test-support'
import { createRedactor, createSecretResolver } from '@server/security'
import { recordingLogger } from '@server/security/test-support'
import { loadConfig } from '@server/config'
import { MockRefusedError, selectAdapters } from './adapters'
import { createLiveAssets } from '../../../../live/src/index.ts'
import { createHarness, json } from '../test-support'
import { liveAssetsApp, liveLogger, liveOrigins, livePageCsp, type LiveAssets } from './live'
import { mockOutbox } from './outbox'

const SECRETS = { APP_SECRET: 'a'.repeat(40), PSEUDONYM_SECRET: 'b'.repeat(40), STAFF_PASSCODE: 'passcode-123' }

describe('adapter selection', () => {
  it('reports development adapters and unavailable local speech in demo mode', () => {
    const adapters = selectAdapters(loadConfig({ DEMO_MODE: '1' }), { logger: recordingLogger() })
    expect(adapters.report.map((choice) => [choice.port, choice.real])).toEqual([
      ['perception', false],
      ['decision', false],
      ['local_speech_input', false],
      ['speech', false],
      ['messaging', true],
      ['verification', false],
      ['analytics', false],
      ['tickets', true],
    ])
    expect(adapters.contractor.channel).toBe('web')
    expect(adapters.localSpeechToText).toBeUndefined()
    expect(adapters.lookup).toBeUndefined()
    expect(adapters.authenticity).toBeUndefined()
  })

  it('refuses mocks outside demo mode and names what is missing', () => {
    expect(() => selectAdapters(loadConfig(SECRETS), { logger: recordingLogger() })).toThrow(MockRefusedError)
    expect(() => selectAdapters(loadConfig({ ...SECRETS, GEMINI_API_KEY: 'k', GRADIUM_API_KEY: 'g' }), { logger: recordingLogger() })).toThrow(/analytics/)
  })

  it('uses the real adapter where the configuration exists', () => {
    const adapters = selectAdapters(loadConfig({ DEMO_MODE: '1', GEMINI_API_KEY: 'k', GRADIUM_API_KEY: 'g' }), { logger: recordingLogger() })
    expect(adapters.perception.ref.provider).toBe('gemini')
    expect(adapters.decision.ref).toEqual({ provider: 'gemini', model: 'gemini-decision-1' })
    expect(adapters.report.find((choice) => choice.port === 'speech')).toEqual({ port: 'speech', adapter: 'gradium', real: true })
    expect(JSON.stringify(adapters.report)).not.toContain('"k"')
  })

  it('switches on extensions by feature flag', () => {
    const demo = selectAdapters(loadConfig({ DEMO_MODE: '1', FEATURE_EXTERNAL_LOOKUP: '1', FEATURE_MEDIA_AUTHENTICITY: '1' }), { logger: recordingLogger() })
    expect(demo.lookup).toBeDefined()
    expect(demo.authenticity).toBeDefined()
    expect(demo.report.find((choice) => choice.port === 'lookup')?.real).toBe(false)
  })
})

describe('mock outbox', () => {
  it('names recipients by contractor id for clients and masks code-like digits', async () => {
    const reference = buildTinyReference()
    const directory = createDirectory(reference)
    const redactor = createRedactor({ directory, secrets: createSecretResolver(reference.secrets) })
    const channel = createMockMessaging()
    await channel.send({ toE164: '+491555550151', content: { kind: 'interactive', text: 'Code 482915 at the door', quickReplies: [{ id: 'yes', label: 'Accept' }] } })
    const forClients = mockOutbox(channel, directory, redactor, 'id')
    expect(forClients[0]).toMatchObject({ to: 'c_plumber', kind: 'interactive', quickReplies: ['Accept'] })
    expect(forClients[0]?.text).not.toContain('482915')
    expect(mockOutbox(channel, directory, redactor, 'address')[0]?.to).toBe('+491555550151')
  })
})

describe('live helpers', () => {
  it('accepts the public origin, and local ones only in demo mode', () => {
    expect(liveOrigins('https://demo.example.org', 8787, false)).toEqual(['https://demo.example.org'])
    expect(liveOrigins('http://localhost:8787', 8787, true)).toContain('http://localhost:5173')
  })

  it('passes only plain values of the live engine to the log', () => {
    const logger = recordingLogger()
    liveLogger(logger).warn('session ended', { sessionId: 's1', detail: { nested: true }, seconds: 3 })
    expect(logger.calls).toEqual([{ level: 'warn', message: 'live: session ended', fields: { sessionId: 's1', seconds: 3 } }])
  })
})

describe('live page mount', () => {
  const page = new TextEncoder().encode('<!doctype html><title>live</title>')
  const fake: LiveAssets & { asked: string[] } = {
    asked: [],
    async get(path) {
      this.asked.push(path)
      if (path === '') return { body: page, type: 'text/html; charset=utf-8' }
      if (path === 'app.js') return { body: new TextEncoder().encode('export {}'), type: 'text/javascript; charset=utf-8' }
      return null
    },
  }
  const csp = livePageCsp('https://demo.example.org', false)

  it('redirects /live to /live/ and keeps the token in the query', async () => {
    const response = await liveAssetsApp(fake, csp).fetch(new Request('http://localhost/live?token=abc&lang=de'))
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/live/?token=abc&lang=de')
  })

  it('serves what the live package returns, with the page policy, and 404 for null', async () => {
    const app = liveAssetsApp(fake, csp)
    const index = await app.fetch(new Request('http://localhost/live/?token=abc'))
    expect(index.status).toBe(200)
    expect(await index.text()).toContain('<title>live</title>')
    expect(index.headers.get('content-security-policy')).toBe(csp)
    expect(index.headers.get('cache-control')).toBe('no-store')
    const script = await app.fetch(new Request('http://localhost/live/app.js'))
    expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(script.headers.get('cache-control')).toBe('no-cache')
    expect((await app.fetch(new Request('http://localhost/live/ws'))).status).toBe(404)
    await app.fetch(new Request('http://localhost/live/vendor/a%20b.js'))
    expect(fake.asked).toEqual(['', 'app.js', 'ws', 'vendor/a%20b.js'])
  })

  it('keeps its own policy inside the app and gets the other security headers', async () => {
    const h = createHarness({ mount: [{ path: '/live', app: liveAssetsApp(fake, csp) }] })
    const response = await h.app.fetch(json('GET', '/live/'))
    expect(response.headers.get('content-security-policy')).toBe(csp)
    expect(response.headers.get('x-frame-options')).toBe('DENY')
    expect(response.headers.get('permissions-policy')).toContain('camera=(self)')
  })

  it('opens the policy for hand tracking always and for Vonage only with a room', () => {
    const plainCsp = livePageCsp('https://demo.example.org', false)
    expect(plainCsp).toContain("script-src 'self' 'wasm-unsafe-eval'")
    expect(plainCsp).toContain("connect-src 'self' wss://demo.example.org blob:")
    expect(plainCsp).toContain("worker-src 'self' blob:")
    expect(plainCsp).not.toContain('vonage')
    expect(plainCsp).not.toContain('unsafe-inline')
    const room = livePageCsp('https://demo.example.org', true)
    expect(room).toContain("script-src 'self' 'wasm-unsafe-eval' https://video.standard.vonage.com")
    expect(room).toMatch(/connect-src [^;]* https: wss:/)
    expect(room).toContain("media-src 'self' blob: mediastream:")
    expect(room).toContain("style-src 'self' 'unsafe-inline'")
    const demoCsp = livePageCsp('http://localhost:8787', false, liveOrigins('http://localhost:8787', 8787, true))
    expect(demoCsp).toContain('ws://localhost:8787')
    expect(demoCsp).toContain('ws://localhost:5173')
    expect(demoCsp).toContain('ws://127.0.0.1:8787')
  })

  it('serves the real live page and refuses paths outside its folders', async () => {
    const assets = createLiveAssets({ vonageJoiner: false, handModelUrl: null })
    const app = liveAssetsApp(assets, csp)
    const index = await app.fetch(new Request('http://localhost/live/'))
    expect(index.status).toBe(200)
    expect(index.headers.get('content-type')).toContain('text/html')
    expect(await index.text()).toContain('app.js')
    expect((await app.fetch(new Request('http://localhost/live/app.js'))).status).toBe(200)
    expect((await app.fetch(new Request('http://localhost/live/%2e%2e/src/index.ts'))).status).toBe(404)
    expect((await app.fetch(new Request('http://localhost/live/vendor/vonage-joiner.js'))).status).toBe(404)
  })
})
