import type { LanguageTag } from '@core/contracts'
import { GRADIUM_LANGUAGES, type GradiumLanguage } from './constants'

/** "de-AT" -> "de". */
export function baseLanguage(tag: LanguageTag): string {
  return tag.trim().toLowerCase().split(/[-_]/)[0] ?? ''
}

function isGradiumLanguage(value: string): value is GradiumLanguage {
  return (GRADIUM_LANGUAGES as readonly string[]).includes(value)
}

/** The language of a text or recording as Gradium knows it, or undefined if it is not one of its five. */
export function gradiumLanguage(tag: LanguageTag | undefined): GradiumLanguage | undefined {
  if (tag === undefined) return undefined
  const base = baseLanguage(tag)
  return isGradiumLanguage(base) ? base : undefined
}

/** Gradium sends one word per message without separators; gluing them together loses the spaces. */
export function joinWords(words: readonly string[]): string {
  return words
    .map((word) => word.trim())
    .filter((word) => word !== '')
    .join(' ')
}

// ---------------------------------------------------------------------------------------------------
// Splitting long texts for synthesis
// ---------------------------------------------------------------------------------------------------

/**
 * Words that end in a full stop without ending a sentence. Shorter ones need no entry: a full stop after
 * fewer than four letters or after a digit ("z. B.", "ca.", "Nr.", "Dr.", "am 3. Dezember") never counts
 * as a sentence end here. Missing a real sentence end only makes a chunk a little shorter; cutting at a
 * false one makes the voice drop in the middle of a sentence.
 */
const ABBREVIATIONS: ReadonlySet<string> = new Set([
  'inkl', 'exkl', 'evtl', 'zzgl', 'bzgl', 'prof', 'tel', 'incl', 'excl', 'approx', 'resp', 'vers', 'dept', 'appt',
])

const CLOSERS = '"\'”’»)]'
/** Control tags of the synthesis engine, e.g. <break time="1.5s" /> or <flush>. They must stay in one piece. */
const TAG = /<[^<>\n]{1,64}>/g

function isLetter(char: string | undefined): boolean {
  return char !== undefined && /\p{L}/u.test(char)
}

function isSpace(char: string | undefined): boolean {
  return char !== undefined && /\s/.test(char)
}

function wordBefore(text: string, end: number): string {
  let start = end
  while (start > 0 && isLetter(text[start - 1])) start -= 1
  return text.slice(start, end)
}

/** Whether the full stop at `index` closes a sentence rather than an abbreviation, an ordinal or a number. */
function fullStopEndsSentence(text: string, index: number): boolean {
  const before = text[index - 1]
  if (before === '.' || CLOSERS.includes(before ?? ' ')) return true
  if (!isLetter(before)) return false
  const word = wordBefore(text, index)
  return word.length >= 4 && !ABBREVIATIONS.has(word.toLowerCase())
}

/** Offsets right after a sentence (terminator and closing quotes included) or at a line break. */
function sentenceEnds(text: string): number[] {
  const ends: number[] = []
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (char === '\n') {
      ends.push(index)
      continue
    }
    if (char !== '.' && char !== '!' && char !== '?' && char !== '…') continue
    if (char === '.' && !fullStopEndsSentence(text, index)) continue
    let end = index + 1
    while (end < text.length && CLOSERS.includes(text[end] ?? '')) end += 1
    if (end === text.length || isSpace(text[end])) ends.push(end)
  }
  return ends
}

/** Offsets right after a comma, semicolon or colon that is followed by a space. */
function clauseEnds(text: string): number[] {
  const ends: number[] = []
  for (let index = 0; index < text.length - 1; index += 1) {
    const char = text[index]
    if ((char === ',' || char === ';' || char === ':') && isSpace(text[index + 1])) ends.push(index + 1)
  }
  return ends
}

function spaces(text: string): number[] {
  const offsets: number[] = []
  for (let index = 0; index < text.length; index += 1) {
    if (isSpace(text[index])) offsets.push(index)
  }
  return offsets
}

function tagSpans(text: string): [number, number][] {
  return [...text.matchAll(TAG)].map((match) => [match.index, match.index + match[0].length])
}

function insideSpan(spans: readonly [number, number][], offset: number): boolean {
  return spans.some(([start, end]) => offset > start && offset < end)
}

/** The last candidate in (start, limit], skipping offsets that would cut a control tag in two. */
function lastWithin(candidates: readonly number[], start: number, limit: number, tags: readonly [number, number][]): number | undefined {
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const candidate = candidates[index]
    if (candidate === undefined || candidate > limit) continue
    if (candidate <= start) return undefined
    if (!insideSpan(tags, candidate)) return candidate
  }
  return undefined
}

/** Last resort for a "word" longer than the limit: cut at the limit, but not through a tag or a surrogate pair. */
function hardCut(text: string, start: number, limit: number, tags: readonly [number, number][]): number {
  let cut = limit
  const tag = tags.find(([tagStart, tagEnd]) => cut > tagStart && cut < tagEnd)
  if (tag !== undefined && tag[0] > start) cut = tag[0]
  const code = text.charCodeAt(cut - 1)
  if (code >= 0xd800 && code <= 0xdbff && cut - 1 > start) cut -= 1
  return cut
}

/**
 * Splits a text into pieces of at most maxChars characters for separate synthesis requests. It cuts at the
 * last sentence end that fits, otherwise after a clause, otherwise between words, and only inside a word
 * if a single word is longer than the limit. Short texts come back unchanged as one piece.
 */
export function splitForSpeech(text: string, maxChars: number): string[] {
  const whole = text.trim()
  if (whole === '') return []
  const limitPerPiece = Math.max(16, Math.floor(maxChars))
  if (whole.length <= limitPerPiece) return [whole]

  const tags = tagSpans(whole)
  const candidates = [sentenceEnds(whole), clauseEnds(whole), spaces(whole)]
  const pieces: string[] = []
  let start = 0
  while (whole.length - start > limitPerPiece) {
    const limit = start + limitPerPiece
    let cut: number | undefined
    for (const list of candidates) {
      cut = lastWithin(list, start, limit, tags)
      if (cut !== undefined) break
    }
    cut ??= hardCut(whole, start, limit, tags)
    const piece = whole.slice(start, cut).trim()
    if (piece !== '') pieces.push(piece)
    start = cut
    while (start < whole.length && isSpace(whole[start])) start += 1
  }
  const rest = whole.slice(start).trim()
  if (rest !== '') pieces.push(rest)
  return pieces
}
