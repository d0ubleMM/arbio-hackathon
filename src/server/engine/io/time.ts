import { isoTime } from '@core/contracts'
import type { IsoTime } from '@core/contracts'

/** Wall-clock time in a building's time zone, and back. An unknown time zone is read as UTC. */

export const DEFAULT_TIMEZONE = 'Europe/Berlin'

interface WallClock {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

const formatters = new Map<string, Intl.DateTimeFormat | null>()

function formatterFor(timezone: string): Intl.DateTimeFormat | null {
  const cached = formatters.get(timezone)
  if (cached !== undefined) return cached
  let formatter: Intl.DateTimeFormat | null
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  } catch {
    formatter = null
  }
  formatters.set(timezone, formatter)
  return formatter
}

function wallClockMs(utcMs: number, timezone: string): number {
  const formatter = formatterFor(timezone)
  if (formatter === null) return utcMs
  const parts = new Map(formatter.formatToParts(new Date(utcMs)).map(part => [part.type, Number(part.value)]))
  const read = (type: Intl.DateTimeFormatPartTypes) => parts.get(type) ?? 0
  return Date.UTC(read('year'), read('month') - 1, read('day'), read('hour') % 24, read('minute'), read('second'))
}

export function wallClock(at: IsoTime | Date, timezone: string): WallClock {
  const ms = typeof at === 'string' ? Date.parse(at) : at.getTime()
  const naive = new Date(wallClockMs(ms, timezone))
  return {
    year: naive.getUTCFullYear(),
    month: naive.getUTCMonth() + 1,
    day: naive.getUTCDate(),
    hour: naive.getUTCHours(),
    minute: naive.getUTCMinutes(),
  }
}

const pad = (value: number) => String(value).padStart(2, '0')

/** "2026-11-28T11:40": what the perception model gets as nowLocal. */
export function localNow(at: IsoTime | Date, timezone: string): string {
  const w = wallClock(at, timezone)
  return `${w.year}-${pad(w.month)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}`
}

/** The instant at which the local clock shows hour:minute on the local day of `day`. */
export function atLocalTime(day: IsoTime, clock: { hour: number; minute: number }, timezone: string): IsoTime {
  const w = wallClock(day, timezone)
  const naive = Date.UTC(w.year, w.month - 1, w.day, clock.hour, clock.minute)
  const offsetAt = (utcMs: number) => wallClockMs(utcMs, timezone) - utcMs
  const firstGuess = naive - offsetAt(naive)
  return isoTime(new Date(naive - offsetAt(firstGuess)))
}

/** "13:00", "13.30", "9:05", "13", "13 Uhr", "1 pm" -> hour and minute. */
export function parseClockTime(value: unknown): { hour: number; minute: number } | undefined {
  if (typeof value !== 'string') return undefined
  const match = /^\s*(\d{1,2})(?:[:.h](\d{2}))?\s*(uhr|am|pm|a\.m\.|p\.m\.)?\s*$/i.exec(value)
  if (match === null) return undefined
  let hour = Number(match[1])
  const minute = match[2] === undefined ? 0 : Number(match[2])
  const suffix = (match[3] ?? '').toLowerCase().replace(/\./g, '')
  if (suffix === 'pm' && hour < 12) hour += 12
  if (suffix === 'am' && hour === 12) hour = 0
  if (hour > 23 || minute > 59) return undefined
  return { hour, minute }
}

export function hoursBetween(from: IsoTime, to: IsoTime): number {
  return (Date.parse(to) - Date.parse(from)) / 3_600_000
}
