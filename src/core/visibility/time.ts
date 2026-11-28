import type { IsoTime, LanguageTag, PolicyRules, TimeWindow } from '@core/contracts'
import { text } from './labels'

/** Wall-clock times in a time zone, computed with Intl only (no I/O, no current time). */

interface LocalParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

const partFormatters = new Map<string, Intl.DateTimeFormat>()

function partFormatter(timeZone: string): Intl.DateTimeFormat {
  const known = partFormatters.get(timeZone)
  if (known !== undefined) return known
  const created = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  })
  partFormatters.set(timeZone, created)
  return created
}

export function localParts(date: Date, timeZone: string): LocalParts {
  const parts: Record<string, number> = {}
  for (const part of partFormatter(timeZone).formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value)
  }
  // Some ICU versions write midnight as 24 even with h23.
  const hour = (parts.hour ?? 0) % 24
  return { year: parts.year ?? 1970, month: parts.month ?? 1, day: parts.day ?? 1, hour, minute: parts.minute ?? 0 }
}

/** Offset of the zone at the given instant, in milliseconds (local minus UTC). */
function offsetAt(instant: number, timeZone: string): number {
  const p = localParts(new Date(instant), timeZone)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(instant / 60_000) * 60_000
}

/** The instant at which the clock in the zone shows the given local date and time. */
export function zonedInstant(year: number, month: number, day: number, minutesOfDay: number, timeZone: string): Date {
  const guess = Date.UTC(year, month - 1, day, 0, minutesOfDay)
  const first = guess - offsetAt(guess, timeZone)
  return new Date(guess - offsetAt(first, timeZone))
}

export function parseClock(value: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (match === null) return 0
  return Number(match[1]) * 60 + Number(match[2])
}

const pad = (n: number): string => String(n).padStart(2, '0')

export function clockText(date: Date, timeZone: string): string {
  const p = localParts(date, timeZone)
  return `${pad(p.hour)}:${pad(p.minute)}`
}

function dayNumber(date: Date, timeZone: string): number {
  const p = localParts(date, timeZone)
  return Math.floor(Date.UTC(p.year, p.month - 1, p.day) / 86_400_000)
}

/** Before this hour, a time just after midnight still belongs to "tonight" for someone who is awake. */
const NIGHT_ENDS_HOUR = 5
const EVENING_STARTS_HOUR = 18

/** "" for today, "heute Nacht " just after midnight, "morgen " for tomorrow, "am Montag, 30.11., " otherwise. */
export function dayPrefix(date: Date, now: Date, timeZone: string, language: LanguageTag): string {
  const diff = dayNumber(date, timeZone) - dayNumber(now, timeZone)
  if (diff === 0) return ''
  if (diff === 1 && localParts(date, timeZone).hour < NIGHT_ENDS_HOUR && localParts(now, timeZone).hour >= EVENING_STARTS_HOUR) {
    return text('day.tonight', language)
  }
  if (diff === 1) return text('day.tomorrow', language)
  const locale = language.startsWith('de') ? 'de-DE' : 'en-GB'
  const weekday = new Intl.DateTimeFormat(locale, { timeZone, weekday: 'long' }).format(date)
  const day = new Intl.DateTimeFormat(locale, { timeZone, day: 'numeric', month: locale === 'de-DE' ? '2-digit' : 'short' }).format(date)
  return text('day.other', language, { weekday, date: day })
}

export function windowText(window: TimeWindow, now: Date, timeZone: string, language: LanguageTag): string {
  const from = new Date(window.from)
  return text('window.between', language, {
    day: dayPrefix(from, now, timeZone, language),
    from: clockText(from, timeZone),
    to: clockText(new Date(window.to), timeZone),
  })
}

export function addMinutes(at: Date | IsoTime, minutes: number): Date {
  const base = typeof at === 'string' ? Date.parse(at) : at.getTime()
  return new Date(base + minutes * 60_000)
}

/** Promises are given in round times: 10:37 becomes 10:40. */
export function roundUpToFiveMinutes(date: Date): Date {
  const step = 5 * 60_000
  return new Date(Math.ceil(date.getTime() / step) * step)
}

export function minutesBetween(from: IsoTime | Date, to: IsoTime | Date): number {
  const a = typeof from === 'string' ? Date.parse(from) : from.getTime()
  const b = typeof to === 'string' ? Date.parse(to) : to.getTime()
  return Math.round((b - a) / 60_000)
}

const ms = (value: IsoTime | Date): number => (typeof value === 'string' ? Date.parse(value) : value.getTime())

/** a is strictly later than b. An unknown a is never later; anything known is later than an unknown b. */
export function isAfter(a: IsoTime | Date | undefined, b: IsoTime | Date | undefined): boolean {
  if (a === undefined) return false
  if (b === undefined) return true
  return ms(a) > ms(b)
}

/** Whether someone sits in the back office at this moment (PolicyRules.backOffice). */
export function backOfficeOpen(now: Date, rules: PolicyRules): boolean {
  const { timezone, from, to } = rules.backOffice
  const p = localParts(now, timezone)
  const minute = p.hour * 60 + p.minute
  const start = parseClock(from)
  const end = parseClock(to)
  return start <= end ? minute >= start && minute < end : minute >= start || minute < end
}

/** The next moment the back office opens. Only meaningful while it is closed. */
export function nextShiftStart(now: Date, rules: PolicyRules): Date {
  const { timezone, from } = rules.backOffice
  const p = localParts(now, timezone)
  const start = parseClock(from)
  const today = zonedInstant(p.year, p.month, p.day, start, timezone)
  if (today.getTime() > now.getTime()) return today
  const tomorrow = new Date(Date.UTC(p.year, p.month - 1, p.day + 1))
  return zonedInstant(tomorrow.getUTCFullYear(), tomorrow.getUTCMonth() + 1, tomorrow.getUTCDate(), start, timezone)
}
