import type { IsoTime, LanguageTag, Money, TimeWindow, WeeklyHours } from '@core/contracts'
import { isoTime } from '@core/contracts'

/**
 * Time arithmetic in a building's time zone. Working hours are local wall-clock times ("07:00" on a
 * Monday in Europe/Berlin); everything else in the system is UTC. Intl.DateTimeFormat does the conversion,
 * so daylight saving time is handled by the platform's time zone data.
 */

export const MINUTE_MS = 60_000
export const HOUR_MS = 60 * MINUTE_MS
export const DAY_HOURS = 24
const DAY_MS = DAY_HOURS * HOUR_MS

interface LocalParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

function localParts(ms: number, timeZone: string): LocalParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(ms))
  const read = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((p) => p.type === type)?.value ?? '0')
  return { year: read('year'), month: read('month'), day: read('day'), hour: read('hour') % 24, minute: read('minute') }
}

/** Offset of the zone at this instant, in ms (local wall time minus UTC). */
function offsetAt(ms: number, timeZone: string): number {
  const p = localParts(ms, timeZone)
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute)
  return wall - Math.floor(ms / MINUTE_MS) * MINUTE_MS
}

/**
 * The UTC instant of a local wall-clock time. A time that does not exist because the clocks jump forward
 * (Berlin 02:00 to 03:00 on the last Sunday of March) is the moment of the jump, so that a later local time
 * never comes out earlier and a range never reverses. A time that happens twice (the autumn hour) is taken
 * in the offset after the change.
 */
export function localToUtc(year: number, month: number, day: number, minutesOfDay: number, timeZone: string): number {
  const wall = Date.UTC(year, month - 1, day) + minutesOfDay * MINUTE_MS
  const firstOffset = offsetAt(wall, timeZone)
  const first = wall - firstOffset
  const secondOffset = offsetAt(first, timeZone)
  const second = wall - secondOffset
  if (second + offsetAt(second, timeZone) === wall) return second
  // In the gap: the jump lies between the instants the two offsets give.
  return transitionBetween(wall - Math.max(firstOffset, secondOffset), wall - Math.min(firstOffset, secondOffset), timeZone)
}

/** The first minute in (from, to] whose offset differs from the offset at `from`. */
function transitionBetween(from: number, to: number, timeZone: string): number {
  const before = offsetAt(from, timeZone)
  let lo = Math.floor(from / MINUTE_MS)
  let hi = Math.ceil(to / MINUTE_MS)
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2)
    if (offsetAt(mid * MINUTE_MS, timeZone) === before) lo = mid
    else hi = mid
  }
  return hi * MINUTE_MS
}

function parseClock(value: string): number | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (match === null) return undefined
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 24 || minutes > 59) return undefined
  return hours * 60 + minutes
}

type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6

function asWeekday(value: number): Weekday {
  return (((value % 7) + 7) % 7) as Weekday
}

/**
 * The working intervals that overlap [fromMs, toMs] (inclusive at both ends), clipped to it, oldest first.
 * Looks at most 15 local days ahead.
 */
export function workingIntervals(hours: WeeklyHours, timeZone: string, fromMs: number, toMs: number): { from: number; to: number }[] {
  const start = localParts(fromMs, timeZone)
  const days = Math.min(15, Math.ceil((toMs - fromMs) / DAY_MS) + 2)
  const result: { from: number; to: number }[] = []
  for (let offset = -1; offset <= days; offset++) {
    const date = new Date(Date.UTC(start.year, start.month - 1, start.day + offset))
    const slots = hours[asWeekday(date.getUTCDay())] ?? []
    for (const slot of slots) {
      const from = parseClock(slot.from)
      const to = parseClock(slot.to)
      if (from === undefined || to === undefined || to <= from) continue
      const y = date.getUTCFullYear()
      const m = date.getUTCMonth() + 1
      const d = date.getUTCDate()
      const slotFrom = localToUtc(y, m, d, from, timeZone)
      const slotTo = localToUtc(y, m, d, to, timeZone)
      // A slot that lies wholly in the spring gap has no real time in it.
      if (slotTo <= slotFrom || slotTo <= fromMs || slotFrom > toMs) continue
      result.push({ from: Math.max(slotFrom, fromMs), to: slotTo })
    }
  }
  return result.sort((a, b) => a.from - b.from)
}

/** The first working window that starts no later than toMs, or undefined. */
export function firstWorkingWindow(hours: WeeklyHours, timeZone: string, fromMs: number, toMs: number): TimeWindow | undefined {
  const first = workingIntervals(hours, timeZone, fromMs, toMs)[0]
  return first === undefined ? undefined : { from: isoTime(new Date(first.from)), to: isoTime(new Date(first.to)) }
}

/** End of the local day of `ms` at the given wall-clock time ("23:00"), as UTC ms. */
export function localTimeOnSameDay(ms: number, clock: string, timeZone: string): number {
  const p = localParts(ms, timeZone)
  const minutes = parseClock(clock) ?? 24 * 60
  return localToUtc(p.year, p.month, p.day, minutes, timeZone)
}

/** Minutes after local midnight at this instant. */
export function localMinutes(ms: number, timeZone: string): number {
  const p = localParts(ms, timeZone)
  return p.hour * 60 + p.minute
}

/** The next instant after `ms` at which the local wall clock shows the given time ("07:00"). */
export function nextLocalClock(ms: number, clock: string, timeZone: string): number {
  const p = localParts(ms, timeZone)
  const minutes = parseClock(clock) ?? 0
  const today = localToUtc(p.year, p.month, p.day, minutes, timeZone)
  return today > ms ? today : localToUtc(p.year, p.month, p.day + 1, minutes, timeZone)
}

/** Whether two instants fall on the same local calendar day. */
export function sameLocalDay(a: number, b: number, timeZone: string): boolean {
  const x = localParts(a, timeZone)
  const y = localParts(b, timeZone)
  return x.year === y.year && x.month === y.month && x.day === y.day
}

export function toMs(time: IsoTime | string): number {
  return Date.parse(time)
}

export function iso(ms: number): IsoTime {
  return isoTime(new Date(ms))
}

function locale(language: LanguageTag): string {
  return language.startsWith('de') ? 'de-DE' : 'en-GB'
}

/** "Mon 30 Nov, 07:00" / "Mo., 30. Nov., 07:00" in the building's time zone. */
export function formatLocal(time: IsoTime | number, timeZone: string, language: LanguageTag): string {
  const ms = typeof time === 'number' ? time : toMs(time)
  return new Intl.DateTimeFormat(locale(language), {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(ms))
}

/** "07:00" in the building's time zone. */
export function formatClock(time: IsoTime | number, timeZone: string): string {
  const ms = typeof time === 'number' ? time : toMs(time)
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms))
}

/** "Mon 30 Nov, 07:00 to 09:00" / "Mo., 30. Nov., 07:00 bis 09:00": written out, without a dash. */
export function formatWindow(window: TimeWindow, timeZone: string, language: LanguageTag): string {
  const until = language.startsWith('de') ? 'bis' : 'to'
  return `${formatLocal(window.from, timeZone, language)} ${until} ${formatClock(window.to, timeZone)}`
}

export function formatMoney(money: Money, language: LanguageTag): string {
  const whole = (money.amountMinor / 100).toFixed(2)
  return `${language.startsWith('de') ? whole.replace('.', ',') : whole} ${money.currency}`
}
