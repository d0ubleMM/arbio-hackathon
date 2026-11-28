import { createHash } from 'node:crypto'
import type { Clock, MockVerificationService } from '@core/contracts'

/**
 * One-time codes without a provider. Request ids count up; the six-digit code is derived from the request
 * id, so tests and the demo console can know it. A request allows three checks and expires after five
 * minutes; a correct code consumes it.
 */

export interface MockVerificationOptions {
  clock?: Clock
  ttlSeconds?: number
  maxAttempts?: number
}

interface PendingRequest {
  code: string
  createdAtMs: number
  attempts: number
}

const DEFAULT_TTL_SECONDS = 300
const DEFAULT_MAX_ATTEMPTS = 3
const systemClock: Clock = { now: () => new Date() }

export function codeForRequestId(requestId: string): string {
  const digest = createHash('sha256').update(`mock-verification:${requestId}`).digest()
  return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0')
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
      pending.set(requestId, { code: codeForRequestId(requestId), createdAtMs: clock.now().getTime(), attempts: 0 })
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
