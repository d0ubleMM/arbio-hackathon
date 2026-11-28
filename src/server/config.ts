import { randomBytes, randomInt } from 'node:crypto'
import { verifyCredentials } from './verify-credentials'
import type {
  AppConfig,
  ClickHouseConfig,
  FeatureFlags,
  GeminiConfig,
  GradiumConfig,
  LocalModelConfig,
  LocalWhisperConfig,
  TavilyConfig,
  VonageConfig,
} from '@core/contracts'

/**
 * Runtime configuration, read once from the environment.
 *
 * - A partner block exists only when all its required variables are set; otherwise it is undefined and the
 *   composition root uses the mock for it (allowed in demo mode only).
 * - In demo mode missing APP_SECRET, PSEUDONYM_SECRET and STAFF_PASSCODE are generated for this process.
 *   Outside demo mode they are required.
 * - Demo mode relaxes rules only for a server that nobody else can reach. As soon as PUBLIC_BASE_URL names
 *   anything but this machine (a tunnel, a LAN address, a domain), the same rules hold as outside demo mode:
 *   configured secrets have a minimum length, and Vonage needs its signature secret, because otherwise no
 *   incoming webhook could be told from a forged one.
 * - Plain http is for this machine only: PUBLIC_BASE_URL and CLICKHOUSE_URL must be https anywhere else
 *   (the session cookie is marked Secure from the base URL, and the ClickHouse password travels in a header).
 * - Model defaults follow the measured latency (docs/STATUS.md) and the verified notes in docs/research.
 */

type Env = Record<string, string | undefined>

export type GeneratedSecret = 'APP_SECRET' | 'PSEUDONYM_SECRET' | 'STAFF_PASSCODE'

export interface ConfigReport {
  config: AppConfig
  /** Names of the secrets that were generated for this process (demo mode only). Never their values. */
  generated: GeneratedSecret[]
}

export const MODEL_DEFAULTS = {
  fast: 'gemini-3.5-flash-lite',
  strong: 'gemini-4-hydrogen',
  decision: 'gemini-decision-1',
} as const

export const DEFAULT_PORT = 8787
const MIN_SECRET_LENGTH = 32
const MIN_PASSCODE_LENGTH = 8
/** Letters and digits that cannot be confused when read off a console (no 0/O, 1/l/I). */
const PASSCODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'

export class ConfigError extends Error {
  override readonly name = 'ConfigError'
}

/** Trimmed value, or undefined for a missing or blank variable. */
function read(env: Env, name: string): string | undefined {
  const value = env[name]?.trim()
  return value === undefined || value === '' ? undefined : value
}

function flag(env: Env, name: string, fallback = false): boolean {
  const value = read(env, name)?.toLowerCase()
  if (value === undefined) return fallback
  return value === '1' || value === 'true' || value === 'yes' || value === 'on'
}

function parsePort(env: Env): number {
  const raw = read(env, 'PORT')
  if (raw === undefined) return DEFAULT_PORT
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new ConfigError('PORT must be a whole number between 1 and 65535.')
  return port
}

const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/

/**
 * True for the names of this machine only: localhost, a name under .localhost, 127.0.0.0/8 and [::1]. Takes the
 * hostname as URL parsing returns it (lower case, IPv4 in dotted form, IPv6 in brackets). Everything else, LAN
 * addresses and 0.0.0.0 included, counts as reachable by others.
 */
function isLocalHost(hostname: string): boolean {
  const host = hostname.replace(/\.$/, '')
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || LOOPBACK_V4.test(host)
}

interface BaseUrl {
  href: string
  /** Whether the address names this machine only (see isLocalHost). */
  local: boolean
}

