import type { Playbook, PlaybookSet } from '@core/contracts'
import { formatPath, issueProblems } from './problems'
import type { PathSegment, Problem } from './problems'
import { referenceProblems } from './references'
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

function at(path: PathSegment[], message: string): Problem[] {
  return [{ path, message }]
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
