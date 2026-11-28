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

/** Whether an amount lies above a level ("above X needs ..."). A level that cannot be read counts as exceeded. */
export function exceeds(amountMinor: number, level: unknown): boolean {
  return !(isMoney(level) && amountMinor <= level.amountMinor)
}

/**
 * A finite, non-negative number as the exact fraction of its shortest decimal form: 0.29 is 29/100, 1.5e-7 is
 * 15/10^8. The rules say 0.29, and 0.29 x 100 cents is 29, even though 0.29 * 100 is 28.999999999999996.
 */
function decimalFraction(value: number): { numerator: bigint; denominator: bigint } | undefined {
  if (!Number.isFinite(value) || value < 0) return undefined
  const [mantissa = '', exponent] = String(value).split('e')
  const [whole = '', fraction = ''] = mantissa.split('.')
  const digits = BigInt(whole + fraction)
  const scale = fraction.length - (exponent === undefined ? 0 : Number(exponent))
  return scale >= 0 ? { numerator: digits, denominator: 10n ** BigInt(scale) } : { numerator: digits * 10n ** BigInt(-scale), denominator: 1n }
}

/** floor(amountMinor x share) for a share in 0..1, computed exactly; undefined when either is not usable. */
export function floorShareOf(amountMinor: unknown, share: unknown): number | undefined {
  if (!isMinor(amountMinor) || typeof share !== 'number' || !(share >= 0 && share <= 1)) return undefined
  const fraction = decimalFraction(share)
  if (fraction === undefined) return undefined
  return Number((BigInt(amountMinor) * fraction.numerator) / fraction.denominator)
}

/** For internal reasons only, e.g. "12.50 EUR". */
export function formatMinor(amountMinor: number): string {
  if (!isMinor(amountMinor)) return 'an unreadable amount'
  const cents = String(amountMinor % 100).padStart(2, '0')
  return `${Math.trunc(amountMinor / 100)}.${cents} EUR`
}

/** A limit or level from the rules for internal reasons; unvalidated rules may hold something else. */
export function formatLevel(level: unknown): string {
  return isMoney(level) ? formatMinor(level.amountMinor) : 'an unreadable amount'
}

/**
 * Compile-time exhaustiveness check. Unlike assertNever it does not throw: when unvalidated data reaches a
 * branch that the types rule out, the policy answers with its closed default instead of crashing.
 */
export function unreachable(_value: never): void {}
