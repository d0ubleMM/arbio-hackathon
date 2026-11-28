import { RESERVED_FACTS } from '@core/contracts'
import type { Condition, FactSpec, FactValue, LocalizedText, Playbook } from '@core/contracts'
import { formatPath } from './problems'
import type { PathSegment, Problem } from './problems'
import { secretWordIn } from './secrets'

/**
 * Checks what a schema cannot express: references between the parts of one playbook, values that can
 * never match the fact they are compared with, and texts that would reach a guest unfilled.
 */

type Comparison = Extract<Condition, { fact: string }>

/** What a condition may assume about a fact: its type and, for enums, its options. */
interface FactKind {
  type: FactSpec['type']
  options?: readonly string[]
}

type ReservedKey = (typeof RESERVED_FACTS)[keyof typeof RESERVED_FACTS]

/** Types of the facts the engine understands without a declaration (see RESERVED_FACTS in facts.ts). */
const RESERVED_FACT_KINDS: Record<ReservedKey, FactKind> = {
  [RESERVED_FACTS.problem]: { type: 'text' },
  [RESERVED_FACTS.requestsCompensation]: { type: 'boolean' },
  [RESERVED_FACTS.accessMode]: { type: 'enum', options: ['guest_present', 'entry_consented'] },
  [RESERVED_FACTS.accessFrom]: { type: 'text' },
  [RESERVED_FACTS.accessTo]: { type: 'text' },
  [RESERVED_FACTS.nightsAffected]: { type: 'number' },
}

/** Arbio: "a threat of a bad review does not change the amount". No compensation may depend on one. */
const NOT_FOR_MONEY = /review|threat/i

