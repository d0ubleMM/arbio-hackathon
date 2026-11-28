import { createHash, randomInt } from 'node:crypto'
import type { Clock, MockVerificationService } from '@core/contracts'

/**
 * One-time codes without a provider. Request ids count up; the six-digit code is drawn at random for every
 * request and kept only in memory, so nobody who knows the source and the order of requests can compute it.
 * A request allows three checks and expires after five minutes; a correct code consumes it.
 *
 * Who learns the code: tests through codeFor, and the person at this machine through onCode (the composition
 * root writes it to the terminal). It is never part of an answer to a client.
 */

export interface MockVerificationOptions {
  clock?: Clock
  ttlSeconds?: number
  maxAttempts?: number
  /**
   * Tests only: derive the code from the request id (codeForRequestId) instead of drawing it. Such a code is
   * public knowledge, so this must never be switched on for a server that somebody else can reach.
   */
  deterministicCodes?: boolean
  /** Called once for every started request with its code. For a local display only; a failure here is ignored. */
  onCode?: (requestId: string, code: string) => void
}

interface PendingRequest {
  code: string
  createdAtMs: number
  attempts: number
}

const DEFAULT_TTL_SECONDS = 300
const DEFAULT_MAX_ATTEMPTS = 3
const systemClock: Clock = { now: () => new Date() }

const CODE_SPACE = 1_000_000

/** The code of a request when deterministicCodes is on. A public function of the id: for tests only. */
export function codeForRequestId(requestId: string): string {
  const digest = createHash('sha256').update(`mock-verification:${requestId}`).digest()
  return String(digest.readUInt32BE(0) % CODE_SPACE).padStart(6, '0')
}

function randomCode(): string {
  return String(randomInt(CODE_SPACE)).padStart(6, '0')
}

export function createMockVerification(options: MockVerificationOptions = {}): MockVerificationService {
  const clock = options.clock ?? systemClock
  const ttlMs = (options.ttlSeconds ?? DEFAULT_TTL_SECONDS) * 1000
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  const pending = new Map<string, PendingRequest>()
  let counter = 0

  return {
    async start() {
      counter += 1
      const requestId = `mock-verify-${String(counter).padStart(6, '0')}`
      const code = options.deterministicCodes === true ? codeForRequestId(requestId) : randomCode()
      pending.set(requestId, { code, createdAtMs: clock.now().getTime(), attempts: 0 })
      try {
        options.onCode?.(requestId, code)
      } catch {
        // The display is a convenience; the request exists either way.
      }
      return { requestId }
    },

    async check({ requestId, code }) {
      const request = pending.get(requestId)
      if (request === undefined) return { ok: false, reason: 'not_found' }
      if (clock.now().getTime() - request.createdAtMs > ttlMs) {
        pending.delete(requestId)
        return { ok: false, reason: 'expired' }
      }
      if (request.attempts >= maxAttempts) return { ok: false, reason: 'too_many_attempts' }
      request.attempts += 1
      if (code.trim() !== request.code) return { ok: false, reason: 'wrong_code' }
      pending.delete(requestId)
      return { ok: true }
    },

    async cancel(requestId) {
      pending.delete(requestId)
    },

    codeFor(requestId) {
      return pending.get(requestId)?.code
    },
  }
}
