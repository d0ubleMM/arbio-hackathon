import type { Clock, Logger } from '@core/contracts'
import { applyRules, LOG_RULES } from './patterns'

/**
 * Structured logger: one JSON object per line on stderr.
 *
 * A log line is for ids, counts, durations and closed-vocabulary reasons. To keep it that way even when a
 * provider's error message quotes a phone number or a URL carries a token, every string is cleaned before
 * it is written, values under secret-sounding keys are dropped, and nothing but strings, numbers and
 * booleans is accepted, so that no object with personal data can be dumped by accident.
 */

type Level = 'info' | 'warn' | 'error'
type FieldValue = string | number | boolean | undefined
type Entry = Record<string, string | number | boolean>

const SEVERITY: Record<Level, number> = { info: 0, warn: 1, error: 2 }
const RESERVED_KEYS = new Set(['time', 'level', 'msg'])
const MAX_TEXT_LENGTH = 2000
const TRUNCATED = '…[truncated]'
const REDACTED = '[REDACTED]'
const UNSUPPORTED = '[UNSUPPORTED]'

/** A key that ends in one of these words names a credential: "guestToken", "app_secret", "x-signature". */
const SECRET_LAST_WORDS = new Set([
  ...['token', 'secret', 'password', 'passwort', 'passcode', 'passphrase', 'credential', 'credentials'],
  ...['cookie', 'authorization', 'authorisation', 'signature', 'sig', 'otp', 'pin'],
])
/** ... and so does a key that contains one of these word pairs: "apiKey", "session_id", "doorCode". */
const SECRET_PHRASES = [
  ...['api key', 'private key', 'session id', 'secret value', 'token value'],
  ...['door code', 'lockbox code', 'access code', 'verification code', 'wifi password'],
]

/** "guestToken", "guest_token" and "guest-token" all become "guest token". Counts like "inputTokens" stay. */
function isSecretKey(key: string): boolean {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '')
  const phrase = words.join(' ')
  return SECRET_LAST_WORDS.has(words.at(-1) ?? '') || SECRET_PHRASES.some((secret) => phrase.includes(secret))
}

/**
 * Tokens, phone numbers and e-mail addresses become placeholders; long text is cut off. A cut through a
 * token or an address would leave a piece too short to be recognised, so the word it falls into goes whole.
 */
function clean(text: string): string {
  if (text.length <= MAX_TEXT_LENGTH) return applyRules(text, LOG_RULES)
  const head = text.slice(0, MAX_TEXT_LENGTH)
  const kept = /\S/u.test(text.charAt(MAX_TEXT_LENGTH)) ? head.replace(/\S+$/u, '') : head
  return `${applyRules(kept, LOG_RULES)}${TRUNCATED}`
}

/** value is unknown on purpose: the type forbids objects, but a caller can get one past it with a cast. */
function cleanValue(key: string, value: unknown): string | number | boolean {
  if (isSecretKey(key)) return REDACTED
  if (typeof value === 'string') return clean(value)
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'boolean') return value
  return UNSUPPORTED
}

function toEntry(time: string, level: Level, message: string, fields: Record<string, FieldValue> | undefined): Entry {
  const pairs: [string, string | number | boolean][] = [
    ['time', time],
    ['level', level],
    ['msg', clean(String(message))],
  ]
  for (const [key, value] of Object.entries(fields ?? {})) {
    if (value !== undefined) pairs.push([RESERVED_KEYS.has(key) ? `field_${key}` : key, cleanValue(key, value)])
  }
  // fromEntries defines plain own properties, so a field named "__proto__" cannot do anything.
  return Object.fromEntries(pairs)
}

export function createLogger(options: { level?: Level; clock?: Clock; write?: (line: string) => void } = {}): Logger {
  const threshold = SEVERITY[options.level ?? 'info'] ?? SEVERITY.info
  const now = (): Date => options.clock?.now() ?? new Date()
  const write = options.write ?? ((line: string): void => void process.stderr.write(line))

  function log(level: Level, message: string, fields?: Record<string, FieldValue>): void {
    if (SEVERITY[level] < threshold) return
    try {
      write(`${JSON.stringify(toEntry(now().toISOString(), level, message, fields))}\n`)
    } catch {
      // Logging must never take the caller down with it.
    }
  }

  return {
    info: (message, fields) => log('info', message, fields),
    warn: (message, fields) => log('warn', message, fields),
    error: (message, fields) => log('error', message, fields),
  }
}
