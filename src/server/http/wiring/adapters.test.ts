import { describe, expect, it } from 'vitest'
import { codeForRequestId } from '@adapters/mock'
import { recordingLogger } from '@server/security/test-support'
import { loadConfig } from '@server/config'
import { selectAdapters } from './adapters'

/** What the adapter selection guarantees for a demo that outsiders can reach (see also wiring.test.ts). */
describe('adapter selection for a reachable demo', () => {
  it('wires a contractor channel that refuses unverifiable webhooks, with the mock and with Vonage without a secret', () => {
    // Security audit access-1 / inbound-1 / inbound-2 / storage-1.
    const unsigned = { method: 'POST', url: 'https://demo.example.org/webhooks/vonage/inbound', headers: {}, rawBody: new TextEncoder().encode('[]') }
    const demo = selectAdapters(loadConfig({ DEMO_MODE: '1' }), { logger: recordingLogger() })
    expect(demo.contractor.verifyWebhook(unsigned)).toBe(false)
    const sandbox = selectAdapters(loadConfig({ DEMO_MODE: '1', VONAGE_APPLICATION_ID: 'app', VONAGE_PRIVATE_KEY_PATH: '/nonexistent.key' }), { logger: recordingLogger() })
    expect(sandbox.report.find((choice) => choice.port === 'messaging')).toEqual({ port: 'messaging', adapter: 'crew page', real: true })
    expect(sandbox.contractor.verifyWebhook(unsigned)).toBe(false)
    expect(sandbox.replayChannel.verifyWebhook(unsigned)).toBe(false)
  })

  it('draws mock one-time codes at random and shows them only through the local display', async () => {
    // Security audit models-6 / access-4 / inbound-16 / storage-13.
    const shown: string[] = []
    const logger = recordingLogger()
    const adapters = selectAdapters(loadConfig({ DEMO_MODE: '1' }), { logger }, { showMockCode: (line) => shown.push(line) })
    const input = { toE164: '+491555550151', channel: 'sms', locale: 'de', brand: 'Arbio' } as const
    const codes: string[] = []
    for (let i = 0; i < 6; i += 1) {
      const started = await adapters.verification.start(input)
      expect(started).toEqual({ requestId: started.requestId })
      const code = /(\d{6})\s*$/.exec(shown.at(-1) ?? '')?.[1] ?? ''
      expect(code).toMatch(/^\d{6}$/)
      codes.push(code)
      if (i > 0) expect(await adapters.verification.check({ requestId: started.requestId, code })).toEqual({ ok: true })
    }
    expect(shown).toHaveLength(6)
    // What the old mock would have answered for the first six requests of a process.
    expect(codes).not.toEqual(['mock-verify-000001', 'mock-verify-000002', 'mock-verify-000003', 'mock-verify-000004', 'mock-verify-000005', 'mock-verify-000006'].map(codeForRequestId))
    expect(new Set(codes).size).toBeGreaterThan(1)
    expect(JSON.stringify(logger.calls)).not.toContain(codes[0])
    expect(shown.join('')).not.toContain('+491555550151')
  })
})

it('uses Gradium for both speech recognition and playback whenever GRADIUM_API_KEY is configured', () => {
  const config = loadConfig({ DEMO_MODE: '1', LOCAL_WHISPER_MODEL: '/fixture/model.bin', GRADIUM_API_KEY: 'test-key' })
  const { localSpeechToText, speechToText, report } = selectAdapters(config, { logger: recordingLogger() })
  expect(localSpeechToText).toBeDefined()
  expect(report.find(x => x.port === 'speech')).toEqual({ port: 'speech', adapter: 'gradium', real: true })
  expect(speechToText.ref.provider).toBe('gradium')
  expect(localSpeechToText).not.toBe(speechToText)
})

it('leaves guest transcription unavailable when only remote speech is configured', () => {
  const config = loadConfig({ DEMO_MODE: '1', GRADIUM_API_KEY: 'test-key' })
  const { localSpeechToText, speechToText } = selectAdapters(config, { logger: recordingLogger() })
  expect(speechToText).toBeDefined()
  expect(localSpeechToText).toBeUndefined()
})
