import type { CaseState, CompensationState, PolicyInput, PolicyRules, PolicySubject, PolicyVerdict, RuleEffect } from '@core/contracts'
import { eur, formatMinor, isMinor, isMoney, limitOrZero } from './minor'
import { POLICY_RULE } from './rule-ids'
import { deny } from './verdict'

type CompensationSubject = Extract<PolicySubject, { kind: 'compensation' }>

/** Compensation in one of these states has been granted and uses up the limits. */
const GRANTED: ReadonlySet<CompensationState['status']> = new Set(['approved', 'offered', 'accepted'])

/** Everything the decision rests on, in minor units. */
interface Budget {
  /** floor(total price x maximum share); 0 when it cannot be computed. */
  hardCap: number
  grantedOnReservation: number
  /** What the agent may grant alone in this case: default or per-category override, raised by an approved rule. */
  caseLimit: number
  /** The same limit as it would be without a rule approved by staff. */
  caseLimitBeforeRule: number
  reservationLimit: number
  hardCapLeft: number
  caseLimitLeft: number
  caseLimitLeftBeforeRule: number
  reservationLimitLeft: number
}

/** A rule that fired and the internal reason that goes with it. */
interface Finding {
  ruleId: string
  reason: string
}

/**
 * Money already granted in one case. An entry whose amount cannot be read counts as unbounded, so that
 * damaged state leaves nothing to grant instead of resetting the limits.
 */
function grantedIn(caseState: CaseState): number {
  let sum = 0
  for (const entry of caseState.compensation) {
    if (!GRANTED.has(entry.status)) continue
    const amount = (entry.amount ?? entry.requested)?.amountMinor
    sum += isMinor(amount) ? amount : Number.POSITIVE_INFINITY
  }
  return sum
}

/**
 * Summed from the world directly. The case under evaluation is normally the one stored in the world; if the
 * two snapshots differ, the larger sum counts. An earlier grant under the same rule counts like any other.
 */
function grantedAmounts(input: PolicyInput): { inCase: number; onReservation: number } {
  const own = input.case
  let inCase = grantedIn(own)
  let inOtherCases = 0
  for (const other of Object.values(input.world.cases)) {
    if (other.reservationId !== own.reservationId) continue
    if (other.id === own.id) inCase = Math.max(inCase, grantedIn(other))
    else inOtherCases += grantedIn(other)
  }
  return { inCase, onReservation: inCase + inOtherCases }
}

/**
 * floor(total x share), exactly as written: where floating point lands just below a whole cent (100 x 0.29
 * is 28.999999999999996) the cap is the lower cent. The share is confined to 0..1; an unreadable price or
 * share gives a cap of 0.
 */
function hardCapOf(input: PolicyInput): number {
  const total = input.reservation.totalPrice?.amountMinor
  const share = input.rules.money.maxShareOfReservationTotal
  if (!isMinor(total) || typeof share !== 'number' || !(share >= 0)) return 0
  const cap = Math.floor(total * Math.min(share, 1))
  return isMinor(cap) ? cap : 0
}

function caseLimitOf(rules: PolicyRules, approvedRules: readonly RuleEffect[], category: string): { limit: number; beforeRule: number } {
  const perCategory = rules.money.perCategory
  // Own keys only: a category named "constructor" must not pick up something inherited.
  const beforeRule = limitOrZero(Object.hasOwn(perCategory, category) ? perCategory[category]?.autoApproveMax : rules.money.autoApproveMaxPerCase)
  let limit = beforeRule
  for (const rule of approvedRules) {
    if (rule.kind !== 'auto_approve_compensation' || rule.category !== category) continue
    // An approved rule raises the limit, it never lowers it; one with an unreadable amount changes nothing.
    if (isMoney(rule.max) && rule.max.amountMinor > limit) limit = rule.max.amountMinor
  }
  return { limit, beforeRule }
}

function budgetOf(input: PolicyInput, category: string): Budget {
  const hardCap = hardCapOf(input)
  const granted = grantedAmounts(input)
  const caseLimit = caseLimitOf(input.rules, input.world.approvedRules ?? [], category)
  const reservationLimit = limitOrZero(input.rules.money.autoApproveMaxPerReservation)
  return {
    hardCap,
    grantedOnReservation: granted.onReservation,
    caseLimit: caseLimit.limit,
    caseLimitBeforeRule: caseLimit.beforeRule,
    reservationLimit,
    hardCapLeft: Math.max(0, hardCap - granted.onReservation),
    caseLimitLeft: Math.max(0, caseLimit.limit - granted.inCase),
    caseLimitLeftBeforeRule: Math.max(0, caseLimit.beforeRule - granted.inCase),
    reservationLimitLeft: Math.max(0, reservationLimit - granted.onReservation),
  }
}

function left(remaining: number, limit: number): string {
  return `${formatMinor(remaining)} left of ${formatMinor(limit)}`
}

