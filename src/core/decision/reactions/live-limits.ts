import type { LiveFactValue } from '@core/contracts'

/**
 * The live package checks every brief against its schema (briefSchema in live/src/validate.ts) and rejects a
 * brief that does not fit; then no session starts. These are its limits, copied here so that the brief always
 * fits. Change them together with the schema.
 */
export const BRIEF_LIMITS = {
  /** Fact and evidence descriptions, hints, success checks, open points. */
  text: 300,
  instruction: 400,
  openPoints: 10,
  wantedFacts: 30,
  knownFacts: 50,
  selfHelp: 10,
  wantedEvidence: 12,
  reference: 12,
  options: 30,
  option: 64,
  category: 64,
  room: 60,
  label: 120,
  mediaRef: 200,
  factText: 200,
  factList: 10,
  factListItem: 80,
  seconds: { min: 30, max: 3600 },
  stills: { min: 0, max: 30 },
  clipSeconds: { min: 1, max: 60 },
} as const

/**
 * The engine redacts the case's own text in the brief (open points, known facts, rendered steps) after it is
 * built, and a placeholder such as [CLEANER_NAME] can be longer than the name it replaces.
 */
export const REDACTION_HEADROOM = 30

const ID = /^[a-z0-9_.-]{1,64}$/i
const LANGUAGE = /^[a-z]{2}$/
const ELLIPSIS = '…'

/** Keys and ids the live package accepts; anything else is left out of the brief. */
export function isBriefId(id: string): boolean {
  return ID.test(id)
}

/** At most max characters, cut at the last word boundary that keeps at least half of it, with an ellipsis. */
export function clip(text: string, max: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  const room = trimmed.slice(0, Math.max(0, max - ELLIPSIS.length))
  const boundary = room.search(/\s\S*$/)
  const cut = boundary >= Math.floor(max / 2) ? room.slice(0, boundary) : room
  return `${cut.replace(/[\s.,;:!?…-]+$/u, '')}${ELLIPSIS}`
}

/** The two-letter tag the live package accepts ("de-AT" becomes "de"); English when it cannot be read. */
export function briefLanguage(language: string): string {
  const primary = language.trim().toLowerCase().split(/[-_]/)[0] ?? ''
  return LANGUAGE.test(primary) ? primary : 'en'
}

export function clampInt(value: number, range: { min: number; max: number }): number {
  if (!Number.isFinite(value)) return range.min
  return Math.min(range.max, Math.max(range.min, Math.round(value)))
}

/** A known fact's value inside the schema: text and list items cut, lists shortened. Undefined if nothing is left. */
export function briefValue(value: LiveFactValue): LiveFactValue | undefined {
  if (typeof value === 'string') {
    const text = clip(value, BRIEF_LIMITS.factText - REDACTION_HEADROOM)
    return text === '' ? undefined : text
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, BRIEF_LIMITS.factList)
      .map((item) => clip(item, BRIEF_LIMITS.factListItem - REDACTION_HEADROOM))
      .filter((item) => item !== '')
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  return value
}