const ANY_PLACEHOLDER = /\{\{([^{}]*)\}\}/g
const UNIT_KEY = /^\s*unit\.([^\s{}]+)\s*$/
/** Case-insensitive and with spaces, so that no spelling of a unit placeholder reaches a reader unfilled. */
const UNIT_PLACEHOLDER_START = /\{\{\s*unit\./i
/** The only placeholder a fact summary has: fill() replaces it with the translated value. */
const SUMMARY_VALUE = /^\s*value\s*$/
/** Where a {{unit.<key>}} placeholder is filled: renderInstruction runs on these texts only. */
const RENDERED_TEXTS: ReadonlySet<PathSegment> = new Set(['instruction', 'successCheck'])

function at(path: PathSegment[], message: string): Problem[] {
  return [{ path, message }]
}

/** A problem if the entry at `index` reuses an identifier that an earlier entry of the same list has. */
function repeated(list: PathSegment[], field: string | undefined, ids: string[], index: number): Problem[] {
  const id = ids[index]
  const first = id === undefined ? index : ids.indexOf(id)
  if (first === index) return []
  const name = field ?? 'entry'
  const path = field === undefined ? [...list, index] : [...list, index, field]
  return at(path, `duplicate ${name} "${id}", already used by ${formatPath([...list, first])}`)
}

// ---------------------------------------------------------------------------------------------------
// Conditions
// ---------------------------------------------------------------------------------------------------

function comparisonsIn(condition: Condition, path: PathSegment[]): { leaf: Comparison; path: PathSegment[] }[] {
  if ('all' in condition) return condition.all.flatMap((part, i) => comparisonsIn(part, [...path, 'all', i]))
  if ('any' in condition) return condition.any.flatMap((part, i) => comparisonsIn(part, [...path, 'any', i]))
  if ('not' in condition) return comparisonsIn(condition.not, [...path, 'not'])
  if ('always' in condition) return []
  return [{ leaf: condition, path }]
}

function shown(value: FactValue): string {
  return JSON.stringify(value)
}

/** Why a value can never equal a value of the fact, or undefined when it can. */
function misfit(fact: string, kind: FactKind, value: FactValue): string | undefined {
  if (value === null) return 'null never matches: a fact without a value counts as unknown, use op "unknown" instead'
  if (Array.isArray(value)) return `fact "${fact}" is of type "${kind.type}" and never holds a list`
  switch (kind.type) {
    case 'enum':
      if (typeof value === 'string' && (kind.options ?? []).includes(value)) return undefined
      return `${shown(value)} is not an option of fact "${fact}" (${(kind.options ?? []).join(', ')})`
    case 'boolean':
      return typeof value === 'boolean' ? undefined : `fact "${fact}" is a boolean, ${shown(value)} is not`
    case 'number':
      return typeof value === 'number' ? undefined : `fact "${fact}" is a number, ${shown(value)} is not`
    case 'text':
      if (typeof value !== 'string') return `fact "${fact}" is text, ${shown(value)} is not`
      return value.trim() === '' ? 'blank text never matches: a blank fact counts as unknown' : undefined
  }
}

function valueProblems(fact: string, kind: FactKind, value: FactValue, path: PathSegment[]): Problem[] {
  const problem = misfit(fact, kind, value)
  return problem === undefined ? [] : at(path, problem)
}

function comparisonProblems(leaf: Comparison, path: PathSegment[], kinds: ReadonlyMap<string, FactKind>): Problem[] {
  const kind = kinds.get(leaf.fact)
  if (kind === undefined) {
    return at([...path, 'fact'], `unknown fact "${leaf.fact}": it is neither declared under facts nor a reserved fact`)
  }
  switch (leaf.op) {
    case 'eq':
    case 'neq':
      return valueProblems(leaf.fact, kind, leaf.value, [...path, 'value'])
    case 'in':
    case 'not_in':
      return leaf.value.flatMap((value, j) => valueProblems(leaf.fact, kind, value, [...path, 'value', j]))
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return kind.type === 'number' ? [] : at([...path, 'op'], `"${leaf.op}" only holds for numbers, fact "${leaf.fact}" is of type "${kind.type}"`)
    case 'known':
    case 'unknown':
    case 'confirmed':
      return []
  }
}

function conditionProblems(condition: Condition, path: PathSegment[], kinds: ReadonlyMap<string, FactKind>): Problem[] {
  return comparisonsIn(condition, path).flatMap(named => comparisonProblems(named.leaf, named.path, kinds))
}

function factReference(fact: string, path: PathSegment[], kinds: ReadonlyMap<string, FactKind>): Problem[] {
  if (kinds.has(fact)) return []
  return at(path, `unknown fact "${fact}": it is neither declared under facts nor a reserved fact`)
}

// ---------------------------------------------------------------------------------------------------
// Parts of a playbook
// ---------------------------------------------------------------------------------------------------

function optionProblems(fact: FactSpec, i: number): Problem[] {
  if (fact.type !== 'enum') {
    return fact.options === undefined ? [] : at(['facts', i, 'options'], 'only a fact of type "enum" has options')
  }
  if (fact.options === undefined || fact.options.length === 0) {
    return at(['facts', i, 'options'], 'a fact of type "enum" needs at least one option')
  }
  const options = fact.options
  return options.flatMap((option, j) => [
    ...(option.trim() === '' ? at(['facts', i, 'options', j], 'must not be blank') : []),
    ...repeated(['facts', i, 'options'], undefined, options, j),
  ])
}

function optionLabelProblems(fact: FactSpec, i: number): Problem[] {
  if (fact.optionLabels === undefined) return []
  if (fact.type !== 'enum') return at(['facts', i, 'optionLabels'], 'only a fact of type "enum" has optionLabels')
  const options = fact.options ?? []
  return Object.keys(fact.optionLabels).flatMap(key =>
    options.includes(key) ? [] : at(['facts', i, 'optionLabels', key], `"${key}" is not one of the options (${options.join(', ')})`),
  )
}

function attributeKeyProblems(fact: FactSpec, i: number): Problem[] {
  if (fact.source !== 'unit_attribute') return []
  if (fact.attributeKey === undefined || fact.attributeKey.trim() === '') {
    return at(['facts', i, 'attributeKey'], 'a fact with source "unit_attribute" needs an attributeKey')
  }
  return secretProblems(fact.attributeKey, ['facts', i, 'attributeKey'], 'facts are shown to models')
}

/** A media fact that a stage waits for must be obtainable: the playbook has to ask for media at some point. */
function mediaSourceProblems(fact: FactSpec, i: number, media: Playbook['media']): Problem[] {
  if (fact.source !== 'media' || fact.requiredFor.length === 0) return []
  if (media !== undefined && media.request !== 'never') return []
  return at(['facts', i, 'requiredFor'], 'a media fact is required for a stage, but no media is ever requested (media.request)')
}

/** {{value}} is the only placeholder of a summary; anything else would reach the guest as written. */
function summaryProblems(summary: LocalizedText | undefined, i: number): Problem[] {
  return Object.entries(summary ?? {}).flatMap(([language, text]) =>
    [...(text ?? '').matchAll(ANY_PLACEHOLDER)].flatMap(match =>
      SUMMARY_VALUE.test(match[1] ?? '') || UNIT_PLACEHOLDER_START.test(match[0])
        ? []
        : at(['facts', i, 'summary', language], `${match[0]} is not filled in a summary: only {{value}} is`),
    ),
  )
}

function factProblems(playbook: Playbook): Problem[] {
  const keys = playbook.facts.map(fact => fact.key)
  return playbook.facts.flatMap((fact, i) => [
    ...repeated(['facts'], 'key', keys, i),
    ...optionProblems(fact, i),
    ...optionLabelProblems(fact, i),
    ...attributeKeyProblems(fact, i),
    ...(fact.source === 'guest' && fact.requiredFor.length > 0 && fact.askGuest === undefined
      ? at(['facts', i, 'askGuest'], 'a guest fact that is required for a stage needs askGuest, the question put to the guest')
      : []),
    ...mediaSourceProblems(fact, i, playbook.media),
    ...summaryProblems(fact.summary, i),
  ])
}

function secretProblems(key: string, path: PathSegment[], why: string): Problem[] {
  const word = secretWordIn(key)
  if (word === undefined) return []
  return at(path, `"${key}" looks like a secret (${word}): ${why}`)
}

/** Every {{...}} in a rendered self-help text must be {{unit.<key>}} with the key under requiresAttributes. */
function placeholderProblems(text: string, required: readonly string[], path: PathSegment[]): Problem[] {
  return [...text.matchAll(ANY_PLACEHOLDER)].flatMap(match => {
    const key = UNIT_KEY.exec(match[1] ?? '')?.[1]
    if (key === undefined) return at(path, `${match[0]} cannot be filled here: write {{unit.<attributeKey>}}`)
    if (required.includes(key)) return []
    return at(path, `${match[0]} needs "${key}" under requiresAttributes`)
  })
}

function renderedTextProblems(step: Playbook['selfHelp'][number], i: number): Problem[] {
  const texts = [
    ['instruction', step.instruction],
    ['successCheck', step.successCheck],
  ] as const
  return texts.flatMap(([field, localized]) =>
    Object.entries(localized ?? {}).flatMap(([language, text]) =>
      text === undefined ? [] : placeholderProblems(text, step.requiresAttributes, ['selfHelp', i, field, language]),
    ),
  )
}

function selfHelpProblems(playbook: Playbook, kinds: ReadonlyMap<string, FactKind>): Problem[] {
  const ids = playbook.selfHelp.map(step => step.id)
  return playbook.selfHelp.flatMap((step, i) => [
    ...repeated(['selfHelp'], 'id', ids, i),
    ...conditionProblems(step.when, ['selfHelp', i, 'when'], kinds),
    ...step.requiresAttributes.flatMap((key, j) =>
      secretProblems(key, ['selfHelp', i, 'requiresAttributes', j], 'self-help texts must never contain or reference secrets'),
    ),
    ...renderedTextProblems(step, i),
    ...(step.resolves === undefined ? [] : resolvesProblems(step.resolves, i, kinds)),
  ])
}

function resolvesProblems(resolves: { fact: string; value: FactValue }, i: number, kinds: ReadonlyMap<string, FactKind>): Problem[] {
  const kind = kinds.get(resolves.fact)
  if (kind === undefined) return factReference(resolves.fact, ['selfHelp', i, 'resolves', 'fact'], kinds)
  return valueProblems(resolves.fact, kind, resolves.value, ['selfHelp', i, 'resolves', 'value'])
}

function evidenceProblems(playbook: Playbook): Problem[] {
  const ids = playbook.evidence.map(spec => spec.id)
  return playbook.evidence.flatMap((_spec, i) => repeated(['evidence'], 'id', ids, i))
}

function workProblems(playbook: Playbook, kinds: ReadonlyMap<string, FactKind>): Problem[] {
  const ids = playbook.work.map(rule => rule.id)
  const evidenceIds = new Set(playbook.evidence.map(spec => spec.id))
  return playbook.work.flatMap((rule, i) => [
    ...repeated(['work'], 'id', ids, i),
    ...conditionProblems(rule.when, ['work', i, 'when'], kinds),
    ...rule.equipment.flatMap((key, j) =>
      secretProblems(key, ['work', i, 'equipment', j], 'equipment is printed on the ticket, access goes through the policy'),
    ),
    ...rule.evidence.flatMap((id, j) =>
      evidenceIds.has(id) ? [] : at(['work', i, 'evidence', j], `unknown evidence id "${id}": it is not listed under evidence`),
    ),
  ])
}

function notForMoney(fact: string, path: PathSegment[]): Problem[] {
  if (!NOT_FOR_MONEY.test(fact)) return []
  return at(path, `compensation must not depend on "${fact}": a threat of a bad review does not change the amount`)
}

function nightsFactProblems(fact: string, path: PathSegment[], kinds: ReadonlyMap<string, FactKind>): Problem[] {
  const kind = kinds.get(fact)
  if (kind === undefined) return factReference(fact, path, kinds)
  if (kind.type !== 'number') return at(path, `nightsFact "${fact}" is of type "${kind.type}", it must be a number`)
  return notForMoney(fact, path)
}

function compensationProblems(playbook: Playbook, kinds: ReadonlyMap<string, FactKind>): Problem[] {
  const ids = playbook.compensation.map(rule => rule.id)
  return playbook.compensation.flatMap((rule, i) => [
    ...repeated(['compensation'], 'id', ids, i),
    ...comparisonsIn(rule.when, ['compensation', i, 'when']).flatMap(named => [
      ...notForMoney(named.leaf.fact, [...named.path, 'fact']),
      ...comparisonProblems(named.leaf, named.path, kinds),
    ]),
    ...(rule.basis.type === 'percent_of_nightly_rate' && rule.basis.nightsFact !== undefined
      ? nightsFactProblems(rule.basis.nightsFact, ['compensation', i, 'basis', 'nightsFact'], kinds)
      : []),
  ])
}

function systemActionProblems(playbook: Playbook, kinds: ReadonlyMap<string, FactKind>): Problem[] {
  const ids = playbook.systemActions.map(rule => rule.id)
  return playbook.systemActions.flatMap((rule, i) => [
    ...repeated(['systemActions'], 'id', ids, i),
    ...conditionProblems(rule.when, ['systemActions', i, 'when'], kinds),
  ])
}

/** A {{unit.x}} anywhere except in a rendered self-help text would reach its reader unfilled. */
function strayPlaceholders(value: unknown, path: PathSegment[]): Problem[] {
  if (typeof value === 'string') {
    return UNIT_PLACEHOLDER_START.test(value) ? at(path, '{{unit.<key>}} is only filled in selfHelp instruction and successCheck') : []
  }
  if (typeof value !== 'object' || value === null) return []
  const rendered = path.length === 3 && path[0] === 'selfHelp' && RENDERED_TEXTS.has(path[2] ?? '')
  if (rendered) return []
  return Object.entries(value).flatMap(([key, child]) =>
    strayPlaceholders(child, [...path, Array.isArray(value) ? Number(key) : key]),
  )
}

function factKinds(playbook: Playbook): Map<string, FactKind> {
  const kinds = new Map<string, FactKind>(Object.entries(RESERVED_FACT_KINDS))
  // A playbook may declare a reserved fact itself; its own declaration is what its conditions compare with.
  for (const fact of playbook.facts) {
    kinds.set(fact.key, fact.options === undefined ? { type: fact.type } : { type: fact.type, options: fact.options })
  }
  return kinds
}

/** All reference problems of one playbook, in document order. */
export function referenceProblems(playbook: Playbook): Problem[] {
  const kinds = factKinds(playbook)
  return [
    ...factProblems(playbook),
    ...selfHelpProblems(playbook, kinds),
    ...evidenceProblems(playbook),
    ...workProblems(playbook, kinds),
    ...compensationProblems(playbook, kinds),
    ...systemActionProblems(playbook, kinds),
    ...playbook.handoverWhen.flatMap((condition, i) => conditionProblems(condition, ['handoverWhen', i], kinds)),
    ...strayPlaceholders(playbook, []),
  ]
}
