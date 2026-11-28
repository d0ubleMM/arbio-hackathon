import { isConfirmed } from '@core/contracts'
import type { CompensationRule, FactAssertion, FactSet, Money, Reservation } from '@core/contracts'
import { eur, isMinor, isMoney, unreachable } from './minor'

/** A percentage is read to six decimal places and then handled as a whole number. */
const PERCENT_SCALE = 1_000_000
const MAX_MINOR = BigInt(Number.MAX_SAFE_INTEGER)

export interface CompensationOptions {
  /**
   * Count the stated nights only if someone confirmed them (CONFIRMED_PROVENANCES); a number that a model
   * merely read out of a message then counts as one night. Off by default, so that an amount can be shown
   * with the plan before the guest confirms it. PolicyApi does not declare this parameter yet; until it
   * does, a caller gets the same answer by passing only the confirmed facts.
   */
  confirmedOnly?: boolean
}

/**
 * What a compensation rule yields before any limit.
 *
 * Amounts are computed with whole numbers only (BigInt), never with floating point: 15 % of 790 cents over
 * 3 nights is exactly 39.5 and has to round to 40, while 790 / 3 * 15 / 100 evaluates to 39.49999999999999.
 * Data that cannot be an amount (no nights, a negative percentage, a fractional price) yields zero.
 */
export function computeCompensation(rule: CompensationRule, reservation: Reservation, facts: FactSet, options: CompensationOptions = {}): Money {
  const basis = rule.basis
  switch (basis.type) {
    case 'fixed':
      return eur(isMoney(basis.amount) ? basis.amount.amountMinor : 0)
    case 'percent_of_nightly_rate':
      return eur(percentOfNightlyRate(basis.percent, reservation, statedNights(basis.nightsFact, facts, options)))
    default:
      unreachable(basis)
      return eur(0)
  }
}

function percentOfNightlyRate(percent: number, reservation: Reservation, stated: number | undefined): number {
  const total = reservation.totalPrice?.amountMinor
  const nights = reservation.nights
  if (!isMinor(total) || !isMinor(nights) || nights < 1) return 0
  const scaledPercent = scalePercent(percent)
  if (scaledPercent === undefined) return 0

  // round(totalPrice / nights * percent / 100), as one exact fraction.
  const perNight = divideRoundHalfUp(BigInt(total) * scaledPercent, BigInt(nights) * 100n * BigInt(PERCENT_SCALE))
  const amount = perNight * BigInt(affectedNights(stated, nights))
  return Number(amount > MAX_MINOR ? MAX_MINOR : amount)
}

function scalePercent(percent: number): bigint | undefined {
  if (typeof percent !== 'number' || !(percent >= 0)) return undefined
  const scaled = Math.round(percent * PERCENT_SCALE)
  return Number.isFinite(scaled) ? BigInt(scaled) : undefined
}

/** Both arguments non-negative, denominator positive. Exactly half rounds up, like Math.round. */
function divideRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (2n * numerator + denominator) / (2n * denominator)
}

/** The number in the named fact, if the rule names one and the case holds a usable number for it. */
function statedNights(nightsFact: string | undefined, facts: FactSet, options: CompensationOptions): number | undefined {
  if (nightsFact === undefined) return undefined
  // Own keys only: a fact named "constructor" must not resolve to something inherited.
  const assertion: FactAssertion | undefined = Object.hasOwn(facts, nightsFact) ? facts[nightsFact] : undefined
  if (assertion === undefined) return undefined
  if (options.confirmedOnly === true && !isConfirmed(assertion)) return undefined
  return typeof assertion.value === 'number' && Number.isFinite(assertion.value) ? assertion.value : undefined
}

/** Whole nights: the stated number (default 1), at least 1 and at most the nights of the reservation. */
function affectedNights(stated: number | undefined, reservationNights: number): number {
  const nights = stated === undefined ? 1 : Math.floor(stated)
  return Math.min(Math.max(nights, 1), reservationNights)
}