function parseBaseUrl(env: Env, port: number): BaseUrl {
  const raw = read(env, 'PUBLIC_BASE_URL') ?? `http://localhost:${port}`
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ConfigError('PUBLIC_BASE_URL is not a valid URL.')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ConfigError('PUBLIC_BASE_URL must start with https:// or http://.')
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new ConfigError('PUBLIC_BASE_URL must not contain credentials, a query or a fragment.')
  }
  const local = isLocalHost(url.hostname)
  if (url.protocol === 'http:' && !local) throw new ConfigError('PUBLIC_BASE_URL must start with https:// (plain http:// is allowed for localhost only).')
  return { href: url.href.replace(/\/+$/, ''), local }
}

function generatedPasscode(): string {
  const groups: string[] = []
  for (let group = 0; group < 4; group += 1) {
    let text = ''
    for (let i = 0; i < 4; i += 1) text += PASSCODE_ALPHABET[randomInt(PASSCODE_ALPHABET.length)]
    groups.push(text)
  }
  return groups.join('-')
}

/** strict: outside demo mode, or reachable by others. Then a configured value has to be long enough. */
function secret(
  env: Env,
  name: GeneratedSecret,
  mode: { demoMode: boolean; strict: boolean },
  generated: GeneratedSecret[],
): string {
  const { demoMode } = mode
  const value = read(env, name)
  const minLength = name === 'STAFF_PASSCODE' ? MIN_PASSCODE_LENGTH : MIN_SECRET_LENGTH
  if (value !== undefined) {
    if (mode.strict && value.length < minLength) {
      const why = demoMode ? ' when PUBLIC_BASE_URL is not a localhost address (remove it to have one generated)' : ''
      throw new ConfigError(`${name} must be at least ${minLength} characters long${why}.`)
    }
    return value
  }
  if (!demoMode) throw new ConfigError(`${name} is required outside demo mode (generate one with: openssl rand -hex 32).`)
  generated.push(name)
  return name === 'STAFF_PASSCODE' ? generatedPasscode() : randomBytes(32).toString('hex')
}

function gemini(env: Env): GeminiConfig | undefined {
  const apiKey = read(env, 'GEMINI_API_KEY')
  if (apiKey === undefined) return undefined
  return {
    apiKey,
    modelFast: read(env, 'GEMINI_MODEL_FAST') ?? MODEL_DEFAULTS.fast,
    modelStrong: read(env, 'GEMINI_MODEL_STRONG') ?? MODEL_DEFAULTS.strong,
    modelDecision: read(env, 'GEMINI_MODEL_DECISION') ?? MODEL_DEFAULTS.decision,
  }
}

/** Copies the optional values that are set; leaves the others out (no explicit undefined). */
function withOptional<T extends object>(base: T, optional: Partial<T>): T {
  const out = { ...base }
  for (const [key, value] of Object.entries(optional)) {
    if (value !== undefined) Reflect.set(out, key, value)
  }
  return out
}

function gradium(env: Env): GradiumConfig | undefined {
  const apiKey = read(env, 'GRADIUM_API_KEY')
  if (apiKey === undefined) return undefined
  return withOptional<GradiumConfig>({ apiKey }, {
    voiceId: read(env, 'GRADIUM_VOICE_ID'),
    baseUrl: read(env, 'GRADIUM_BASE_URL'),
    speechToTextPath: read(env, 'GRADIUM_STT_PATH'),
    textToSpeechPath: read(env, 'GRADIUM_TTS_PATH'),
  })
}

/** The WhatsApp sandbox sender, used when VONAGE_SANDBOX is on and no own number is set. */
const VONAGE_SANDBOX_NUMBER = '14157386102'

