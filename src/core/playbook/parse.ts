import { RESERVED_FACTS } from '@core/contracts'
import type { Condition, Playbook, PlaybookSet } from '@core/contracts'
import { formatPath, issueProblems } from './problems'
import type { PathSegment, Problem } from './problems'
import { isRecord, playbookSchema } from './schema'

/** Thrown by parse for the first problem found. The message names the playbook and the path. */
export class PlaybookParseError extends Error {
  /** undefined when the raw playbook has no usable id; it is then identified by index alone. */
  readonly playbookId: string | undefined
  /** Position of the playbook in the raw list. */
  readonly index: number
  /** Where the problem is, e.g. "work[0].when.all[1].fact". Empty when the playbook as a whole is wrong. */
  readonly path: string
  readonly problem: string

  constructor(input: { playbookId: string | undefined; index: number; path: string; problem: string }) {
    const name = input.playbookId === undefined ? '' : ` "${input.playbookId}"`
    const where = input.path === '' ? '' : ` at ${input.path}`
    super(`Invalid playbook${name} (index ${input.index})${where}: ${input.problem}`)
    this.name = 'PlaybookParseError'
    this.playbookId = input.playbookId
    this.index = input.index
    this.path = input.path
    this.problem = input.problem
  }
}

const RESERVED_FACT_KEYS: ReadonlySet<string> = new Set(Object.values(RESERVED_FACTS))

function at(path: PathSegment[], message: string): Problem[] {
  return [{ path, message }]
}

/** A problem if the entry at `index` reuses an identifier that an earlier entry of the same list has. */
function repeated(list: string, field: string, ids: string[], index: number): Problem[] {
  const id = ids[index]
  const first = id === undefined ? index : ids.indexOf(id)
  if (first === index) return []
  return at([list, index, field], `duplicate ${field} "${id}", already used by ${formatPath([list, first])}`)
}

/** Every fact a condition names, with the path of the place that names it. */
function factsNamedIn(condition: Condition, path: PathSegment[]): { fact: string; path: PathSegment[] }[] {
  if ('all' in condition) return condition.all.flatMap((part, i) => factsNamedIn(part, [...path, 'all', i]))
  if ('any' in condition) return condition.any.flatMap((part, i) => factsNamedIn(part, [...path, 'any', i]))
  if ('not' in condition) return factsNamedIn(condition.not, [...path, 'not'])
  if ('always' in condition) return []
  return [{ fact: condition.fact, path: [...path, 'fact'] }]
}

function undeclared(fact: string, path: PathSegment[], declared: ReadonlySet<string>): Problem[] {
  if (declared.has(fact)) return []
  return at(path, `unknown fact "${fact}": it is neither declared under facts nor a reserved fact`)
}

function undeclaredIn(condition: Condition, path: PathSegment[], declared: ReadonlySet<string>): Problem[] {
  return factsNamedIn(condition, path).flatMap(named => undeclared(named.fact, named.path, declared))
}

function factProblems(playbook: Playbook): Problem[] {
  const keys = playbook.facts.map(fact => fact.key)
  return playbook.facts.flatMap((fact, i) => [
    ...repeated('facts', 'key', keys, i),
    ...(fact.type === 'enum' && (fact.options === undefined || fact.options.length === 0)
      ? at(['facts', i, 'options'], 'a fact of type "enum" needs at least one option')
      : []),
    ...(fact.source === 'unit_attribute' && (fact.attributeKey === undefined || fact.attributeKey.trim() === '')
      ? at(['facts', i, 'attributeKey'], 'a fact with source "unit_attribute" needs an attributeKey')
      : []),
  ])
}

function selfHelpProblems(playbook: Playbook, declared: ReadonlySet<string>): Problem[] {
  const ids = playbook.selfHelp.map(step => step.id)
  return playbook.selfHelp.flatMap((step, i) => [
    ...repeated('selfHelp', 'id', ids, i),
    ...undeclaredIn(step.when, ['selfHelp', i, 'when'], declared),
    ...(step.resolves === undefined ? [] : undeclared(step.resolves.fact, ['selfHelp', i, 'resolves', 'fact'], declared)),
  ])
}

function evidenceProblems(playbook: Playbook): Problem[] {
  const ids = playbook.evidence.map(spec => spec.id)
  return playbook.evidence.flatMap((_spec, i) => repeated('evidence', 'id', ids, i))
}

function workProblems(playbook: Playbook, declared: ReadonlySet<string>): Problem[] {
  const ids = playbook.work.map(rule => rule.id)
  const evidenceIds = new Set(playbook.evidence.map(spec => spec.id))
  return playbook.work.flatMap((rule, i) => [
    ...repeated('work', 'id', ids, i),
    ...undeclaredIn(rule.when, ['work', i, 'when'], declared),
    ...rule.evidence.flatMap((id, j) =>
      evidenceIds.has(id) ? [] : at(['work', i, 'evidence', j], `unknown evidence id "${id}": it is not listed under evidence`),
    ),
  ])
}

