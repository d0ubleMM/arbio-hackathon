import { describe, expect, it } from 'vitest'
import { ConfigError, loadConfig, loadConfigWithReport, MODEL_DEFAULTS } from './config'

const SECRETS = {
  APP_SECRET: 'a'.repeat(64),
  PSEUDONYM_SECRET: 'b'.repeat(64),
  STAFF_PASSCODE: 'correct-horse-battery',
}

describe('loadConfig outside demo mode', () => {
  it('requires the three secrets', () => {
    expect(() => loadConfig({})).toThrow(ConfigError)
    expect(() => loadConfig({ APP_SECRET: SECRETS.APP_SECRET, PSEUDONYM_SECRET: SECRETS.PSEUDONYM_SECRET })).toThrow(/STAFF_PASSCODE/)
  })

  it('refuses short secrets', () => {
    expect(() => loadConfig({ ...SECRETS, APP_SECRET: 'short' })).toThrow(/APP_SECRET/)
    expect(() => loadConfig({ ...SECRETS, STAFF_PASSCODE: '1234' })).toThrow(/STAFF_PASSCODE/)
  })

  it('reads server settings with defaults', () => {
    const config = loadConfig(SECRETS)
    expect(config.demoMode).toBe(false)
    expect(config.port).toBe(8787)
    expect(config.publicBaseUrl).toBe('http://localhost:8787')
    expect(config.dataDir).toBe('./var')
    expect(config.secrets).toEqual({ app: SECRETS.APP_SECRET, pseudonym: SECRETS.PSEUDONYM_SECRET, staffPasscode: SECRETS.STAFF_PASSCODE })
  })

  it('normalises the public base URL and rejects bad ones', () => {
    expect(loadConfig({ ...SECRETS, PUBLIC_BASE_URL: 'https://demo.example.org/' }).publicBaseUrl).toBe('https://demo.example.org')
    expect(() => loadConfig({ ...SECRETS, PUBLIC_BASE_URL: 'ftp://x.example' })).toThrow(ConfigError)
    expect(() => loadConfig({ ...SECRETS, PUBLIC_BASE_URL: 'not a url' })).toThrow(ConfigError)
    expect(() => loadConfig({ ...SECRETS, PORT: '70000' })).toThrow(/PORT/)
  })
})

describe('loadConfig in demo mode', () => {
  it('generates missing secrets and reports their names only', () => {
    const { config, generated } = loadConfigWithReport({ DEMO_MODE: '1' })
    expect(config.demoMode).toBe(true)
    expect(generated).toEqual(['APP_SECRET', 'PSEUDONYM_SECRET', 'STAFF_PASSCODE'])
    expect(config.secrets.app).toMatch(/^[0-9a-f]{64}$/)
    expect(config.secrets.pseudonym).toMatch(/^[0-9a-f]{64}$/)
    expect(config.secrets.app).not.toBe(config.secrets.pseudonym)
    expect(config.secrets.staffPasscode).toMatch(/^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/)
  })

  it('keeps configured secrets', () => {
    const { config, generated } = loadConfigWithReport({ DEMO_MODE: 'true', STAFF_PASSCODE: 'demo' })
    expect(config.secrets.staffPasscode).toBe('demo')
    expect(generated).toEqual(['APP_SECRET', 'PSEUDONYM_SECRET'])
  })

  it('generates different secrets on every start', () => {
    expect(loadConfig({ DEMO_MODE: '1' }).secrets.app).not.toBe(loadConfig({ DEMO_MODE: '1' }).secrets.app)
  })
})

