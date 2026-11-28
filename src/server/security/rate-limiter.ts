import { createHash } from 'node:crypto'
import type { Clock, RateLimiter } from '@core/contracts'

/**
 * Token bucket per key. A bucket starts full with `capacity` tokens and regains `refillPerSecond` tokens per
 * second of the injected clock. take() removes `cost` tokens or refuses and says when to try again.
 */

const DEFAULT_MAX_KEYS = 10_000
/** Absorbs floating point rounding, so that a bucket is full again exactly when it should be. */
const EPSILON = 1e-9

/** The state right after the last successful take. A refused take changes nothing. */
interface Bucket {
  tokens: number
  atMs: number
}

/**
 * Keys are often IP addresses or link tokens. Hashing them keeps such values out of memory and gives every
 * entry the same small size, whatever a client sends.
 */
const bucketId = (key: string): string => createHash('sha256').update(String(key)).digest('base64url')

export function createRateLimiter(options: { capacity: number; refillPerSecond: number; clock: Clock; maxKeys?: number }): RateLimiter {
  const { capacity, refillPerSecond, clock } = options
  const maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS
  if (!Number.isFinite(capacity) || capacity <= 0) throw new RangeError('capacity must be a positive number')
  if (!Number.isFinite(refillPerSecond) || refillPerSecond < 0) throw new RangeError('refillPerSecond must not be negative')
  if (!Number.isInteger(maxKeys) || maxKeys < 1) throw new RangeError('maxKeys must be a positive whole number')

  // Insertion order is the order of last use: every take() moves its bucket to the end.
  const buckets = new Map<string, Bucket>()

  function available(bucket: Bucket | undefined, nowMs: number): number {
    if (bucket === undefined) return capacity
    // A clock that jumps backwards neither refills nor drains.
    const elapsedSeconds = Math.max(0, nowMs - bucket.atMs) / 1000
    return Math.min(capacity, bucket.tokens + elapsedSeconds * refillPerSecond)
  }

  /** The bound on tracked keys: the least recently used bucket goes first; it has had the most time to refill. */
  function store(id: string, bucket: Bucket): void {
    buckets.delete(id)
    for (const leastRecentlyUsed of buckets.keys()) {
      if (buckets.size < maxKeys) break
      buckets.delete(leastRecentlyUsed)
    }
    buckets.set(id, bucket)
  }

  return {
    take(key: string, cost = 1): { ok: boolean; retryAfterSeconds?: number } {
      if (!Number.isFinite(cost) || cost < 0) return { ok: false }
      const id = bucketId(key)
      const nowMs = clock.now().getTime()
      const bucket = buckets.get(id)
      const tokens = available(bucket, nowMs)
      if (tokens + EPSILON >= cost) {
        store(id, { tokens: Math.max(0, tokens - cost), atMs: bucket === undefined ? nowMs : Math.max(nowMs, bucket.atMs) })
        return { ok: true }
      }
      // A key that keeps being refused counts as recently used, so it is not the first one to be dropped.
      if (bucket !== undefined) store(id, bucket)
      // A cost above the capacity, or a bucket that never refills, cannot be waited out.
      if (cost > capacity || refillPerSecond === 0) return { ok: false }
      return { ok: false, retryAfterSeconds: Math.ceil((cost - tokens) / refillPerSecond) }
    },
  }
}