/** Requests that are refused before any limit is looked at. */
function refusal(input: PolicyInput, subject: CompensationSubject): PolicyVerdict | undefined {
  if (!isMoney(subject.amount)) {
    return deny(POLICY_RULE.moneyInvalidAmount, 'the requested amount is not a whole, non-negative number of EUR cents')
  }
  if (input.case.reservationId !== input.reservation.id) {
    return deny(POLICY_RULE.moneyReservationMismatch, 'the case does not belong to the reservation the limits would be derived from')
  }
  return undefined
}

/** What shaped the amount and its limit in the case before the auto limits are applied. */
function contextFindings(requested: number, amount: number, budget: Budget): Finding[] {
  const findings: Finding[] = []
  if (amount < requested) {
    findings.push({
      ruleId: POLICY_RULE.moneyHardCap,
      reason: `requested ${formatMinor(requested)} exceeds the hard cap (${left(budget.hardCapLeft, budget.hardCap)}); clipped to ${formatMinor(amount)}`,
    })
  }
  // The approved rule is named only where it decides: the amount fits the case because of it.
  if (amount > budget.caseLimitLeftBeforeRule && amount <= budget.caseLimitLeft) {
    findings.push({
      ruleId: POLICY_RULE.moneyApprovedRule,
      reason: `a staff-approved rule raises the auto limit of this category from ${formatMinor(budget.caseLimitBeforeRule)} to ${formatMinor(budget.caseLimit)}`,
    })
  }
  return findings
}

/** The auto limits the amount does not fit. Written so that an unreadable limit (NaN) counts as exceeded. */
function exceededAutoLimits(amount: number, budget: Budget): Finding[] {
  const findings: Finding[] = []
  if (!(amount <= budget.caseLimitLeft)) {
    findings.push({
      ruleId: POLICY_RULE.moneyAutoLimitCase,
      reason: `${formatMinor(amount)} exceeds what may be granted without a person in this case (${left(budget.caseLimitLeft, budget.caseLimit)})`,
    })
  }
  if (!(amount <= budget.reservationLimitLeft)) {
    findings.push({
      ruleId: POLICY_RULE.moneyAutoLimitReservation,
      reason: `${formatMinor(amount)} exceeds what may be granted without a person on this reservation (${left(budget.reservationLimitLeft, budget.reservationLimit)})`,
    })
  }
  return findings
}

/** Above staffSecondFactorAbove the approval itself needs a second factor; the verdict says so. */
function secondFactorFindings(amount: number, rules: PolicyRules): Finding[] {
  const level = rules.money.staffSecondFactorAbove
  if (isMoney(level) && amount <= level.amountMinor) return []
  return [{ ruleId: POLICY_RULE.moneyStaffSecondFactor, reason: 'the amount is above the level up to which one staff approval is enough; a second factor is needed' }]
}

function verdictOf(outcome: PolicyVerdict['outcome'], findings: Finding[], extraReasons: string[], clippedTo: number | undefined): PolicyVerdict {
  const verdict: PolicyVerdict = {
    outcome,
    ruleIds: findings.map((finding) => finding.ruleId),
    reasons: [...findings.map((finding) => finding.reason), ...extraReasons],
  }
  if (clippedTo !== undefined) verdict.clippedTo = eur(clippedTo)
  return verdict
}

/**
 * Compensation is bounded three times: by the hard cap (a share of the reservation price that all
 * compensation of the reservation together may not exceed), by what the agent may grant alone in one case
 * and by what it may grant alone over all cases of the reservation. Amounts above the hard cap are clipped;
 * amounts above an auto limit need a person. allow and allow_clipped are only returned for an amount that
 * fits every remaining limit.
 */
export function evaluateCompensation(input: PolicyInput, subject: CompensationSubject): PolicyVerdict {
  const refused = refusal(input, subject)
  if (refused !== undefined) return refused

  const budget = budgetOf(input, subject.category)
  if (budget.hardCapLeft <= 0) {
    return deny(
      POLICY_RULE.moneyHardCap,
      `nothing is left of the hard cap of ${formatMinor(budget.hardCap)} (${formatMinor(budget.grantedOnReservation)} already granted on this reservation)`,
    )
  }

  const requested = subject.amount.amountMinor
  const amount = Math.min(requested, budget.hardCapLeft)
  const clippedTo = amount < requested ? amount : undefined
  const context = contextFindings(requested, amount, budget)
  const exceeded = exceededAutoLimits(amount, budget)

  if (exceeded.length > 0) {
    return verdictOf('needs_staff_approval', [...context, ...exceeded, ...secondFactorFindings(amount, input.rules)], [], clippedTo)
  }
  const within = `${formatMinor(amount)} is within the auto limit of the case (${left(budget.caseLimitLeft, budget.caseLimit)}) and of the reservation (${left(budget.reservationLimitLeft, budget.reservationLimit)})`
  return verdictOf(clippedTo === undefined ? 'allow' : 'allow_clipped', context, [within], clippedTo)
}