describe('partner blocks', () => {
  it('are absent without their keys', () => {
    const config = loadConfig({ DEMO_MODE: '1' })
    expect(config.gemini).toBeUndefined()
    expect(config.gradium).toBeUndefined()
    expect(config.vonage).toBeUndefined()
    expect(config.clickhouse).toBeUndefined()
    expect(config.tavily).toBeUndefined()
    expect(config.localModel).toBeUndefined()
  })

  it('use the measured model defaults for Gemini', () => {
    const config = loadConfig({ DEMO_MODE: '1', GEMINI_API_KEY: 'key' })
    expect(config.gemini).toEqual({
      apiKey: 'key',
      modelFast: 'gemini-3.5-flash-lite',
      modelStrong: 'gemini-4-hydrogen',
      modelDecision: 'gemini-decision-1',
    })
    expect(MODEL_DEFAULTS.fast).toBe('gemini-3.5-flash-lite')
  })

  it('let the model names be overridden', () => {
    const config = loadConfig({ DEMO_MODE: '1', GEMINI_API_KEY: 'key', GEMINI_MODEL_FAST: 'f', GEMINI_MODEL_STRONG: 's', GEMINI_MODEL_DECISION: 'd' })
    expect(config.gemini).toMatchObject({ modelFast: 'f', modelStrong: 's', modelDecision: 'd' })
  })

  it('need every required variable', () => {
    const partial = loadConfig({ DEMO_MODE: '1', CLICKHOUSE_URL: 'https://ch.example', CLICKHOUSE_USER: 'u', LOCAL_MODEL_URL: 'http://127.0.0.1:11434' })
    expect(partial.clickhouse).toBeUndefined()
    expect(partial.localModel).toBeUndefined()
    const full = loadConfig({
      DEMO_MODE: '1',
      CLICKHOUSE_URL: 'https://ch.example',
      CLICKHOUSE_USER: 'u',
      CLICKHOUSE_PASSWORD: 'p',
      LOCAL_MODEL_URL: 'http://127.0.0.1:11434',
      LOCAL_MODEL_NAME: 'qwen',
      GRADIUM_API_KEY: 'g',
      TAVILY_API_KEY: 't',
    })
    expect(full.clickhouse).toEqual({ url: 'https://ch.example', username: 'u', password: 'p', database: 'default' })
    expect(full.localModel).toEqual({ url: 'http://127.0.0.1:11434', model: 'qwen' })
    expect(full.gradium).toEqual({ apiKey: 'g' })
    expect(full.tavily).toEqual({ apiKey: 't' })
  })

  it('build the Vonage block with the sandbox number by default', () => {
    expect(loadConfig({ DEMO_MODE: '1', VONAGE_APPLICATION_ID: 'app' }).vonage).toBeUndefined()
    const sandbox = loadConfig({ DEMO_MODE: '1', VONAGE_APPLICATION_ID: 'app', VONAGE_PRIVATE_KEY_PATH: '/k.pem', VONAGE_SIGNATURE_SECRET: 'sig' })
    expect(sandbox.vonage).toEqual({ applicationId: 'app', privateKeyPath: '/k.pem', whatsappNumber: '14157386102', sandbox: true, signatureSecret: 'sig' })
    const own = loadConfig({ DEMO_MODE: '1', VONAGE_APPLICATION_ID: 'app', VONAGE_PRIVATE_KEY_PATH: '/k.pem', VONAGE_SANDBOX: '0' })
    expect(own.vonage).toBeUndefined()
  })

  it('require the webhook signature secret for Vonage outside demo mode', () => {
    const vonage = { VONAGE_APPLICATION_ID: 'app', VONAGE_PRIVATE_KEY_PATH: '/k.pem' }
    // The sandbox adapter accepts unsigned webhooks when no secret is set: that must never reach production.
    expect(() => loadConfig({ ...SECRETS, ...vonage })).toThrow(/VONAGE_SIGNATURE_SECRET/)
    expect(loadConfig({ ...SECRETS, ...vonage, VONAGE_SIGNATURE_SECRET: 'sig' }).vonage?.signatureSecret).toBe('sig')
    expect(loadConfig({ DEMO_MODE: '1', ...vonage }).vonage?.signatureSecret).toBeUndefined()
  })
})

describe('optional partner settings', () => {
  it('read Gradium paths, Tavily domains, local model and local whisper settings', () => {
    const config = loadConfig({
      DEMO_MODE: '1',
      GRADIUM_API_KEY: 'g',
      GRADIUM_BASE_URL: 'https://eu.api.gradium.ai/api',
      GRADIUM_STT_PATH: '/post/speech/asr',
      TAVILY_API_KEY: 't',
      TAVILY_MANUFACTURER_DOMAINS: 'Vaillant=vaillant.de, Vaillant.AT; Miele=miele.de;',
      LOCAL_MODEL_URL: 'http://127.0.0.1:11434',
      LOCAL_MODEL_NAME: 'qwen',
      LOCAL_MODEL_API: 'ollama',
      LOCAL_MODEL_ALLOWED_HOSTS: 'gpu.lan, nas.lan',
      LOCAL_MODEL_TIMEOUT_MS: '9000',
      LOCAL_WHISPER_MODEL: '/models/ggml-base.bin',
    })
    expect(config.gradium).toEqual({ apiKey: 'g', baseUrl: 'https://eu.api.gradium.ai/api', speechToTextPath: '/post/speech/asr' })
    expect(config.tavily).toEqual({ apiKey: 't', manufacturerDomains: { Vaillant: ['vaillant.de', 'vaillant.at'], Miele: ['miele.de'] } })
    expect(config.localModel).toEqual({ url: 'http://127.0.0.1:11434', model: 'qwen', api: 'ollama', allowedHosts: ['gpu.lan', 'nas.lan'], timeoutMs: 9000 })
    expect(config.localWhisper).toEqual({ modelPath: '/models/ggml-base.bin' })
  })

  it('refuse malformed values', () => {
    for (const bad of ['{"vaillant":"vaillant.de"}', 'Vaillant', 'Vaillant=', '=vaillant.de', 'Vaillant=not a domain', ';']) {
      expect(() => loadConfig({ DEMO_MODE: '1', TAVILY_API_KEY: 't', TAVILY_MANUFACTURER_DOMAINS: bad })).toThrow(ConfigError)
    }
    expect(() => loadConfig({ DEMO_MODE: '1', LOCAL_MODEL_URL: 'u', LOCAL_MODEL_NAME: 'm', LOCAL_MODEL_API: 'grpc' })).toThrow(ConfigError)
    expect(() => loadConfig({ DEMO_MODE: '1', LOCAL_MODEL_URL: 'u', LOCAL_MODEL_NAME: 'm', LOCAL_MODEL_TIMEOUT_MS: '-1' })).toThrow(ConfigError)
  })
})

describe('feature flags', () => {
  it('are off unless switched on', () => {
    expect(loadConfig({ DEMO_MODE: '1' }).features).toEqual({
      liveInspection: false,
      voiceCall: false,
      externalLookup: false,
      localDecisionModel: false,
      mediaAuthenticity: false,
    })
  })

  it('read the FEATURE_ variables', () => {
    const config = loadConfig({ DEMO_MODE: '1', FEATURE_LIVE_INSPECTION: '1', FEATURE_VOICE_CALL: 'true', FEATURE_EXTERNAL_LOOKUP: '0', FEATURE_MEDIA_AUTHENTICITY: 'on' })
    expect(config.features).toEqual({
      liveInspection: true,
      voiceCall: true,
      externalLookup: false,
      localDecisionModel: false,
      mediaAuthenticity: true,
    })
  })
})
