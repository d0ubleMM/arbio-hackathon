/**
 * Time within the back office's hours, in the back office's own time zone. Pure: the time zone rules come
 * from Intl, never from the machine's local zone.
 */

const MINUTE_MS = 60_000
const DAY_MINUTES = 24 * 60

export interface OfficeHours {
  timezone: string
  /** "HH:MM", local time. */
  from: string
  /** "HH:MM", local time. Earlier than from: the hours run over midnight. Equal to from: always open. */
  to: string
}

interface LocalDate {
  year: number
  month: number
  day: number
}

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timezone: string): Intl.DateTimeFormat {
  const known = formatters.get(timezone)
  if (known !== undefined) return known
  const options: Intl.DateTimeFormatOptions = {
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }
  let created: Intl.DateTimeFormat
  try {
    created = new Intl.DateTimeFormat('en-US', { ...options, timeZone: timezone })
  } catch {
    // An unknown zone must not stop the agent; UTC is a defined, if rough, fallback.
    created = new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC' })
  }
  formatters.set(timezone, created)
  return created
}

function localParts(timezone: string, utcMs: number): Record<string, number> {
  const parts: Record<string, number> = {}
  for (const part of formatterFor(timezone).formatToParts(new Date(utcMs))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value)
  }
  return parts
}

/** How far local time in the zone is ahead of UTC at this instant, in milliseconds. */
function offsetMs(timezone: string, utcMs: number): number {
  const p = localParts(timezone, utcMs)
  const asUtc = Date.UTC(p['year'] ?? 1970, (p['month'] ?? 1) - 1, p['day'] ?? 1, p['hour'] ?? 0, p['minute'] ?? 0, p['second'] ?? 0)
  return asUtc - Math.floor(utcMs / 1000) * 1000
}

function localDateOf(timezone: string, utcMs: number): LocalDate {
  const p = localParts(timezone, utcMs)
  return { year: p['year'] ?? 1970, month: p['month'] ?? 1, day: p['day'] ?? 1 }
}

/** The UTC instant of a local wall-clock time. Minutes past midnight may be 1440 (the next midnight). */
function localToUtcMs(timezone: string, date: LocalDate, minuteOfDay: number): number {
  const wall = Date.UTC(date.year, date.month - 1, date.day, 0, minuteOfDay)
  const first = wall - offsetMs(timezone, wall)
  const second = wall - offsetMs(timezone, first)
  return second
}

function addDays(date: LocalDate, days: number): LocalDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days))
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() }
}

/** "07:00" -> 420. Anything unreadable counts as midnight. */
export function minuteOfDay(clock: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(clock.trim())
  if (match === null) return 0
  const minutes = Number(match[1]) * 60 + Number(match[2])
  return Math.min(Math.max(minutes, 0), DAY_MINUTES)
}

/** The open stretches of one local day, as minutes past local midnight. */
function openStretches(hours: OfficeHours): [number, number][] {
  const open = minuteOfDay(hours.from)
  const close = minuteOfDay(hours.to)
  if (open === close) return [[0, DAY_MINUTES]]
  if (open < close) return [[open, close]]
  return [
    [0, close],
    [open, DAY_MINUTES],
  ]
}

/** Whole and partial minutes between start and end that fall within the office hours. */
export function minutesWithinHours(start: Date, end: Date, hours: OfficeHours): number {
  const startMs = start.getTime()
  const endMs = end.getTime()
  if (!(endMs > startMs)) return 0
  const stretches = openStretches(hours)
  const firstDay = addDays(localDateOf(hours.timezone, startMs), -1)
  const lastDay = addDays(localDateOf(hours.timezone, endMs), 1)
  let totalMs = 0
  for (let day = firstDay; !isAfter(day, lastDay); day = addDays(day, 1)) {
    for (const [open, close] of stretches) {
      const from = Math.max(startMs, localToUtcMs(hours.timezone, day, open))
      const to = Math.min(endMs, localToUtcMs(hours.timezone, day, close))
      if (to > from) totalMs += to - from
    }
  }
  return totalMs / MINUTE_MS
}

function isAfter(a: LocalDate, b: LocalDate): boolean {
  return Date.UTC(a.year, a.month - 1, a.day) > Date.UTC(b.year, b.month - 1, b.day)
}
