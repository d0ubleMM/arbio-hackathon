import type { RateLimiter } from '../../core/contracts/security'

/** Audio work uses a booking or staff bucket separate from ordinary reads. */
export function takeSpeechBudget(limiter: RateLimiter, role: 'guest' | 'staff', participant: string) {
  return limiter.take(role + '-speech:' + participant, 10)
}
