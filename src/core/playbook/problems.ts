import type * as z from 'zod'

export type PathSegment = string | number

/** One thing that is wrong with a raw playbook, located relative to the playbook. */
export interface Problem {
  path: PathSegment[]
  message: string
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/

/** Renders a path the way it would be written in code: work[0].when.all[1].fact */
export function formatPath(path: readonly PathSegment[]): string {
  return path.reduce<string>((text, segment) => {
    if (typeof segment === 'number') return `${text}[${segment}]`
    if (!IDENTIFIER.test(segment)) return `${text}[${JSON.stringify(segment)}]`
    return text === '' ? segment : `${text}.${segment}`
  }, '')
}

function toSegment(key: PropertyKey): PathSegment {
  return typeof key === 'symbol' ? String(key) : key
}

/**
 * Turns a zod issue into problems. An unknown key is reported at the key itself rather than at the object
 * that contains it, so that the path always points at the exact place to fix.
 */
export function issueProblems(issue: z.core.$ZodIssue): Problem[] {
  const path = issue.path.map(toSegment)
  if (issue.code === 'unrecognized_keys') {
    return issue.keys.map(key => ({ path: [...path, key], message: 'unrecognized key' }))
  }
  return [{ path, message: issue.message.replace(/^Invalid input: /, '') }]
}
