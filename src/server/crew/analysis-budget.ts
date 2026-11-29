import type { HttpDeps, RateLimiter } from '@core/contracts'
import { createRateLimiter } from '../security/rate-limiter'

const budgets = new WeakMap<HttpDeps['engine'], RateLimiter>()

/** The portal and signed crew channel charge the same assignee for new media processing. */
export function crewAnalysisBudget(engine: HttpDeps['engine']): RateLimiter {
  let budget = budgets.get(engine)
  if (!budget) {
    budget = createRateLimiter({ capacity:6, refillPerSecond:1/45, clock:{now:() => new Date()} })
    budgets.set(engine,budget)
  }
  return budget
}
