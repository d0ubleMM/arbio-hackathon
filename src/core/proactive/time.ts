import { isoTime } from '@core/contracts'
import type { IsoTime } from '@core/contracts'

/** Wall-clock parts of an instant in an IANA time zone. Pure: Intl formatting has no side effects. */
export interface LocalParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  /** YYYY-MM-DD */
  date: string
}

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone)
  if (cached !== undefined) return cached
  const created = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  formatters.set(timeZone, created)
  return created
}

export function localParts(atMs: number, timeZone: string): LocalParts {
  const parts = formatterFor(timeZone).formatToParts(new Date(atMs))
  const value = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((part) => part.type === type)?.value ?? '0')
  const year = value('year')
  const month = value('month')
  const day = value('day')
  const pad = (n: number): string => String(n).padStart(2, '0')
  return { year, month, day, hour: value('hour'), minute: value('minute'), date: `${year}-${pad(month)}-${pad(day)}` }
}

/** Minutes since local midnight. */
export function localMinutes(atMs: number, timeZone: string): number {
  const parts = localParts(atMs, timeZone)
  return parts.hour * 60 + parts.minute
}

export function sameLocalDay(aMs: number, bMs: number, timeZone: string): boolean {
  return localParts(aMs, timeZone).date === localParts(bMs, timeZone).date
}

/** The instant at which the wall clock of the zone shows the given local time (month is 1-based). */
export function zonedTimeToUtcMs(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute)
  let guess = wallAsUtc
  // Two rounds settle any offset, including the hour around a change to or from summer time.
  for (let round = 0; round < 2; round += 1) {
    const shown = localParts(guess, timeZone)
    const shownAsUtc = Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute)
    guess += wallAsUtc - shownAsUtc
  }
  return guess
}

/** Midnight at the start of the first day of the month after the one the instant falls in, local time. */
export function nextFirstOfMonthMs(atMs: number, timeZone: string): number {
  const now = localParts(atMs, timeZone)
  const nextMonth = now.month === 12 ? 1 : now.month + 1
  const year = now.month === 12 ? now.year + 1 : now.year
  return zonedTimeToUtcMs(year, nextMonth, 1, 0, 0, timeZone)
}

/** "HH:mm" (or "H.mm") to minutes since midnight; undefined for anything else. */
export function parseClock(text: string): number | undefined {
  const match = /^\s*([01]?\d|2[0-3])[:.]([0-5]\d)\s*$/.exec(text)
  if (match === null) return undefined
  return Number(match[1]) * 60 + Number(match[2])
}

export function ms(at: IsoTime): number {
  return Date.parse(at)
}

export function iso(atMs: number): IsoTime {
  return isoTime(new Date(atMs))
}
