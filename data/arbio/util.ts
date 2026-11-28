/** Freezes a value and everything reachable from it. Returns the same object. */
export function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value)) deepFreeze(child)
  return value
}

/** Removes accents and other combining marks: "Lukić" -> "Lukic", "Wójcik" -> "Wojcik". */
export function withoutDiacritics(text: string): string {
  return text.normalize('NFKD').replace(/[̀-ͯ]/g, '')
}

/**
 * A key segment made of lower-case letters, digits and underscores: "Washing machine" -> "washing_machine",
 * "Iron and ironing board" -> "iron_and_ironing_board". Safe inside {{unit.<key>}} placeholders.
 */
export function slugify(text: string): string {
  return withoutDiacritics(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
}

/** Names compare without case, accents and surplus spaces. */
export function normalizeName(name: string): string {
  return withoutDiacritics(name).toLowerCase().replace(/\s+/g, ' ').trim()
}

/** Groups items by a key, keeping the order of first appearance. */
export function groupBy<Key, T>(items: readonly T[], keyOf: (item: T) => Key): Map<Key, T[]> {
  const groups = new Map<Key, T[]>()
  for (const item of items) {
    const key = keyOf(item)
    const group = groups.get(key)
    if (group === undefined) groups.set(key, [item])
    else group.push(item)
  }
  return groups
}