function compensationProblems(playbook: Playbook, declared: ReadonlySet<string>): Problem[] {
  const ids = playbook.compensation.map(rule => rule.id)
  return playbook.compensation.flatMap((rule, i) => [
    ...repeated('compensation', 'id', ids, i),
    ...undeclaredIn(rule.when, ['compensation', i, 'when'], declared),
    ...(rule.basis.type === 'percent_of_nightly_rate' && rule.basis.nightsFact !== undefined
      ? undeclared(rule.basis.nightsFact, ['compensation', i, 'basis', 'nightsFact'], declared)
      : []),
  ])
}

function systemActionProblems(playbook: Playbook, declared: ReadonlySet<string>): Problem[] {
  const ids = playbook.systemActions.map(rule => rule.id)
  return playbook.systemActions.flatMap((rule, i) => [
    ...repeated('systemActions', 'id', ids, i),
    ...undeclaredIn(rule.when, ['systemActions', i, 'when'], declared),
  ])
}

/** Problems with ids and categories that must be unique across the whole set. */
function setProblems(playbook: Playbook, earlier: Playbook[]): Problem[] {
  const sameId = earlier.findIndex(other => other.id === playbook.id)
  const sameCategory = earlier.find(other => other.category === playbook.category)
  return [
    ...(sameId === -1 ? [] : at(['id'], `duplicate playbook id, already used by the playbook at index ${sameId}`)),
    ...(sameCategory === undefined
      ? []
      : at(['category'], `duplicate category "${playbook.category}", already used by playbook "${sameCategory.id}"`)),
  ]
}

/** Checks what a schema cannot express: references between the parts of one playbook. In document order. */
function referenceProblems(playbook: Playbook): Problem[] {
  const declared = new Set([...playbook.facts.map(fact => fact.key), ...RESERVED_FACT_KEYS])
  return [
    ...factProblems(playbook),
    ...selfHelpProblems(playbook, declared),
    ...evidenceProblems(playbook),
    ...workProblems(playbook, declared),
    ...compensationProblems(playbook, declared),
    ...systemActionProblems(playbook, declared),
    ...playbook.handoverWhen.flatMap((condition, i) => undeclaredIn(condition, ['handoverWhen', i], declared)),
  ]
}

/**
 * Path to the first place where a raw value contains itself, or undefined if there is none. Checked before
 * anything else: data that loops has no finite shape, and validating it could take forever.
 */
function selfReference(value: unknown, path: PathSegment[] = [], inside: unknown[] = []): PathSegment[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  if (inside.includes(value)) return path
  for (const [key, child] of Object.entries(value)) {
    const found = selfReference(child, [...path, Array.isArray(value) ? Number(key) : key], [...inside, value])
    if (found !== undefined) return found
  }
  return undefined
}

function rawId(item: unknown): string | undefined {
  return isRecord(item) && typeof item.id === 'string' && item.id.trim() !== '' ? item.id : undefined
}

function fail(index: number, playbookId: string | undefined, problem: Problem | undefined): never {
  throw new PlaybookParseError({
    playbookId,
    index,
    path: formatPath(problem?.path ?? []),
    problem: problem?.message ?? 'not a valid playbook',
  })
}

function parseOne(item: unknown, index: number, earlier: Playbook[]): Playbook {
  const loop = selfReference(item)
  if (loop !== undefined) fail(index, rawId(item), { path: loop, message: 'contains itself' })
  const result = playbookSchema.safeParse(item)
  if (!result.success) fail(index, rawId(item), result.error.issues.flatMap(issueProblems)[0])
  const playbook: Playbook = result.data
  const [first] = [...setProblems(playbook, earlier), ...referenceProblems(playbook)]
  if (first !== undefined) fail(index, playbook.id, first)
  return playbook
}

/**
 * Validates raw playbooks and returns them as new objects that share nothing with the input.
 * Throws a PlaybookParseError for the first problem, in the order of the list and of the document.
 */
export function parse(raw: unknown[]): PlaybookSet {
  if (!Array.isArray(raw)) throw new Error('Invalid playbooks: expected a list of playbooks')
  const all: Playbook[] = []
  for (const [index, item] of raw.entries()) all.push(parseOne(item, index, all))
  // No prototype: a playbook id chosen by a model, such as "constructor", must not resolve to anything.
  const byId: Record<string, Playbook> = Object.create(null)
  for (const playbook of all) byId[playbook.id] = playbook
  return { all, byId }
}
