/** Names of the ":param" segments of a route template, e.g. "token" | "caseId". */
export type PathParams<P extends string> = P extends `${string}:${infer Param}/${infer Rest}`
  ? Param | PathParams<`/${Rest}`>
  : P extends `${string}:${infer Param}`
    ? Param
    : never

export type ParamsOf<P extends string> = [PathParams<P>] extends [never] ? Record<string, never> : Record<PathParams<P>, string>

/** Fills a route template. Every value is percent-encoded, so a value can never add path segments. */
export function buildPath<P extends string>(template: P, params: ParamsOf<P>, query?: Record<string, string | undefined>): string {
  const values = params as Record<string, string>
  const path = template.replace(/:([A-Za-z]+)/g, (_match, name: string) => {
    const value = values[name]
    if (value === undefined || value === '') throw new Error(`missing path parameter ${name}`)
    return encodeURIComponent(value)
  })
  if (!query) return path
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) if (value !== undefined) search.set(key, value)
  const text = search.toString()
  return text ? `${path}?${text}` : path
}
