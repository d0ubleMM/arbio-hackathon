import { isoTime, type IsoTime } from '@core/contracts'

/**
 * Time handling for the pack. The pack stores stay dates and job dates as local calendar dates and
 * wall-clock times without a zone ("2026-11-28", "15:00"); they are local time in the city of the unit.
 * Everything here converts through an explicit IANA zone and never through the zone of the machine.
 */

/** City code (properties.json idReference of the city layer) -> IANA zone. */
const ZONE_BY_CITY_CODE: Readonly<Record<string, string>> = {
  BER: 'Europe/Berlin',
  VIE: 'Europe/Vienna',
}

/** Fallback by ISO country code, for a city whose code is not listed above. */
const ZONE_BY_COUNTRY: Readonly<Record<string, string>> = {
  DE: 'Europe/Berlin',
  AT: 'Europe/Vienna',
}

/**
 * The time zone of a city of the pack. Unknown cities are an error: guessing a zone would silently shift
 * every check-in and check-out time.
 */
export function timeZoneOfCity(city: { idReference: string; country: string; city: string }): string {
  const zone = ZONE_BY_CITY_CODE[city.idReference] ?? ZONE_BY_COUNTRY[city.country]
  if (zone === undefined) {
    throw new Error(`no time zone known for city ${city.city} (${city.idReference}, ${city.country})`)
  }
  return zone
}

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone)
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    })
    formatters.set(timeZone, formatter)
  }
  return formatter
}

const WEEKDAY_INDEX: Readonly<Record<string, Weekday>> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

/** 0 = Sunday, as in the contract's WeeklyHours. */
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6

export interface LocalDateTime {
  /** "YYYY-MM-DD" */
  date: string
  /** "HH:mm" */
  time: string
  weekday: Weekday
}

interface ZonedFields {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  weekday: Weekday
}

function zonedFields(epochMs: number, timeZone: string): ZonedFields {
  const fields: Record<string, string> = {}
  for (const part of formatterFor(timeZone).formatToParts(new Date(epochMs))) fields[part.type] = part.value
  const weekday = WEEKDAY_INDEX[fields.weekday ?? '']
  if (weekday === undefined) throw new Error(`cannot read the weekday in zone ${timeZone}`)
  return {
    year: Number(fields.year),
    month: Number(fields.month),
    day: Number(fields.day),
    hour: Number(fields.hour),
    minute: Number(fields.minute),
    second: Number(fields.second),
    weekday,
  }
}

/** Offset of a zone at an instant in minutes east of UTC (+60 for Berlin in winter, +120 in summer). */
export function zoneOffsetMinutes(timeZone: string, instant: Date): number {
  const epochMs = Math.floor(instant.getTime() / 1000) * 1000
  const f = zonedFields(epochMs, timeZone)
  const asUtc = Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second)
  return Math.round((asUtc - epochMs) / 60_000)
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/
const DAY_MS = 86_400_000

function two(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * The instant at which the wall clocks of a zone show the given local date and time.
 * A local time that is skipped by the change to summer time resolves to the instant one hour later; a
 * local time that occurs twice at the change back resolves to the first occurrence.
 */
export function localToInstant(date: string, time: string, timeZone: string): Date {
  const d = DATE.exec(date)
  const t = TIME.exec(time)
  if (d === null) throw new Error(`not a local date (YYYY-MM-DD): ${date}`)
  if (t === null) throw new Error(`not a local time (HH:mm): ${time}`)
  const wallClockAsUtc = Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Number(t[1]), Number(t[2]))
  // The offset depends on the instant we are looking for. Try the offsets in force a day before and a day
  // after, and keep the instants that really show the wanted wall-clock time.
  const offsetBefore = zoneOffsetMinutes(timeZone, new Date(wallClockAsUtc - DAY_MS))
  const offsetAfter = zoneOffsetMinutes(timeZone, new Date(wallClockAsUtc + DAY_MS))
  const candidates = [...new Set([offsetBefore, offsetAfter])]
    .map((offset) => ({ offset, epochMs: wallClockAsUtc - offset * 60_000 }))
    .filter((candidate) => zoneOffsetMinutes(timeZone, new Date(candidate.epochMs)) === candidate.offset)
    .map((candidate) => candidate.epochMs)
  if (candidates.length > 0) return new Date(Math.min(...candidates))
  // The wall clocks never show this time (skipped at the change to summer time).
  return new Date(wallClockAsUtc - offsetBefore * 60_000)
}

/** Same as localToInstant, as the contract's UTC timestamp. */
export function localToIsoTime(date: string, time: string, timeZone: string): IsoTime {
  return isoTime(localToInstant(date, time, timeZone))
}

/** What the wall clocks of a zone show at an instant. */
export function instantToLocal(instant: Date | string, timeZone: string): LocalDateTime {
  const epochMs = toEpochMs(instant)
  const f = zonedFields(epochMs, timeZone)
  return { date: `${f.year}-${two(f.month)}-${two(f.day)}`, time: `${two(f.hour)}:${two(f.minute)}`, weekday: f.weekday }
}

/** Milliseconds since the epoch of a Date or of any ISO-8601 string with a zone or offset. */
export function toEpochMs(instant: Date | string): number {
  const epochMs = typeof instant === 'string' ? Date.parse(instant) : instant.getTime()
  if (Number.isNaN(epochMs)) throw new Error(`not an instant: ${String(instant)}`)
  return epochMs
}

/** Normalises a pack timestamp with an offset ("2026-11-28T10:00:00+01:00") to the contract's UTC form. */
export function toIsoTime(instant: Date | string): IsoTime {
  return isoTime(new Date(toEpochMs(instant)))
}

/** Whole calendar days from one local date to another: the nights of a stay. */
export function daysBetween(fromDate: string, toDate: string): number {
  const from = DATE.exec(fromDate)
  const to = DATE.exec(toDate)
  if (from === null) throw new Error(`not a local date (YYYY-MM-DD): ${fromDate}`)
  if (to === null) throw new Error(`not a local date (YYYY-MM-DD): ${toDate}`)
  const fromMs = Date.UTC(Number(from[1]), Number(from[2]) - 1, Number(from[3]))
  const toMs = Date.UTC(Number(to[1]), Number(to[2]) - 1, Number(to[3]))
  return Math.round((toMs - fromMs) / DAY_MS)
}
