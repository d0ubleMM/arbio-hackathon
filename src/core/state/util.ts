/** Own-property lookup, so that an id such as "constructor" never resolves to something inherited. */
export function lookup<K extends string, V>(record: Readonly<Record<K, V>>, key: K): V | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined
}

/**
 * A copy of the record with one entry set. Records keyed by branded ids are updated only through this
 * function: the compiler types `{ ...record, [id]: value }` as `{}` and would no longer check the value.
 */
export function put<K extends string, V>(record: Readonly<Record<K, V>>, key: K, value: V): Record<K, V> {
  const next: Record<K, V> = { ...record }
  // Defined, not assigned: an entry named "__proto__" must become an entry, not the prototype of the copy.
  Object.defineProperty(next, key, { value, enumerable: true, writable: true, configurable: true })
  return next
}

export function isDefined<T>(value: T | undefined): value is T {
  return value !== undefined
}

export function unique<T>(items: readonly T[]): T[] {
  return [...new Set(items)]
}

/** The list plus the items it does not hold yet. Returns the list itself when nothing is new. */
export function union<T>(list: T[], extra: readonly T[]): T[] {
  const added = unique(extra).filter((item) => !list.includes(item))
  return added.length === 0 ? list : [...list, ...added]
}

/** { key: value }, or {} for undefined, so that optional fields stay absent instead of holding undefined. */
export function optional<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return value === undefined ? {} : ({ [key]: value } as Partial<Record<K, V>>)
}

/** Replaces the first matching item, or appends a new one. `make` receives the item it replaces. */
export function upsert<T>(list: readonly T[], matches: (item: T) => boolean, make: (existing: T | undefined) => T): T[] {
  const index = list.findIndex(matches)
  if (index === -1) return [...list, make(undefined)]
  return list.map((item, i) => (i === index ? make(item) : item))
}
