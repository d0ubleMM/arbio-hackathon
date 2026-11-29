import { SERVICE_VOUCHER } from '../contracts/service-recovery'
import { reportedIssue } from '../service-recovery/state'
import { currentCompensationEntry, guestRequestedCompensation } from '../compensation-request'
import type { CaseState, CompensationState, PolicyInput, PolicyRules, PolicySubject, PolicyVerdict, RuleEffect, Team } from '@core/contracts'
import { alwaysHumanFinding, isAlwaysHuman } from './categories'
import { fixFirstFinding } from './fix-first'
import { eur, exceeds, floorShareOf, formatLevel, formatMinor, isMinor, isMoney, limitOrZero } from './minor'
import { POLICY_RULE } from './rule-ids'
import { deny, denyFor, needsStaffApproval, type Finding } from './verdict'
import { isCaseCategory, teamFromRules } from './vocabulary'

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

/**
 * Money already granted in one case. An entry whose amount cannot be read counts as unbounded, so that
 * damaged state leaves nothing to grant instead of resetting the limits.
 */
function grantedIn(caseState: CaseState, replacement?: string): number {
  let sum = 0
  for (const entry of caseState.compensation) {
    if (!GRANTED.has(entry.status)) continue
    if (entry.ruleId === replacement && entry.status !== 'accepted' && !currentCompensationEntry(caseState, entry)) continue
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
  // Reassessing an expired offer reuses its provisional allocation. Completed grants still count.
  const replacement = input.subject.kind === 'compensation' ? input.subject.ruleId : undefined
  let inCase = grantedIn(own, replacement)
  let inOtherCases = 0
  for (const other of Object.values(input.world.cases)) {
    if (other.reservationId !== own.reservationId) continue
    if (other.id === own.id) inCase = Math.max(inCase, grantedIn(other, replacement))
    else inOtherCases += grantedIn(other)
  }
  return { inCase, onReservation: inCase + inOtherCases }
}

/** floor(total x share), exactly. A share above 1 counts as 1; an unreadable price or share gives a cap of 0. */
function hardCapOf(input: PolicyInput): number {
  const total = input.reservation.totalPrice
  const share = input.rules.money.maxShareOfReservationTotal
  if (!isMoney(total)) return 0
  return floorShareOf(total.amountMinor, typeof share === 'number' ? Math.min(share, 1) : share) ?? 0
}

/** A category outside CASE_CATEGORIES has no entry of its own and uses the default limit. */
function baseLimitOf(rules: PolicyRules, category: string): unknown {
  const perCategory = rules.money.perCategory
  // Own keys only: a category named "constructor" must not pick up something inherited.
  if (!isCaseCategory(category) || !Object.hasOwn(perCategory, category)) return rules.money.autoApproveMaxPerCase
  return perCategory[category]?.autoApproveMax
}

function caseLimitOf(rules: PolicyRules, approvedRules: readonly RuleEffect[], category: string): { limit: number; beforeRule: number } {
  const beforeRule = limitOrZero(baseLimitOf(rules, category))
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
function refusal(input: PolicyInput, subject: CompensationSubject): Finding | undefined {
  if (!isMoney(subject.amount)) {
    return { ruleId: POLICY_RULE.moneyInvalidAmount, reason: 'the requested amount is not a whole, non-negative number of EUR cents' }
  }
  if (input.case.reservationId !== input.reservation.id) {
    return { ruleId: POLICY_RULE.moneyReservationMismatch, reason: 'the case does not belong to the reservation the limits would be derived from' }
  }
  // The category picks the limits and decides about always-human: it has to be the category of the case.
  if (subject.category !== input.case.category) {
    return { ruleId: POLICY_RULE.moneyCategoryMismatch, reason: 'the request names another category than the case it is for' }
  }
  if (grantedUnderRule(input, subject.ruleId)) {
    return {
      ruleId: POLICY_RULE.moneyAlreadyGranted,
      reason: 'the case was already granted compensation under this rule; a new proposal would replace that grant in the case record, so a person decides about more',
    }
  }
  if (subject.ruleId === SERVICE_VOUCHER) {
    const limit = input.rules.money.serviceRecoveryVoucher
    const stored = input.world.cases[input.case.id]
    if (!stored?.serviceRecovery || !reportedIssue(stored) || !limit || !isMoney(limit) ||
        subject.amount.amountMinor <= 0 || subject.amount.amountMinor > limit.amountMinor) {
      return { ruleId: POLICY_RULE.moneyGuestRequest, reason: 'no eligible acoustic service recovery at this amount' }
    }
    return undefined
  }
  if (!guestRequestedCompensation(input.case)) return { ruleId: POLICY_RULE.moneyGuestRequest, reason: 'the guest has not requested compensation for this case' }
  return undefined
}

/** Whether either copy of the case holds a granted entry for the rule. */
function grantedUnderRule(input: PolicyInput, ruleId: string): boolean {
  const cases = input.world.cases
  const stored = Object.hasOwn(cases, input.case.id) ? cases[input.case.id] : undefined
  return [input.case, stored].some(copy => copy?.compensation.some(entry => entry.ruleId === ruleId && GRANTED.has(entry.status) &&
    (entry.status === 'accepted' || !guestRequestedCompensation(copy) || currentCompensationEntry(copy, entry))) === true)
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

/**
 * The approval levels are measured on everything the reservation would then have been granted, not on this
 * amount alone: otherwise a large compensation split into small ones would never reach them. They also bound
 * what the agent grants alone, whatever the auto limits and approved rules say.
 */
function levelFindings(total: number, rules: PolicyRules): { senior?: Finding; secondFactor?: Finding } {
  const reached = `the reservation would have been granted ${formatMinor(total)} in total`
  const findings: { senior?: Finding; secondFactor?: Finding } = {}
  if (exceeds(total, rules.money.seniorApprovalAbove)) {
    const level = formatLevel(rules.money.seniorApprovalAbove)
    findings.senior = { ruleId: POLICY_RULE.moneySeniorApproval, reason: `${reached}, above ${level}: senior people and Finance decide` }
  }
  if (exceeds(total, rules.money.staffSecondFactorAbove)) {
    const level = formatLevel(rules.money.staffSecondFactorAbove)
    findings.secondFactor = { ruleId: POLICY_RULE.moneyStaffSecondFactor, reason: `${reached}, above ${level}: the approval needs a second factor` }
  }
  return findings
}

/** Senior people decide above their level; the approval team above the agent's limits; Guest Communication within them. */
function approverOf(rules: PolicyRules, senior: boolean, aboveAgentLimits: boolean): Team {
  if (senior) return teamFromRules(rules.money.seniorApprovalTeam)
  if (aboveAgentLimits) return teamFromRules(rules.money.approvalTeam)
  return 'guest_comms'
}

function withAmount(verdict: PolicyVerdict, clippedTo: number | undefined): PolicyVerdict {
  if (clippedTo !== undefined) verdict.clippedTo = eur(clippedTo)
  return verdict
}

/**
 * Compensation is bounded three times: by the hard cap (a share of the reservation price that all
 * compensation of the reservation together may not exceed), by what the agent may grant alone in one case
 * and by what it may grant alone over all cases of the reservation. Amounts above the hard cap are clipped;
 * amounts above an auto limit or an approval level need a person, and so does any amount in a category a
 * person always handles. allow and allow_clipped are only returned for an amount that fits every remaining
 * limit and level.
 */
export function evaluateCompensation(input: PolicyInput, subject: CompensationSubject): PolicyVerdict {
  const blocked = refusal(input, subject) ?? fixFirstFinding(input)
  if (blocked !== undefined) return denyFor(blocked)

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
  const levels = levelFindings(budget.grantedOnReservation + amount, input.rules)
  const alwaysHuman = isAlwaysHuman(input.rules, subject.category)
    ? alwaysHumanFinding(subject.category, 'compensation goes to a person even within the limits')
    : undefined
  const forPerson = [...exceeded, levels.senior, levels.secondFactor, alwaysHuman].filter((finding) => finding !== undefined)

  if (forPerson.length === 0) {
    const within = `${formatMinor(amount)} is within the auto limit of the case (${left(budget.caseLimitLeft, budget.caseLimit)}) and of the reservation (${left(budget.reservationLimitLeft, budget.reservationLimit)})`
    const verdict: PolicyVerdict = { outcome: clippedTo === undefined ? 'allow' : 'allow_clipped', ruleIds: context.map((f) => f.ruleId), reasons: [...context.map((f) => f.reason), within] }
    return withAmount(verdict, clippedTo)
  }

  const aboveAgentLimits = exceeded.length > 0 || levels.secondFactor !== undefined
  const verdict = needsStaffApproval([...context, ...forPerson], approverOf(input.rules, levels.senior !== undefined, aboveAgentLimits))
  if (levels.secondFactor !== undefined) verdict.secondFactor = true
  return withAmount(verdict, clippedTo)
}
