/**
 * Text helpers for provider limits.
 *
 * Lengths are counted in UTF-16 code units (String.length). WhatsApp does not document its unit; code
 * units are the strictest reading, so a text that fits here fits there. Cuts happen between grapheme
 * clusters, so an emoji or an accented letter is never torn apart.
 */

const ELLIPSIS = '…'
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** Longest prefix made of whole grapheme clusters that is at most `max` code units long. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text
  let end = 0
  for (const { segment, index } of graphemes.segment(text)) {
    if (index + segment.length > max) break
    end = index + segment.length
  }
  return text.slice(0, end)
}

/** Shortens to at most `max` code units and marks the cut with an ellipsis. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= ELLIPSIS.length) return clip(text, max)
  return `${clip(text, max - ELLIPSIS.length).trimEnd()}${ELLIPSIS}`
}

/**
 * Like truncate, but prefers to cut at the last whitespace if that costs only a little of the text, so
 * that long message bodies do not end in the middle of a word.
 */
export function truncateAtWord(text: string, max: number): string {
  if (text.length <= max) return text
  const hard = clip(text, max - ELLIPSIS.length)
  const lastBreak = hard.search(/\s\S*$/)
  const soft = lastBreak >= hard.length - 40 && lastBreak > 0 ? hard.slice(0, lastBreak) : hard
  return `${soft.trimEnd()}${ELLIPSIS}`
}

/** One line, single spaces: what a button label may contain. */
export function singleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Button labels cut to `max` code units and made unique (WhatsApp rejects a message whose reply buttons
 * share a title). A label that collides after cutting gets a running number in place of its tail.
 */
export function uniqueLabels(labels: string[], max: number): string[] {
  const taken = new Set<string>()
  return labels.map((label) => {
    const unique = firstFree(singleLine(label), max, taken)
    taken.add(unique)
    return unique
  })
}

function firstFree(label: string, max: number, taken: Set<string>): string {
  const plain = truncate(label, max)
  if (!taken.has(plain)) return plain
  for (let n = 2; n < 100; n += 1) {
    const suffix = ` ${n}`
    const candidate = `${truncate(label, max - suffix.length)}${suffix}`
    if (!taken.has(candidate)) return candidate
  }
  return plain
}
