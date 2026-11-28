import { createPrivateKey, randomUUID, sign, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Logger, VonageConfig } from '@core/contracts'
import { VonageError } from './errors'

/**
 * Outbound authentication.
 *
 * Why node:crypto instead of @vonage/jwt (which is installed): its tokenGenerate passes the private key to
 * the `debug` logger, so DEBUG=vonage:* would print the key; the SDK's HTTP client calls the global fetch
 * directly (no way to inject one for tests) and debug-logs whole requests including the Authorization
 * header and recipient numbers; and its verifySignature accepts RS256 as well as HS256 and ignores
 * payload_hash. An application JWT is a dozen lines with node:crypto, so the adapter signs it itself.
 *
 * Documented at https://developer.vonage.com/en/getting-started/concepts/authentication :
 * header { alg: RS256, typ: JWT }, claims application_id, iat, exp (default 15 minutes, at most 24 hours)
 * and jti. Messages and Verify v2 also accept Basic auth with API key and secret; that is used only when
 * the private key cannot be loaded.
 */

export type PrivateKeyReader = (path: string) => string | Uint8Array

export const JWT_TTL_SECONDS = 900

export interface VonageAuth {
  /** Authorization header for an API call. Throws a config error when no credential is usable. */
  apiAuthorization(operation: string): string
  /** Bearer header for media downloads, or undefined when the private key cannot be loaded. */
  mediaAuthorization(): string | undefined
}

type KeyFailure = 'private_key_unreadable' | 'private_key_invalid' | 'private_key_not_rsa'

const readFromDisk: PrivateKeyReader = (path) => readFileSync(path)

export function createVonageAuth(
  config: Pick<VonageConfig, 'applicationId' | 'privateKeyPath' | 'apiKey' | 'apiSecret'>,
  deps: { logger: Logger; now: () => Date },
  readPrivateKey: PrivateKeyReader = readFromDisk,
): VonageAuth {
  let key: KeyObject | undefined
  let warned = false

  /** Reads the key file at first use. A failure is not cached, so a repaired file is picked up. */
  function loadKey(): KeyObject | KeyFailure {
    if (key !== undefined) return key
    const loaded = parseKey(readPrivateKey, config.privateKeyPath)
    if (typeof loaded !== 'string') key = loaded
    return loaded
  }

  function bearer(usable: KeyObject): string {
    return `Bearer ${signApplicationJwt(config.applicationId, usable, deps.now())}`
  }

  function warnOnce(failure: KeyFailure, fallback: string): void {
    if (warned) return
    warned = true
    deps.logger.warn('vonage private key not usable', { reason: failure, fallback })
  }

  return {
    apiAuthorization(operation) {
      const loaded = loadKey()
      if (typeof loaded !== 'string') return bearer(loaded)
      if (config.apiKey && config.apiSecret) {
        warnOnce(loaded, 'basic_auth')
        return `Basic ${Buffer.from(`${config.apiKey}:${config.apiSecret}`).toString('base64')}`
      }
      warnOnce(loaded, 'none')
      throw new VonageError({ kind: 'config', retryable: false, operation, code: loaded })
    },
    mediaAuthorization() {
      const loaded = loadKey()
      if (typeof loaded !== 'string') return bearer(loaded)
      warnOnce(loaded, 'unauthenticated_download')
      return undefined
    },
  }
}

/** Errors of reading and parsing are reduced to a code: their text could quote parts of the file. */
function parseKey(read: PrivateKeyReader, path: string): KeyObject | KeyFailure {
  let pem: string | Uint8Array
  try {
    pem = read(path)
  } catch {
    return 'private_key_unreadable'
  }
  try {
    const parsed = createPrivateKey(typeof pem === 'string' ? pem : Buffer.from(pem))
    return parsed.asymmetricKeyType === 'rsa' ? parsed : 'private_key_not_rsa'
  } catch {
    return 'private_key_invalid'
  }
}

export function signApplicationJwt(applicationId: string, key: KeyObject, now: Date): string {
  const issuedAt = Math.floor(now.getTime() / 1000)
  const header = encodeSegment({ alg: 'RS256', typ: 'JWT' })
  const claims = encodeSegment({
    application_id: applicationId,
    iat: issuedAt,
    exp: issuedAt + JWT_TTL_SECONDS,
    jti: randomUUID(),
  })
  const signingInput = `${header}.${claims}`
  const signature = sign('sha256', Buffer.from(signingInput), key).toString('base64url')
  return `${signingInput}.${signature}`
}

function encodeSegment(value: Record<string, string | number>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}
