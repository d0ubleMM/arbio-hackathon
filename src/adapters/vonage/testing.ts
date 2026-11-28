import { randomBytes, createHash, createHmac, generateKeyPairSync, verify, type KeyObject } from 'node:crypto'
import type { AdapterDeps, Logger, VonageConfig } from '@core/contracts'

/**
 * Helpers shared by the tests of this directory. Nothing here touches the network or the disk: the private
 * key is generated in memory and handed to the adapter through its readPrivateKey option.
 */

export const FIXED_NOW = new Date('2026-11-28T12:00:00.000Z')
export const fixedNow = (): Date => FIXED_NOW

export const TEST_SIGNATURE_SECRET = randomBytes(32).toString('hex')

export function testConfig(overrides: Partial<VonageConfig> = {}): VonageConfig {
  return {
    applicationId: 'aaaaaaaa-bbbb-cccc-dddd-0123456789ab',
    privateKeyPath: '/keys/private.key',
    whatsappNumber: '14157386102',
    sandbox: true,
    signatureSecret: TEST_SIGNATURE_SECRET,
    ...overrides,
  }
}

let cachedKeys: { privatePem: string; publicKey: KeyObject } | undefined

/** One RSA key pair per test process; generating it takes a moment. */
export function testKeys(): { privatePem: string; publicKey: KeyObject } {
  if (cachedKeys === undefined) {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
    cachedKeys = {
      privatePem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      publicKey: pair.publicKey,
    }
  }
  return cachedKeys
}

export interface KeyReaderSpy {
  read: (path: string) => string
  paths: string[]
}

export function keyReader(pem: string = testKeys().privatePem): KeyReaderSpy {
  const paths: string[] = []
  return {
    paths,
    read: (path) => {
      paths.push(path)
      return pem
    },
  }
}

export interface LogEntry {
  level: 'info' | 'warn' | 'error'
  message: string
  fields?: Record<string, string | number | boolean | undefined>
}

export interface RecordingLogger extends Logger {
  entries: LogEntry[]
  /** Everything that was logged, as one string, for "this must never appear" assertions. */
  text(): string
}

export function recordingLogger(): RecordingLogger {
  const entries: LogEntry[] = []
  const record = (level: LogEntry['level']) => (message: string, fields?: LogEntry['fields']) => {
    entries.push({ level, message, fields })
  }
  return { entries, info: record('info'), warn: record('warn'), error: record('error'), text: () => JSON.stringify(entries) }
}

export interface RecordedCall {
  url: string
  method: string
  headers: Record<string, string>
  /** Parsed JSON body, or undefined when the request had none. */
  body: unknown
  redirect?: string
}

export interface FakeFetch {
  fetch: typeof fetch
  calls: RecordedCall[]
}

export type FetchHandler = (call: RecordedCall, index: number) => Response | Promise<Response>

/** A fetch that records every request and answers from the handler. */
export function fakeFetch(handler: FetchHandler): FakeFetch {
  const calls: RecordedCall[] = []
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call: RecordedCall = {
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
      redirect: init?.redirect,
    }
    calls.push(call)
    return handler(call, calls.length - 1)
  }
  return { fetch: impl, calls }
}

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  const noBody = status === 204 || body === undefined
  return new Response(noBody ? null : JSON.stringify(body), {
    status,
    headers: noBody ? headers : { 'content-type': 'application/json', ...headers },
  })
}

/** RFC 7807 error body as the Vonage APIs send it. */
export function problem(status: number, type: string, title = 'An error occurred', detail = 'More details about what went wrong'): Response {
  return new Response(JSON.stringify({ type, title, detail, instance: 'bf0ca0bf927b3b52e3cb03217e1a1ddf' }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  })
}

export function testDeps(logger: Logger = recordingLogger()): AdapterDeps {
  return { logger }
}

export interface DecodedJwt {
  header: Record<string, unknown>
  claims: Record<string, unknown>
  signatureValid: boolean
}

/** Decodes "Bearer <jwt>" and checks its RS256 signature against the public key. */
export function decodeBearer(authorization: string | undefined, publicKey: KeyObject): DecodedJwt {
  const token = (authorization ?? '').replace(/^Bearer /, '')
  const [header = '', claims = '', signature = ''] = token.split('.')
  return {
    header: JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as Record<string, unknown>,
    claims: JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')) as Record<string, unknown>,
    signatureValid: verify('sha256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url')),
  }
}

export interface WebhookTokenOptions {
  secret?: string
  header?: Record<string, unknown>
  /** Merged over the documented claims; a value of undefined removes the claim. */
  claims?: Record<string, unknown>
  issuedAt?: Date
}

/** A webhook token built the way the docs describe it: HS256, payload_hash = hex SHA-256 of the body. */
export function webhookToken(rawBody: Uint8Array, options: WebhookTokenOptions = {}): string {
  const header = options.header ?? { alg: 'HS256', typ: 'JWT' }
  const claims: Record<string, unknown> = {
    iat: Math.floor((options.issuedAt ?? FIXED_NOW).getTime() / 1000),
    jti: 'c5ba8f24-1a14-4c10-bfdf-3fbe8ce511b5',
    iss: 'Vonage',
    payload_hash: createHash('sha256').update(rawBody).digest('hex'),
    api_key: 'a1b2c3d',
    application_id: 'aaaaaaaa-bbbb-cccc-dddd-0123456789ab',
    ...options.claims,
  }
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  const signingInput = `${encode(header)}.${encode(claims)}`
  const signature = createHmac('sha256', options.secret ?? TEST_SIGNATURE_SECRET).update(signingInput).digest('base64url')
  return `${signingInput}.${signature}`
}

export function signedWebhookFixture(value: unknown, options: WebhookTokenOptions = {}): RequestInit {
  const body = JSON.stringify(value)
  const jwt = webhookToken(utf8(body), { issuedAt: new Date(), ...options })
  return { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + jwt }, body }
}

export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}
