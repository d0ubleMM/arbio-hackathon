import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'

/**
 * Authenticated encryption of one event before it leaves the server.
 *
 * Format of a sealed value: base64( nonce[12] | ciphertext | tag[16] ), AES-256-GCM.
 * - The key is derived from the configured secret with HKDF-SHA256, so the secret itself is never used as
 *   a cipher key and a later purpose can derive a different key from the same secret.
 * - The nonce is 12 fresh random bytes per event. With random nonces one key is good for about 2^32 events,
 *   far beyond this log.
 * - Event id and seq are additional authenticated data: a sealed value only opens in the row it was written
 *   for, so moving a ciphertext to another row is detected just like changing it.
 *
 * The salt, the info string and the layout of the authenticated data are part of the stored format.
 * Changing any of them makes every existing row unreadable.
 */

const KEY_BYTES = 32
const NONCE_BYTES = 12
const TAG_BYTES = 16
const MIN_SECRET_LENGTH = 16
const RECOMMENDED_SECRET_LENGTH = 32
const HKDF_SALT = 'arbio-case-engine/clickhouse/events'
const HKDF_INFO = 'payload_enc/aes-256-gcm/v1'
const CIPHER = 'aes-256-gcm'

export interface SealContext {
  id: string
  seq: number
}

export interface PayloadSealer {
  seal(plaintext: string, context: SealContext): string
  /** Throws SealError unless the value was sealed with this key for exactly this id and seq. */
  open(sealed: string, context: SealContext): string
  /** The configured secret is shorter than a 256-bit key deserves. Worth a warning at start-up. */
  readonly weakSecret: boolean
}

/** Deliberately carries no detail: why a value did not open says nothing an attacker should learn. */
export class SealError extends Error {
  constructor() {
    super('sealed value failed authentication')
    this.name = 'SealError'
  }
}

export function createPayloadSealer(secret: string): PayloadSealer {
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(`payloadKey must be a secret of at least ${MIN_SECRET_LENGTH} characters (generate one with: openssl rand -hex 32)`)
  }
  const key = Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'utf8'), HKDF_SALT, HKDF_INFO, KEY_BYTES))
  return {
    weakSecret: secret.length < RECOMMENDED_SECRET_LENGTH,
    seal: (plaintext, context) => seal(key, plaintext, context),
    open: (sealed, context) => open(key, sealed, context),
  }
}

/** seq is all digits, so the three lines cannot be confused with one another whatever the id contains. */
function authenticatedData(context: SealContext): Buffer {
  return Buffer.from(`arbio-event-v1\n${context.seq}\n${context.id}`, 'utf8')
}

function seal(key: Buffer, plaintext: string, context: SealContext): string {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv(CIPHER, key, nonce, { authTagLength: TAG_BYTES })
  cipher.setAAD(authenticatedData(context))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64')
}

function open(key: Buffer, sealed: string, context: SealContext): string {
  const raw = decodeBase64(sealed)
  if (raw === undefined || raw.length < NONCE_BYTES + TAG_BYTES) throw new SealError()
  const decipher = createDecipheriv(CIPHER, key, raw.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES })
  decipher.setAAD(authenticatedData(context))
  decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES))
  try {
    const body = raw.subarray(NONCE_BYTES, raw.length - TAG_BYTES)
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
  } catch {
    throw new SealError()
  }
}

/** Buffer.from skips characters that are not base64, so only an exact round trip counts as valid. */
function decodeBase64(value: unknown): Buffer | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  const raw = Buffer.from(value, 'base64')
  return raw.toString('base64') === value ? raw : undefined
}