function vonage(env: Env, strict: boolean): VonageConfig | undefined {
  if (flag(env, 'VONAGE_VERIFY_ONLY')) return undefined
  const applicationId = read(env, 'VONAGE_APPLICATION_ID')
  const privateKeyPath = read(env, 'VONAGE_PRIVATE_KEY_PATH')
  const sandbox = flag(env, 'VONAGE_SANDBOX', true)
  const whatsappNumber = read(env, 'VONAGE_WHATSAPP_NUMBER') ?? (sandbox ? VONAGE_SANDBOX_NUMBER : undefined)
  if (applicationId === undefined || privateKeyPath === undefined || whatsappNumber === undefined) return undefined
  const signatureSecret = read(env, 'VONAGE_SIGNATURE_SECRET')
  // Without it no webhook can be verified. The adapter then refuses every one of them, which is harmless on this
  // machine alone; a server others can reach must not start in a state where craftsmen cannot answer and where
  // the only thing between a forged message and a ticket is that refusal.
  if (strict && signatureSecret === undefined) {
    throw new ConfigError(
      'VONAGE_SIGNATURE_SECRET is required with Vonage messaging outside demo mode and whenever PUBLIC_BASE_URL is not a localhost address. ' +
        'In demo mode, VONAGE_SANDBOX=0 without VONAGE_WHATSAPP_NUMBER keeps messages and codes on the mock.',
    )
  }
  return withOptional<VonageConfig>({ applicationId, privateKeyPath, whatsappNumber, sandbox }, {
    apiKey: read(env, 'VONAGE_API_KEY'),
    apiSecret: read(env, 'VONAGE_API_SECRET'),
    signatureSecret,
  })
}

function clickhouse(env: Env): ClickHouseConfig | undefined {
  const url = read(env, 'CLICKHOUSE_URL')
  const username = read(env, 'CLICKHOUSE_USER')
  const password = read(env, 'CLICKHOUSE_PASSWORD')
  if (url === undefined || username === undefined || password === undefined) return undefined
  // The value is not echoed: a URL may carry credentials.
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new ConfigError('CLICKHOUSE_URL is not a valid URL.')
  }
  const plainLocal = parsed.protocol === 'http:' && isLocalHost(parsed.hostname)
  if (parsed.protocol !== 'https:' && !plainLocal) throw new ConfigError('CLICKHOUSE_URL must start with https:// (plain http:// is allowed for localhost only).')
  return { url, username, password, database: read(env, 'CLICKHOUSE_DATABASE') ?? 'default' }
}

const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i

/**
 * Brand to domains, e.g. TAVILY_MANUFACTURER_DOMAINS="Vaillant=vaillant.de,vaillant.at;Miele=miele.de".
 * Entries are separated by ";", domains by ",". The value is never echoed in an error.
 */
function domainLists(env: Env, name: string): Record<string, readonly string[]> | undefined {
  const raw = read(env, name)
  if (raw === undefined) return undefined
  const invalid = new ConfigError(`${name} must look like "Brand=domain.de,domain.at;Other=other.com".`)
  const out: Record<string, readonly string[]> = {}
  for (const entry of raw.split(';').map((part) => part.trim()).filter((part) => part !== '')) {
    const separator = entry.indexOf('=')
    const brand = separator === -1 ? '' : entry.slice(0, separator).trim()
    const domains = separator === -1 ? [] : entry.slice(separator + 1).split(',').map((domain) => domain.trim().toLowerCase()).filter((domain) => domain !== '')
    if (brand === '' || brand.length > 60 || domains.length === 0 || !domains.every((domain) => DOMAIN.test(domain))) throw invalid
    out[brand] = [...new Set([...(out[brand] ?? []), ...domains])]
  }
  if (Object.keys(out).length === 0) throw invalid
  return out
}

function positiveInteger(env: Env, name: string): number | undefined {
  const raw = read(env, name)
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) throw new ConfigError(`${name} must be a positive whole number.`)
  return value
}

function tavily(env: Env): TavilyConfig | undefined {
  const apiKey = read(env, 'TAVILY_API_KEY')
  if (apiKey === undefined) return undefined
  return withOptional<TavilyConfig>({ apiKey }, { manufacturerDomains: domainLists(env, 'TAVILY_MANUFACTURER_DOMAINS') })
}

