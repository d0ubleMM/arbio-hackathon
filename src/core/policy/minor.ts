import type { Money } from '@core/contracts'

/**
 * Amounts are whole numbers of minor units (cents). Anything else (fractions, NaN, negative values, numbers
 * beyond the safe integer range) is not an amount: the policy rejects it instead of rounding it.
 */
export function isMinor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function isMoney(value: unknown): value is Money {
  if (typeof value !== 'object' || value === null) return false
  if (!('amountMinor' in value) || !('currency' in value)) return false
  return isMinor(value.amountMinor) && value.currency === 'EUR'
}

export function eur(amountMinor: number): Money {
  return { amountMinor, currency: 'EUR' }
}

/** A limit that cannot be read authorises nothing. */
export function limitOrZero(limit: unknown): number {
  return isMoney(limit) ? limit.amountMinor : 0
}

/** For internal reasons only, e.g. "12.50 EUR". */
export function formatMinor(amountMinor: number): string {
  if (!isMinor(amountMinor)) return 'an unreadable amount'
  const cents = String(amountMinor % 100).padStart(2, '0')
  return `${Math.trunc(amountMinor / 100)}.${cents} EUR`
}

/**
 * Compile-time exhaustiveness check. Unlike assertNever it does not throw: when unvalidated data reaches a
 * branch that the types rule out, the policy answers with its closed default instead of crashing.
 */
export function unreachable(_value: never): void {}
