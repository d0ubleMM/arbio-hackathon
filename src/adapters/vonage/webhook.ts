import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { Logger, VonageConfig, WebhookRequest } from '@core/contracts'

/**
 * Signed webhooks, as documented at
 * https://developer.vonage.com/en/getting-started/concepts/webhooks#decoding-signed-webhooks :
 * every Messages webhook carries "Authorization: Bearer <JWT>". The JWT is signed with HS256 using the
 * account's signature secret (always SHA-256 for the Messages API) and has the claims iat (seconds),
 * jti, iss ("Vonage"), payload_hash (hex SHA-256 of the request body), api_key and optionally
 * application_id.
 *
 * A request is authentic only if the signature is right AND payload_hash matches the raw body; without the
 * second check a captured token could be replayed with a different body. iat bounds how long a captured
 * request can be replayed at all. Vonage retries a webhook for 24 hours and does not say whether a retry
 * is signed again, so the default age limit is that retry window; pass a smaller one to tighten it.
 *
 * Without a signature secret nothing can be checked, so nothing is accepted, in the sandbox as in production:
 * the webhook address is public, and an unsigned request could come from anyone who knows it.
 */

export const DEFAULT_WEBHOOK_MAX_AGE_SECONDS = 24 * 60 * 60 + 300
export const DEFAULT_WEBHOOK_CLOCK_SKEW_SECONDS = 300

const MAX_TOKEN_LENGTH = 4096

export interface WebhookVerifierOptions {
  maxAgeSeconds?: number
  clockSkewSeconds?: number
}

type Rejection =
  | 'missing_authorization'
  | 'malformed_token'
  | 'unsupported_algorithm'
  | 'bad_signature'
  | 'malformed_claims'
  | 'payload_hash_mismatch'
  | 'token_too_old'
  | 'token_from_future'

const BASE64URL = /^[A-Za-z0-9_-]+$/

const headerSchema = z.object({ alg: z.string(), typ: z.string().optional() })
const claimsSchema = z.object({ iat: z.number(), payload_hash: z.string().regex(/^[0-9a-fA-F]{64}$/) })

type Claims = z.infer<typeof claimsSchema>

interface AgeLimits {
  maxAgeSeconds: number
  clockSkewSeconds: number
}

export function createWebhookVerifier(
  config: Pick<VonageConfig, 'signatureSecret' | 'sandbox'>,
  deps: { logger: Logger; now: () => Date },
  options: WebhookVerifierOptions = {},
): (request: WebhookRequest) => boolean {
  const limits: AgeLimits = {
    maxAgeSeconds: options.maxAgeSeconds ?? DEFAULT_WEBHOOK_MAX_AGE_SECONDS,
    clockSkewSeconds: options.clockSkewSeconds ?? DEFAULT_WEBHOOK_CLOCK_SKEW_SECONDS,
  }
  let warnedUnsigned = false

  /** Fails closed: a request that cannot be verified is refused, whatever the sandbox flag says. */
  function withoutSecret(): false {
    if (!warnedUnsigned) {
      warnedUnsigned = true
      deps.logger.warn('vonage webhooks are refused: no signature secret configured', {
        accepted: false,
        sandbox: config.sandbox,
      })
    }
    return false
  }

  return (request) => {
    const secret = config.signatureSecret
    if (secret === undefined || secret.length === 0) return withoutSecret()
    const rejection = check(request, secret, deps.now(), limits)
    if (rejection === undefined) return true
    deps.logger.warn('vonage webhook rejected', { reason: rejection })
    return false
  }
}

function check(request: WebhookRequest, secret: string, now: Date, limits: AgeLimits): Rejection | undefined {
  const token = bearerToken(request.headers)
  if (token === undefined) return 'missing_authorization'
  const claims = authenticClaims(token, secret)
  if (typeof claims === 'string') return claims

  const bodyHash = createHash('sha256').update(request.rawBody).digest()
  if (!constantTimeEqual(bodyHash, Buffer.from(claims.payload_hash, 'hex'))) return 'payload_hash_mismatch'
  const age = now.getTime() / 1000 - claims.iat
  if (age > limits.maxAgeSeconds) return 'token_too_old'
  if (age < -limits.clockSkewSeconds) return 'token_from_future'
  return undefined
}

/** The claims of a token whose HS256 signature is right, or the reason it is not. Claims are read only after that. */
function authenticClaims(token: string, secret: string): Claims | Rejection {
  const [encodedHeader, encodedClaims, encodedSignature, ...rest] = token.split('.')
  if (token.length > MAX_TOKEN_LENGTH || rest.length > 0) return 'malformed_token'
  if (encodedHeader === undefined || encodedClaims === undefined || encodedSignature === undefined) return 'malformed_token'

  const header = headerSchema.safeParse(decodeSegment(encodedHeader))
  if (!header.success) return 'malformed_token'
  // Only HS256: "none" and the asymmetric algorithms are the classic ways to forge a token.
  if (header.data.alg !== 'HS256') return 'unsupported_algorithm'

  // Buffer decodes base64url leniently, so the alphabet is checked first.
  if (!BASE64URL.test(encodedSignature)) return 'malformed_token'
  const expected = createHmac('sha256', secret).update(`${encodedHeader}.${encodedClaims}`).digest()
  if (!constantTimeEqual(expected, Buffer.from(encodedSignature, 'base64url'))) return 'bad_signature'

  const claims = claimsSchema.safeParse(decodeSegment(encodedClaims))
  return claims.success ? claims.data : 'malformed_claims'
}

function bearerToken(headers: WebhookRequest['headers']): string | undefined {
  const name = Object.keys(headers).find((key) => key.toLowerCase() === 'authorization')
  const value = name === undefined ? undefined : headers[name]
  const match = value === undefined ? null : /^Bearer\s+(\S+)\s*$/i.exec(value)
  return match?.[1]
}

function decodeSegment(segment: string): unknown {
  if (!BASE64URL.test(segment)) return undefined
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as unknown
  } catch {
    return undefined
  }
}

/** timingSafeEqual throws on different lengths; the length of a SHA-256 value is not a secret. */
function constantTimeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b)
}
