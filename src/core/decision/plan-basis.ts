import { cleaningVisitRule, liveCleaningJob, newArrivalCleaning, ownCleaningWork } from '../live-cleanliness'
import { guestRequestedCompensation, isCompensationWork } from '../compensation-request'
import type { CompensationRule, FactSet, FactValue, Playbook, PlanState, SystemActionRule, WorkRule } from '@core/contracts'
import type { CaseView } from './case-view'
import { conditionFacts, knownValue } from './facts'

/** What a plan would rest on now: the work it lists and the fact values that decided it. */
export interface PlanBasis {
  work: WorkRule[]
  compensation: CompensationRule[]
  systemActions: SystemActionRule[]
  factKeys: string[]
}

export function planBasis(view: CaseView, playbook: Playbook, facts: FactSet): PlanBasis {
  const api = view.deps.playbook
  const requested = guestRequestedCompensation(view.case)
  const work = api.applicableWork(playbook, facts, { confirmedOnly: false })
    .filter(rule => (requested || !isCompensationWork(rule)) && !newArrivalCleaning(view.case, rule, view.world))
  for (const id of view.case.ticketIds) {
    const job = view.world.tickets[id]
    if (ownCleaningWork(view.case, job) && liveCleaningJob(job) && job.status === 'open') work.push(cleaningVisitRule(job))
  }
  const compensation = requested ? api.applicableCompensation(playbook, facts).filter(rule => rule.offer === 'proactive') : []
  const done = new Set(view.case.systemActions.map(entry => entry.ruleId))
  const systemActions = api.applicableSystemActions(playbook, facts).filter(rule => !done.has(rule.id))
  const keys: string[] = []
  for (const rule of [...work, ...compensation, ...systemActions]) conditionFacts(rule.when, keys)
  return { work, compensation, systemActions, factKeys: keys.filter(key => knownValue(facts, key) !== undefined) }
}

/** The value a fact had when the plan was proposed; looked-up facts that were never asserted use today's value. */
function valueWhenProposed(view: CaseView, plan: PlanState, key: string, facts: FactSet): FactValue | undefined {
  let found: FactValue | undefined
  let asserted = false
  for (const assertion of view.case.factHistory) {
    if (assertion.key !== key) continue
    asserted = true
    if (assertion.at <= plan.proposedAt) found = assertion.value
  }
  return asserted ? found : knownValue(facts, key)
}

/** A proposed or confirmed plan already covers this work on the same fact values. */
export function planIsCurrent(view: CaseView, basis: PlanBasis, facts: FactSet): boolean {
  const plan = view.case.plan
  if (plan === undefined || plan.status === 'superseded') return false
  const planned = new Set(plan.steps.flatMap(step => (step.kind === 'dispatch' && step.workRuleId !== undefined ? [step.workRuleId] : [])))
  const wanted = new Set(basis.work.map(rule => rule.id))
  if (planned.size !== wanted.size || [...wanted].some(id => !planned.has(id))) return false
  return plan.basedOnFacts.every(
    key => JSON.stringify(valueWhenProposed(view, plan, key, facts) ?? null) === JSON.stringify(knownValue(facts, key) ?? null),
  )
}
