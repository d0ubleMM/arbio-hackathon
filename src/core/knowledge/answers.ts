import type {
  CaseState,
  CoreDeps,
  EventEnvelope,
  FactAssertion,
  FactValue,
  KnowledgeScope,
  NewEvent,
  QuestionAnswered,
  QuestionState,
  WorldState,
} from '@core/contracts'
import { isoTime } from '@core/contracts'
import { emit, storedEvent } from './events'
import { entriesAt } from './lookup'
import { normaliseScope, scopeCoversCase } from './scope'
import { looksSecret } from './secrets'
import { formatEuro } from './text'
import { isMeaningful, sameValue, valueForSpec } from './values'

/** The knowledge key a fact answer fills: the unit attribute, or the key of a free knowledge question. */
function factKeyOf(question: QuestionState): string | undefined {
  if (question.subject.kind === 'unit_attribute') return question.subject.attributeKey
  if (question.subject.kind === 'free' && question.knowledgeKey !== undefined && question.knowledgeKey.trim() !== '') {
    return question.knowledgeKey
  }
  return undefined
}

function sameMoney(a: QuestionAnswered['amount'], b: QuestionAnswered['amount']): boolean {
  return a === b || (a !== undefined && b !== undefined && a.amountMinor === b.amountMinor && a.currency === b.currency)
}

/**
 * The answer this event gave, as the fold recorded it. A second answer to a closed question is ignored there
 * too; with a fixed or coarse clock it can carry the same time, so the recorded answer must also say the same.
 */
function answeredBy(world: WorldState, event: EventEnvelope<QuestionAnswered>): QuestionState | undefined {
  const question: QuestionState | undefined = world.questions[event.payload.questionId]
  if (question === undefined || question.status !== 'answered' || question.answer === undefined) return undefined
  const recorded = question.answer
  const given = event.payload
  const same =
    recorded.at === event.at &&
    recorded.staffId === given.staffId &&
    recorded.answerText === given.answerText &&
    recorded.decision === given.decision &&
    sameMoney(recorded.amount, given.amount) &&
    recorded.store.as === given.store.as &&
    (recorded.value === given.value || (recorded.value !== undefined && given.value !== undefined && sameValue(recorded.value, given.value)))
  return same ? question : undefined
}

/** Whether an earlier delivery of this answer already stored something (the same event handled twice). */
function storedFrom(world: WorldState, question: QuestionState): boolean {
  return Object.values(world.knowledge).some((entry) => entry.sourceQuestionId === question.id)
}

function storeScope(answer: QuestionAnswered, deps: CoreDeps): KnowledgeScope | undefined {
  const scope = answer.store.scope
  return scope.level === 'case' ? undefined : normaliseScope(scope, deps.directory)
}

// ---------------------------------------------------------------------------------------------------
// Facts flowing back into the cases that wait for them
// ---------------------------------------------------------------------------------------------------

function factUnknown(c: CaseState, factKey: string): boolean {
  const current = c.facts[factKey]
  return current === undefined || !isMeaningful(current.value)
}

function assertionsFor(
  c: CaseState,
  attributeKey: string,
  value: FactValue,
  options: { onlyUnknown: boolean },
  deps: CoreDeps,
): FactAssertion[] {
  const playbook = c.playbookId === null ? undefined : deps.playbooks.byId[c.playbookId]
  if (playbook === undefined) return []
  const at = isoTime(deps.clock.now())
  const assertions: FactAssertion[] = []
  for (const spec of playbook.facts) {
    if (spec.attributeKey !== attributeKey) continue
    const typed = valueForSpec(spec, value)
    if (typed === undefined) continue
    const current = c.facts[spec.key]
    if (options.onlyUnknown && !factUnknown(c, spec.key)) continue
    if (current !== undefined && current.provenance === 'staff_stated' && sameValue(current.value, typed)) continue
    assertions.push({ key: spec.key, value: typed, provenance: 'staff_stated', at })
  }
  return assertions
}

/**
 * The cases listed on the question always get the answer. When the answer was stored, other open cases
 * in its scope that still lack the fact (and whose unit data does not have it) get it as well.
 */
function waitingCases(world: WorldState, question: QuestionState, key: string, sharedScope: KnowledgeScope | undefined, deps: CoreDeps) {
  const listed = question.caseIds
    .map((caseId): CaseState | undefined => world.cases[caseId])
    .filter((c): c is CaseState => c !== undefined && c.status !== 'resolved')
    .map((c) => ({ c, onlyUnknown: false }))
  if (sharedScope === undefined) return listed
  const others = Object.values(world.cases)
    .filter((c) => c.status !== 'resolved' && !question.caseIds.includes(c.id) && scopeCoversCase(sharedScope, c))
    .filter((c) => deps.directory.getUnit(c.unitId)?.attributes[key] === undefined)
    .map((c) => ({ c, onlyUnknown: true }))
  return [...listed, ...others]
}

function factsIntoCases(
  world: WorldState,
  question: QuestionState,
  key: string,
  value: FactValue,
  sharedScope: KnowledgeScope | undefined,
  deps: CoreDeps,
  cause: EventEnvelope,
): NewEvent[] {
  const events: NewEvent[] = []
  for (const { c, onlyUnknown } of waitingCases(world, question, key, sharedScope, deps)) {
    const assertions = assertionsFor(c, key, value, { onlyUnknown }, deps)
    if (assertions.length === 0) continue
    events.push(emit({ type: 'facts.asserted', caseId: c.id, assertions, source: 'staff_answer' }, cause))
  }
  return events
}

