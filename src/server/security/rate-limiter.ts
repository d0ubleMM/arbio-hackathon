import { createHash } from 'node:crypto'
import type { Clock } from '../../core/contracts/ids.ts'
import type { RateLimiter } from '../../core/contracts/security.ts'

/**
 * Token bucket per key. A bucket starts full with `capacity` tokens and regains `refillPerSecond` tokens per
 * second of the injected clock. take() removes `cost` tokens or refuses and says when to try again.
 *
 * The number of tracked keys is bounded. A bucket is forgotten only once it is full again; while every tracked
 * bucket is below capacity, a key that is not tracked yet is refused.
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

  // Insertion order is the order of last use: every take() moves its bucket to the end. When room is needed,
  // the search for a refilled bucket starts with the one that has had the most time to refill.
  const buckets = new Map<string, Bucket>()

  function available(bucket: Bucket | undefined, nowMs: number): number {
    if (bucket === undefined) return capacity
    // A clock that jumps backwards neither refills nor drains.
    const elapsedSeconds = Math.max(0, nowMs - bucket.atMs) / 1000
    return Math.min(capacity, bucket.tokens + elapsedSeconds * refillPerSecond)
  }

  /**
   * Makes room for one new key. Only a bucket that has refilled to capacity is forgotten: it is worth exactly
   * what a missing bucket is worth, so forgetting it gives nobody anything. A spent bucket is never dropped,
   * otherwise a flood of fresh keys would hand a full bucket back to a key that had used its budget up.
   * Returns false when every tracked bucket is still below capacity.
   */
  function makeRoom(nowMs: number): boolean {
    if (buckets.size < maxKeys) return true
    for (const [id, bucket] of buckets) {
      if (available(bucket, nowMs) + EPSILON < capacity) continue
      buckets.delete(id)
      if (buckets.size < maxKeys) return true
    }
    return false
  }

  /** Seconds until the first tracked bucket is full again, i.e. until a new key can be tracked. */
  function secondsUntilRoom(nowMs: number): number | undefined {
    if (refillPerSecond === 0) return undefined
    let soonest = Number.POSITIVE_INFINITY
    for (const bucket of buckets.values()) soonest = Math.min(soonest, (capacity - available(bucket, nowMs)) / refillPerSecond)
    return Number.isFinite(soonest) ? Math.max(1, Math.ceil(soonest)) : undefined
  }

  /** Stores the bucket as the most recently used one. False when the key is new and there is no room for it. */
  function store(id: string, bucket: Bucket, nowMs: number): boolean {
    const known = buckets.delete(id)
    if (!known && !makeRoom(nowMs)) return false
    buckets.set(id, bucket)
    return true
  }

  return {
    take(key: string, cost = 1): { ok: boolean; retryAfterSeconds?: number } {
      if (!Number.isFinite(cost) || cost < 0) return { ok: false }
      const id = bucketId(key)
      const nowMs = clock.now().getTime()
      const bucket = buckets.get(id)
      const tokens = available(bucket, nowMs)
      if (tokens + EPSILON >= cost) {
        // A take that costs nothing leaves a full bucket full: nothing to remember.
        if (bucket === undefined && cost === 0) return { ok: true }
        if (store(id, { tokens: Math.max(0, tokens - cost), atMs: bucket === undefined ? nowMs : Math.max(nowMs, bucket.atMs) }, nowMs)) return { ok: true }
        // The limiter tracks as many spent buckets as it may hold. A key it cannot track gets nothing, because
        // an untracked key would have an unlimited budget.
        const retryAfterSeconds = secondsUntilRoom(nowMs)
        return retryAfterSeconds === undefined ? { ok: false } : { ok: false, retryAfterSeconds }
      }
      // A key that keeps being refused counts as recently used.
      if (bucket !== undefined) store(id, bucket, nowMs)
      // A cost above the capacity, or a bucket that never refills, cannot be waited out.
      if (cost > capacity || refillPerSecond === 0) return { ok: false }
      return { ok: false, retryAfterSeconds: Math.ceil((cost - tokens) / refillPerSecond) }
    },
  }
}
