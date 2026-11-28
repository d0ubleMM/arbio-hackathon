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

describe('loadConfig for a server that is reachable from outside', () => {
  const PUBLIC = { DEMO_MODE: '1', PUBLIC_BASE_URL: 'https://demo.example.org' }

  it('refuses a short configured passcode in demo mode too', () => {
    // Security audit access-3 / storage-2: a four-character passcode behind a tunnel falls to guessing within hours.
    for (const STAFF_PASSCODE of ['1', '1234', 'demo', 'arbio26']) {
      expect(() => loadConfig({ ...PUBLIC, STAFF_PASSCODE })).toThrow(ConfigError)
      expect(() => loadConfig({ ...PUBLIC, STAFF_PASSCODE })).toThrow(/STAFF_PASSCODE must be at least 8 characters/)
    }
    expect(loadConfig({ ...PUBLIC, STAFF_PASSCODE: 'arbio-26' }).secrets.staffPasscode).toBe('arbio-26')
  })

  it('refuses short configured signing secrets in demo mode too', () => {
    // Security audit storage-3: a short APP_SECRET makes the keys derived from it guessable.
    expect(() => loadConfig({ ...PUBLIC, APP_SECRET: 'short' })).toThrow(/APP_SECRET must be at least 32 characters/)
    expect(() => loadConfig({ ...PUBLIC, APP_SECRET: 'a'.repeat(31) })).toThrow(/APP_SECRET/)
    expect(() => loadConfig({ ...PUBLIC, PSEUDONYM_SECRET: 'b'.repeat(31) })).toThrow(/PSEUDONYM_SECRET must be at least 32 characters/)
    const config = loadConfig({ ...PUBLIC, APP_SECRET: 'a'.repeat(32), PSEUDONYM_SECRET: 'b'.repeat(32) })
    expect(config.secrets.app).toBe('a'.repeat(32))
  })

  it('never names the refused value', () => {
    let message = ''
    try {
      loadConfig({ ...PUBLIC, STAFF_PASSCODE: 'hunter2' })
    } catch (error) {
      message = error instanceof Error ? error.message : ''
    }
    expect(message).toContain('STAFF_PASSCODE')
    expect(message).not.toContain('hunter2')
  })

  it('still generates what is missing, strong enough for the outside', () => {
    const { config, generated } = loadConfigWithReport(PUBLIC)
    expect(generated).toEqual(['APP_SECRET', 'PSEUDONYM_SECRET', 'STAFF_PASSCODE'])
    expect(config.secrets.staffPasscode.length).toBeGreaterThanOrEqual(16)
    expect(config.secrets.app).toHaveLength(64)
  })

  it('keeps short secrets usable for a demo on this machine alone', () => {
    for (const PUBLIC_BASE_URL of [undefined, 'http://localhost:8787', 'http://127.0.0.1:8787', 'http://[::1]:8787', 'https://localhost:8443', 'http://demo.localhost:8787']) {
      const config = loadConfig({ DEMO_MODE: '1', STAFF_PASSCODE: 'demo', APP_SECRET: 'short', PSEUDONYM_SECRET: 'short', ...(PUBLIC_BASE_URL === undefined ? {} : { PUBLIC_BASE_URL }) })
      expect(config.secrets).toEqual({ app: 'short', pseudonym: 'short', staffPasscode: 'demo' })
    }
  })

  it('does not take a look-alike host for this machine', () => {
    for (const PUBLIC_BASE_URL of ['https://localhost.example.org', 'https://127.0.0.1.example.org', 'https://notlocalhost', 'https://0.0.0.0:8787', 'https://[::ffff:203.0.113.9]']) {
      expect(() => loadConfig({ DEMO_MODE: '1', STAFF_PASSCODE: 'demo', PUBLIC_BASE_URL })).toThrow(/STAFF_PASSCODE/)
    }
  })

  it('allows plain http for this machine only, in and outside demo mode', () => {
    // Security audit storage-10: with an http base URL the session cookie is issued without Secure.
    for (const PUBLIC_BASE_URL of ['http://demo.example.org', 'http://192.168.1.20:8787', 'http://localhost.example.org:8787']) {
      expect(() => loadConfig({ ...SECRETS, PUBLIC_BASE_URL })).toThrow(/PUBLIC_BASE_URL must start with https:\/\//)
      expect(() => loadConfig({ DEMO_MODE: '1', PUBLIC_BASE_URL })).toThrow(ConfigError)
    }
    expect(loadConfig({ ...SECRETS, PUBLIC_BASE_URL: 'http://localhost:9000' }).publicBaseUrl).toBe('http://localhost:9000')
    expect(loadConfig({ DEMO_MODE: '1', PUBLIC_BASE_URL: 'http://127.0.0.1:8787/' }).publicBaseUrl).toBe('http://127.0.0.1:8787')
    expect(loadConfig({ DEMO_MODE: '1', PUBLIC_BASE_URL: 'http://[::1]:8787' }).publicBaseUrl).toBe('http://[::1]:8787')
    expect(loadConfig({ DEMO_MODE: '1', PUBLIC_BASE_URL: 'https://demo.example.org' }).publicBaseUrl).toBe('https://demo.example.org')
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
    // Without the secret no webhook can be verified, so craftsmen could never answer: that must never reach production.
    expect(() => loadConfig({ ...SECRETS, ...vonage })).toThrow(/VONAGE_SIGNATURE_SECRET/)
    expect(loadConfig({ ...SECRETS, ...vonage, VONAGE_SIGNATURE_SECRET: 'sig' }).vonage?.signatureSecret).toBe('sig')
    // On this machine alone a demo may start without it; the adapter then refuses every webhook.
    expect(loadConfig({ DEMO_MODE: '1', ...vonage }).vonage?.signatureSecret).toBeUndefined()
  })

  it('require the webhook signature secret for Vonage in demo mode as soon as the server is reachable from outside', () => {
    // Security audit storage-1 / inbound-2: a demo behind a tunnel accepted unsigned craftsman messages.
    const vonage = { DEMO_MODE: '1', VONAGE_APPLICATION_ID: 'app', VONAGE_PRIVATE_KEY_PATH: '/k.pem' }
    for (const PUBLIC_BASE_URL of ['https://demo.example.org', 'https://quick-fox.trycloudflare.com', 'https://192.168.1.20:8787']) {
      expect(() => loadConfig({ ...vonage, PUBLIC_BASE_URL })).toThrow(ConfigError)
      expect(() => loadConfig({ ...vonage, PUBLIC_BASE_URL })).toThrow(/VONAGE_SIGNATURE_SECRET/)
      expect(() => loadConfig({ ...vonage, PUBLIC_BASE_URL, VONAGE_SANDBOX: '1' })).toThrow(/VONAGE_SIGNATURE_SECRET/)
      expect(() => loadConfig({ ...vonage, PUBLIC_BASE_URL, VONAGE_SIGNATURE_SECRET: '  ' })).toThrow(/VONAGE_SIGNATURE_SECRET/)
      expect(loadConfig({ ...vonage, PUBLIC_BASE_URL, VONAGE_SIGNATURE_SECRET: 'sig' }).vonage?.signatureSecret).toBe('sig')
    }
    // The way out for a demo that needs the Vonage application for something else (the video room) only.
    expect(loadConfig({ ...vonage, PUBLIC_BASE_URL: 'https://demo.example.org', VONAGE_SANDBOX: '0' }).vonage).toBeUndefined()
    // Without a Vonage block there is nothing to demand: the mock channel refuses webhooks by itself.
    expect(loadConfig({ DEMO_MODE: '1', PUBLIC_BASE_URL: 'https://demo.example.org' }).vonage).toBeUndefined()
    expect(loadConfig({ DEMO_MODE: '1', PUBLIC_BASE_URL: 'https://demo.example.org', VONAGE_API_KEY: 'k' }).vonage).toBeUndefined()
  })

  it('send the ClickHouse password over https only, except to this machine', () => {
    // Security audit storage-10.
    const clickhouse = { DEMO_MODE: '1', CLICKHOUSE_USER: 'u', CLICKHOUSE_PASSWORD: 'p' }
    expect(() => loadConfig({ ...clickhouse, CLICKHOUSE_URL: 'http://ch.example:8123' })).toThrow(/CLICKHOUSE_URL/)
    expect(() => loadConfig({ ...SECRETS, ...clickhouse, DEMO_MODE: '0', CLICKHOUSE_URL: 'http://10.0.0.5:8123' })).toThrow(/CLICKHOUSE_URL/)
    expect(() => loadConfig({ ...clickhouse, CLICKHOUSE_URL: 'ch.example:8443' })).toThrow(/CLICKHOUSE_URL/)
    expect(() => loadConfig({ ...clickhouse, CLICKHOUSE_URL: 'not a url' })).toThrow(/CLICKHOUSE_URL/)
    expect(loadConfig({ ...clickhouse, CLICKHOUSE_URL: 'https://ch.example:8443' }).clickhouse?.url).toBe('https://ch.example:8443')
    for (const url of ['http://localhost:8123', 'http://127.0.0.1:8123', 'http://[::1]:8123']) {
      expect(loadConfig({ ...clickhouse, CLICKHOUSE_URL: url }).clickhouse?.url).toBe(url)
    }
    // An incomplete block is not used and therefore not judged.
    expect(loadConfig({ DEMO_MODE: '1', CLICKHOUSE_URL: 'http://ch.example:8123' }).clickhouse).toBeUndefined()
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
