import type {
  ClassifierCandidate,
  CompensationRule,
  FactSet,
  FactSpec,
  FactStage,
  Playbook,
  PlaybookSet,
  SelfHelpAttemptState,
  SelfHelpStep,
  SystemActionRule,
  WorkRule,
} from '@core/contracts'
import { evaluate, sameValue, usableFact } from './conditions'
import type { EvaluateOptions } from './conditions'

/** Only what the guest can say or show is asked for. Everything else is looked up or reported by others. */
function askedFromGuest(spec: FactSpec): boolean {
  return spec.source === 'guest' || spec.source === 'media'
}

/** A fact is missing until it has a value, whoever supplied it: an inferred answer is not asked for again. */
export function missingFacts(playbook: Playbook, facts: FactSet, stage: FactStage): FactSpec[] {
  return playbook.facts.filter(
    spec => spec.requiredFor.includes(stage) && askedFromGuest(spec) && usableFact(facts, spec.key) === undefined,
  )
}

/**
 * The larger of the number of entries and the highest attempt number, so that the count is right whether
 * the state keeps one entry per attempt or only the latest one. Attempts without a result count as well.
 */
function attemptsMade(own: SelfHelpAttemptState[]): number {
  return Math.max(own.length, ...own.map(entry => entry.attempt).filter(Number.isFinite))
}

function alreadySolved(step: SelfHelpStep, facts: FactSet): boolean {
  if (step.resolves === undefined) return false
  const fact = usableFact(facts, step.resolves.fact)
  return fact !== undefined && sameValue(fact.value, step.resolves.value)
}

/**
 * Steps the guest can still try, in the playbook's order of preference. requiresAttributes is not checked
 * here because the unit's attributes are not part of the signature: the caller looks them up and holds
 * back a step that needs an unknown one (renderInstruction reports what an instruction could not fill).
 */
export function applicableSelfHelp(playbook: Playbook, facts: FactSet, attempts: SelfHelpAttemptState[]): SelfHelpStep[] {
  return playbook.selfHelp.filter(step => {
    const own = attempts.filter(entry => entry.stepId === step.id)
    if (own.some(entry => entry.worked === true)) return false
    return attemptsMade(own) < step.maxAttempts && evaluate(step.when, facts) && !alreadySolved(step, facts)
  })
}

export function applicableWork(playbook: Playbook, facts: FactSet, options: { confirmedOnly: boolean }): WorkRule[] {
  return playbook.work.filter(rule => evaluate(rule.when, facts, { confirmedOnly: options.confirmedOnly }))
}

/**
 * Inferred facts count here, so that a compensation can be shown with the plan before the guest confirms
 * it. The money decision itself has to rest on confirmed facts: pass confirmedOnly for that. PlaybookApi
 * does not declare this parameter yet; until it does, callers get the same answer by filtering the rules
 * with evaluate(rule.when, facts, { confirmedOnly: true }).
 */
export function applicableCompensation(playbook: Playbook, facts: FactSet, options: EvaluateOptions = {}): CompensationRule[] {
  return playbook.compensation.filter(rule => evaluate(rule.when, facts, options))
}

export function applicableSystemActions(playbook: Playbook, facts: FactSet, options: EvaluateOptions = {}): SystemActionRule[] {
  return playbook.systemActions.filter(rule => evaluate(rule.when, facts, options))
}

export function shouldHandOver(playbook: Playbook, facts: FactSet): boolean {
  return playbook.handoverWhen.some(condition => evaluate(condition, facts))
}

export function classifierCandidates(set: PlaybookSet): ClassifierCandidate[] {
  return set.all.map(playbook => ({
    id: playbook.id,
    title: playbook.title.en,
    description: playbook.description,
    examples: [...playbook.examples],
  }))
}
