import type { CoreDeps, KnowledgeEntry, Money, NewEvent, RuleEffect, WorldState } from '@core/contracts'
import { emit } from './events'
import { liveEntries, precedents } from './lookup'
import { categoryLabelDe, formatEuro } from './text'

export const COMPENSATION_PREFIX = 'compensation.'
/** How many consistent approvals it takes before the agent offers to decide alone. */
export const MIN_PRECEDENTS = 3

function euros(amountMinor: number): Money {
  return { amountMinor, currency: 'EUR' }
}

function approvedAmount(entry: KnowledgeEntry): number | undefined {
  return typeof entry.value === 'number' && Number.isInteger(entry.value) && entry.value > 0 ? entry.value : undefined
}

function sameEffect(a: RuleEffect, b: RuleEffect): boolean {
  if (a.kind !== 'auto_approve_compensation' || b.kind !== 'auto_approve_compensation') return false
  return a.category === b.category && a.max.amountMinor === b.max.amountMinor && a.max.currency === b.max.currency
}

function proposalText(category: string, amounts: number[], max: number): string {
  const highest = Math.max(...amounts)
  const range = highest === max ? `jedes Mal ${formatEuro(euros(max))}` : `${formatEuro(euros(max))} bis ${formatEuro(euros(highest))}`
  return (
    `Bei ${categoryLabelDe(category)} wurde ${amounts.length}-mal eine Entschädigung genehmigt (${range}) und nie abgelehnt: ` +
    `Darf ich solche Fälle ab jetzt bis ${formatEuro(euros(max))} selbst entscheiden?`
  )
}

/** The proposal one key's precedents justify, if any. Only confirmed precedents count; money never rests on reports. */
function proposalFor(world: WorldState, key: string): { effect: RuleEffect; basedOn: KnowledgeEntry[]; text: string } | undefined {
  const entries = precedents(world, key).filter((entry) => entry.trust === 'confirmed')
  const approvals = entries.filter((entry) => approvedAmount(entry) !== undefined)
  if (approvals.length < MIN_PRECEDENTS || approvals.length !== entries.length) return undefined
  const amounts = approvals.map((entry) => approvedAmount(entry) ?? 0)
  const max = Math.min(...amounts)
  const category = key.slice(COMPENSATION_PREFIX.length)
  const effect: RuleEffect = { kind: 'auto_approve_compensation', category, max: euros(max) }
  return { effect, basedOn: approvals, text: proposalText(category, amounts, max) }
}

/**
 * What the agent may already grant alone in this category: the policy's own limit, raised by approved rules.
 * Mirrors the policy, where an approved rule only ever raises the limit.
 */
function currentLimit(world: WorldState, deps: CoreDeps, category: string): number {
  const money = deps.policyRules.money
  const perCategory: Partial<Record<string, { autoApproveMax: Money }>> = money.perCategory
  const own = Object.hasOwn(perCategory, category) ? perCategory[category]?.autoApproveMax : undefined
  let limit = (own ?? money.autoApproveMaxPerCase).amountMinor
  for (const rule of world.approvedRules) {
    if (rule.kind === 'auto_approve_compensation' && rule.category === category && rule.max.amountMinor > limit) limit = rule.max.amountMinor
  }
  return limit
}

export function proposeRules(world: WorldState, deps: CoreDeps): NewEvent[] {
  const keys = new Set(
    liveEntries(world)
      .filter((entry) => entry.kind === 'precedent' && entry.key.startsWith(COMPENSATION_PREFIX) && entry.key.length > COMPENSATION_PREFIX.length)
      .map((entry) => entry.key),
  )
  const existing = Object.values(world.ruleProposals).map((proposal) => proposal.effect)
  const events: NewEvent[] = []
  for (const key of [...keys].sort()) {
    const proposal = proposalFor(world, key)
    if (proposal === undefined || existing.some((effect) => sameEffect(effect, proposal.effect))) continue
    // A rule up to an amount the agent may already grant would change nothing once approved.
    if (proposal.effect.kind !== 'auto_approve_compensation') continue
    if (proposal.effect.max.amountMinor <= currentLimit(world, deps, proposal.effect.category)) continue
    events.push(
      emit({
        type: 'rule.proposed',
        ruleProposalId: deps.ids.next('rule'),
        basedOn: proposal.basedOn.map((entry) => entry.id),
        text: proposal.text,
        effect: proposal.effect,
      }),
    )
  }
  return events
}
