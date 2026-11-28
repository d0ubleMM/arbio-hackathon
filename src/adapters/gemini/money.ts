import type { Money } from '@core/contracts'

/** No single job estimate or approval in this business is larger; anything above is a misread number. */
const MAX_EUR = 1_000_000

/**
 * Models are asked for amounts in euros as people say them ("about 50 euros") and never for cents: unit
 * slips are the common error. Here the number becomes Money in minor units, or nothing at all if it is
 * not a plain non-negative amount. What may be done with the amount is decided by the policy, not here.
 */
export function eurosToMoney(value: unknown): Money | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_EUR) return undefined
  return { amountMinor: Math.round(value * 100), currency: 'EUR' }
}