function localModel(env: Env): LocalModelConfig | undefined {
  const url = read(env, 'LOCAL_MODEL_URL')
  const model = read(env, 'LOCAL_MODEL_NAME')
  if (url === undefined || model === undefined) return undefined
  const api = read(env, 'LOCAL_MODEL_API')
  if (api !== undefined && api !== 'openai' && api !== 'ollama') throw new ConfigError('LOCAL_MODEL_API must be openai or ollama.')
  const hosts = read(env, 'LOCAL_MODEL_ALLOWED_HOSTS')?.split(',').map((host) => host.trim()).filter((host) => host !== '')
  return withOptional<LocalModelConfig>({ url, model }, {
    api,
    allowedHosts: hosts,
    apiKey: read(env, 'LOCAL_MODEL_API_KEY'),
    timeoutMs: positiveInteger(env, 'LOCAL_MODEL_TIMEOUT_MS'),
  })
}

function localWhisper(env: Env): LocalWhisperConfig | undefined {
  const modelPath = read(env, 'LOCAL_WHISPER_MODEL')
  if (modelPath === undefined) return undefined
  return withOptional<LocalWhisperConfig>({ modelPath }, { executable: read(env, 'LOCAL_WHISPER_BIN') })
}

function features(env: Env): FeatureFlags {
  return {
    liveInspection: flag(env, 'FEATURE_LIVE_INSPECTION'),
    voiceCall: flag(env, 'FEATURE_VOICE_CALL'),
    externalLookup: flag(env, 'FEATURE_EXTERNAL_LOOKUP'),
    localDecisionModel: flag(env, 'FEATURE_LOCAL_DECISION_MODEL'),
    mediaAuthenticity: flag(env, 'FEATURE_MEDIA_AUTHENTICITY'),
  }
}

/** Like loadConfig, and also says which secrets were generated (so the start-up log can say so). */
export function loadConfigWithReport(env: Env): ConfigReport {
  const demoMode = flag(env, 'DEMO_MODE')
  const port = parsePort(env)
  const baseUrl = parseBaseUrl(env, port)
  // Demo mode relaxes the rules below only while nobody else can reach the server.
  const strict = !demoMode || !baseUrl.local
  const mode = { demoMode, strict }
  const generated: GeneratedSecret[] = []
  const config: AppConfig = {
    port,
    publicBaseUrl: baseUrl.href,
    dataDir: read(env, 'DATA_DIR') ?? './var',
    demoMode,
    secrets: {
      app: secret(env, 'APP_SECRET', mode, generated),
      pseudonym: secret(env, 'PSEUDONYM_SECRET', mode, generated),
      staffPasscode: secret(env, 'STAFF_PASSCODE', mode, generated),
    },
    features: features(env),
  }
  const blocks = {
    gemini: gemini(env),
    gradium: gradium(env),
    vonage: vonage(env, strict),
    clickhouse: clickhouse(env),
    tavily: tavily(env),
    localModel: localModel(env),
    localWhisper: localWhisper(env),
  }
  if (blocks.gemini) config.gemini = blocks.gemini
  if (blocks.gradium) config.gradium = blocks.gradium
  if (blocks.vonage) config.vonage = blocks.vonage
  const verify = verifyCredentials(env)
  if (verify) config.vonageVerify = verify
  else if (flag(env, 'VONAGE_VERIFY_ONLY') || read(env, 'PILOT_VERIFY_TEST_PHONE') || read(env, 'PILOT_VERIFY_TEST_RESERVATION')) {
    throw new ConfigError('Vonage Verify requires its API key and secret or its application ID and private key file.')
  }
  if (blocks.clickhouse) config.clickhouse = blocks.clickhouse
  if (blocks.tavily) config.tavily = blocks.tavily
  if (blocks.localModel) config.localModel = blocks.localModel
  if (blocks.localWhisper) config.localWhisper = blocks.localWhisper
  return { config, generated }
}

export function loadConfig(env: Env): AppConfig {
  return loadConfigWithReport(env).config
}