// ---------------------------------------------------------------------------------------------------
// Fact answers
// ---------------------------------------------------------------------------------------------------

/**
 * Memory writes are privileged: a staff answer is stored as confirmed knowledge unless confirmed knowledge
 * with another value already sits at that scope, in which case a person decides (conflict) and nothing is
 * overwritten. The answer still applies to the cases that asked.
 */
function storeFact(world: WorldState, event: EventEnvelope<QuestionAnswered>, question: QuestionState, deps: CoreDeps): NewEvent[] {
  const answer = event.payload
  const key = factKeyOf(question)
  const value = answer.value
  if (key === undefined || !isMeaningful(value)) return []
  // A secret goes only through SecretRef; it is neither stored nor copied into case facts.
  if (looksSecret(key, value)) return []
  const scope = storeScope(answer, deps)
  if (scope === undefined) return factsIntoCases(world, question, key, value, undefined, deps, event)

  const atScope = entriesAt(world, key, scope)
  const confirmed = atScope.find((entry) => entry.trust === 'confirmed')
  if (confirmed !== undefined && !sameValue(confirmed.value, value)) {
    const conflict = emit(
      { type: 'knowledge.conflict_detected', key, scope, existingId: confirmed.id, incomingValue: value, questionId: question.id },
      event,
    )
    return [conflict, ...factsIntoCases(world, question, key, value, undefined, deps, event)]
  }

  const stored: NewEvent[] = []
  if (confirmed === undefined && !storedFrom(world, question)) {
    const reported = atScope.find((entry) => entry.trust === 'reported')
    stored.push(
      storedEvent(
        deps,
        {
          kind: 'fact',
          key,
          value,
          scope,
          author: { kind: 'staff', staffId: answer.staffId },
          trust: 'confirmed',
          sourceQuestionId: question.id,
          ...(reported === undefined ? {} : { supersedes: reported.id }),
        },
        event,
      ),
    )
  }
  return [...stored, ...factsIntoCases(world, question, key, value, scope, deps, event)]
}

// ---------------------------------------------------------------------------------------------------
// Decisions as precedents
// ---------------------------------------------------------------------------------------------------

function categoryOfQuestion(question: QuestionState, world: WorldState, deps: CoreDeps): string {
  if (question.subject.kind === 'compensation') {
    const ruleId = question.subject.ruleId
    const playbook = deps.playbooks.all.find((candidate) => candidate.compensation.some((rule) => rule.id === ruleId))
    if (playbook !== undefined) return playbook.category
  }
  for (const caseId of question.caseIds) {
    const category = world.cases[caseId]?.category
    if (category !== undefined && category !== null && category.trim() !== '') return category
  }
  return 'other'
}

function precedentOf(
  world: WorldState,
  question: QuestionState,
  answer: QuestionAnswered,
  deps: CoreDeps,
): { key: string; value: FactValue; note: string } | undefined {
  const approved = answer.decision === 'approve'
  const amount = answer.amount ?? question.amount
  if (question.subject.kind === 'compensation') {
    // An approval without an amount says nothing about how much is acceptable.
    if (approved && amount === undefined) return undefined
    const value = approved && amount !== undefined ? amount.amountMinor : 0
    const verdict = approved && amount !== undefined ? `genehmigt ${formatEuro(amount)}` : 'abgelehnt'
    return { key: `compensation.${categoryOfQuestion(question, world, deps)}`, value, note: `${question.subject.ruleId}: ${verdict}` }
  }
  const verdict = approved ? 'genehmigt' : 'abgelehnt'
  const note = amount === undefined ? verdict : `${verdict} (${formatEuro(amount)})`
  return { key: `approval.${question.subject.kind}`, value: approved, note }
}

function storePrecedent(world: WorldState, event: EventEnvelope<QuestionAnswered>, question: QuestionState, deps: CoreDeps): NewEvent[] {
  const answer = event.payload
  const scope = storeScope(answer, deps)
  const precedent = answer.decision === undefined || scope === undefined ? undefined : precedentOf(world, question, answer, deps)
  // One decision is one precedent: a repeated delivery must not count twice towards a rule proposal.
  if (precedent === undefined || scope === undefined || storedFrom(world, question)) return []
  return [
    storedEvent(
      deps,
      {
        kind: 'precedent',
        key: precedent.key,
        value: precedent.value,
        scope,
        author: { kind: 'staff', staffId: answer.staffId },
        trust: 'confirmed',
        sourceQuestionId: question.id,
        note: precedent.note,
      },
      event,
    ),
  ]
}

export function reactToAnswer(world: WorldState, event: EventEnvelope<QuestionAnswered>, deps: CoreDeps): NewEvent[] {
  const question = answeredBy(world, event)
  if (question === undefined) return []
  if (event.payload.store.as === 'fact') return storeFact(world, event, question, deps)
  if (event.payload.store.as === 'precedent') return storePrecedent(world, event, question, deps)
  return []
}
