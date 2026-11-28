/**
 * Text hygiene in both directions.
 *
 * Towards the model: untrusted text is wrapped in a named section whose markers cannot occur inside it.
 * From the model: every free-text string is reduced to one inert line (no control characters, no links,
 * bounded length). A string a model returns is shown to people or stored, never interpreted.
 */

const SECTION_OPEN = '<<<'
const SECTION_CLOSE = '>>>'

/**
 * Code point ranges that hide or reorder text. Listed as numbers and compiled into a pattern, so that
 * this file itself never contains an invisible character.
 */
const INVISIBLE_RANGES: [number, number][] = [
  [0x00, 0x08], // C0 controls before tab
  [0x0b, 0x0c], // vertical tab, form feed (tab, line feed and carriage return are kept)
  [0x0e, 0x1f], // remaining C0 controls
  [0x7f, 0x9f], // delete and C1 controls
  [0xad, 0xad], // soft hyphen
  [0x200b, 0x200f], // zero-width space and joiners, direction marks
  [0x202a, 0x202e], // bidirectional embeddings and overrides
  [0x2060, 0x2064], // word joiner, invisible operators
  [0x2066, 0x2069], // bidirectional isolates
  [0xfeff, 0xfeff], // byte order mark
]
const INVISIBLE = new RegExp(`[${INVISIBLE_RANGES.map(([from, to]) => `${escapeCodePoint(from)}-${escapeCodePoint(to)}`).join('')}]`, 'gu')

/** Carriage returns and the Unicode line and paragraph separators (0x2028, 0x2029) become plain line feeds. */
const LINE_BREAKS = new RegExp(`\\r\\n?|[${escapeCodePoint(0x2028)}${escapeCodePoint(0x2029)}]`, 'gu')
const LINKS = /(?:https?:\/\/|www\.|mailto:|tel:)[^\s<>"']+/gi
const TRUNCATED = ' [...]'
/** Look-alikes that replace marker characters inside content: single angle quotation marks. */
const OPEN_LOOKALIKE = String.fromCodePoint(0x2039)
const CLOSE_LOOKALIKE = String.fromCodePoint(0x203a)

function escapeCodePoint(codePoint: number): string {
  return `\\u{${codePoint.toString(16)}}`
}

export function beginMarker(name: string): string {
  return `${SECTION_OPEN}BEGIN ${name}${SECTION_CLOSE}`
}

export function endMarker(name: string): string {
  return `${SECTION_OPEN}END ${name}${SECTION_CLOSE}`
}

/** Replaces every run that could form a section marker with look-alike characters. */
export function neutralizeMarkers(text: string): string {
  return text.replace(/<{3,}/g, (run) => OPEN_LOOKALIKE.repeat(run.length)).replace(/>{3,}/g, (run) => CLOSE_LOOKALIKE.repeat(run.length))
}

/** Cuts at a code point boundary so that a surrogate pair is never split. */
export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return Array.from(text).slice(0, maxChars).join('') + TRUNCATED
}

/** Untrusted text as it goes into a section: line breaks kept, nothing invisible, no markers, bounded. */
export function untrustedBody(text: string, maxChars: number): string {
  const visible = text.replace(LINE_BREAKS, '\n').replace(INVISIBLE, '')
  return truncate(neutralizeMarkers(visible).trim(), maxChars)
}

/** A named section of untrusted content. `name` is always a constant of this adapter. */
export function untrustedSection(name: string, text: string, maxChars: number): string {
  return [beginMarker(name), untrustedBody(text, maxChars), endMarker(name)].join('\n')
}

/** One line of reference data from our own system (playbooks, tickets): flattened and bounded. */
export function referenceLine(text: string, maxChars: number): string {
  const flat = text.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim()
  return truncate(neutralizeMarkers(flat), maxChars)
}

/** A free-text string from a model, made inert: one line, no links, no markers, bounded. */
export function cleanLine(value: string, maxChars: number): string {
  const flat = value.replace(INVISIBLE, '').replace(LINKS, '[link]').replace(/\s+/g, ' ').trim()
  return truncate(neutralizeMarkers(flat), maxChars)
}

/** Keeps the strings of an unknown list as clean, non-empty lines, at most `maxLines` of them. */
export function cleanLines(value: unknown, maxLines: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return []
  const lines: string[] = []
  for (const entry of value) {
    if (lines.length >= maxLines) break
    if (typeof entry !== 'string') continue
    const line = cleanLine(entry, maxChars)
    if (line !== '') lines.push(line)
  }
  return lines
}

/** A BCP-47 tag as given, or undefined if it does not look like one (it ends up in a prompt). */
export function languageTag(language: string | undefined): string | undefined {
  if (language === undefined) return undefined
  return /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(language) ? language : undefined
}

export function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}
