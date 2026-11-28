import { isoTime } from '@core/contracts'
import type { TimeWindow } from '@core/contracts'

/**
 * Times a craftsman mentions ("Thursday morning") are resolved by the model into local wall-clock times
 * of the building's time zone. Turning those into UTC and checking them is done here, in code: offset
 * arithmetic around daylight-saving changes is exactly what a model gets wrong.
 */

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS
/** A window may start at most this long ago ("today 8 to 10", said at 11) ... */
const MAX_PAST_MS = DAY_MS
/** ... and must end within a year: anything later is a mis-resolved date. */
const MAX_FUTURE_MS = 366 * DAY_MS
/** A written offset may differ from the zone's real one by a daylight-saving slip, not by more. */
const OFFSET_TOLERANCE_MINUTES = 60

const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?/

interface LocalDateTime {
  /** The wall-clock time read as if it were UTC, in milliseconds. */
  wallMs: number
  /** 'utc' for a trailing Z, minutes for a written offset, undefined for a plain local time. */
  offset?: 'utc' | number
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

/** Reads "2026-12-03T08:00" (seconds and an offset are optional; trailing text is ignored). */
function parseLocal(text: string): LocalDateTime | undefined {
  const match = LOCAL_DATE_TIME.exec(text.trim())
  if (!match) return undefined
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = match.slice(1, 7).map((part) => (part === undefined ? 0 : Number(part)))
  if (hour > 23 || minute > 59 || second > 59) return undefined
  const wallMs = Date.UTC(year, month - 1, day, hour, minute, second)
  // Date.UTC rolls impossible dates over (31 February becomes 3 March); such a date is rejected.
  const check = new Date(wallMs)
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return undefined
  return { wallMs, offset: parseOffset(match[7]) }
}

function parseOffset(text: string | undefined): 'utc' | number | undefined {
  if (text === undefined) return undefined
  if (text === 'Z') return 'utc'
  const sign = text.startsWith('-') ? -1 : 1
  const digits = text.slice(1).replace(':', '')
  return sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)))
}

const formatters = new Map<string, Intl.DateTimeFormat>()

/** Throws RangeError for an unknown time zone; callers treat that as "cannot resolve". */
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone)
  if (cached) return cached
  const created = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  formatters.set(timeZone, created)
  return created
}

/** How far the zone's wall clock is ahead of UTC at the given instant, in minutes. */
function offsetMinutesAt(utcMs: number, timeZone: string): number {
  const parts: Record<string, number> = {}
  for (const part of formatterFor(timeZone).formatToParts(new Date(utcMs))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value)
  }
  const wallMs = Date.UTC(parts.year ?? 0, (parts.month ?? 1) - 1, parts.day ?? 1, parts.hour ?? 0, parts.minute ?? 0, parts.second ?? 0)
  return Math.round((wallMs - utcMs) / MINUTE_MS)
}

/**
 * The instant a local wall-clock time denotes in a time zone. Two passes, so that the offset valid at
 * the result is used and not the one valid at the first guess (they differ around a clock change).
 */
function wallToUtc(wallMs: number, timeZone: string): number {
  const guess = wallMs - offsetMinutesAt(wallMs, timeZone) * MINUTE_MS
  return wallMs - offsetMinutesAt(guess, timeZone) * MINUTE_MS
}

/**
 * The instant a local date-time text denotes, or undefined if the text or the zone is unusable.
 * A trailing Z is taken as UTC. A written offset is only a plausibility check: the wall-clock time is
 * always interpreted in the given zone, and a text whose offset cannot belong to that zone is rejected
 * (this also catches a range such as "08:00-10:00" squeezed into one value).
 */
export function resolveLocalTime(text: string, timeZone: string): Date | undefined {
  const local = parseLocal(text)
  if (!local) return undefined
  if (local.offset === 'utc') return new Date(local.wallMs)
  try {
    const utcMs = wallToUtc(local.wallMs, timeZone)
    const zoneOffset = Math.round((local.wallMs - utcMs) / MINUTE_MS)
    if (local.offset !== undefined && Math.abs(local.offset - zoneOffset) > OFFSET_TOLERANCE_MINUTES) return undefined
    return new Date(utcMs)
  } catch {
    return undefined
  }
}

/** Weekday of the calendar date in a local date-time text ("Saturday"), independent of any time zone. */
export function weekdayOfLocal(text: string): string | undefined {
  const local = parseLocal(text)
  return local ? WEEKDAYS[new Date(local.wallMs).getUTCDay()] : undefined
}

/**
 * A window from two local date-time texts, or undefined unless both resolve, the end is after the start,
 * the start is not more than a day in the past and the end is within a year.
 */
export function resolveWindow(fromText: unknown, toText: unknown, timeZone: string, now: Date): TimeWindow | undefined {
  if (typeof fromText !== 'string' || typeof toText !== 'string') return undefined
  const from = resolveLocalTime(fromText, timeZone)
  const to = resolveLocalTime(toText, timeZone)
  if (!from || !to) return undefined
  const nowMs = now.getTime()
  if (to.getTime() <= from.getTime()) return undefined
  if (from.getTime() < nowMs - MAX_PAST_MS || to.getTime() > nowMs + MAX_FUTURE_MS) return undefined
  return { from: isoTime(from), to: isoTime(to) }
}
