import type { IsoTime, PolicyRules } from '@core/contracts'
import { isoTime } from '@core/contracts'

/** Wall-clock parts of an instant in a time zone. */
export interface LocalParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

export function localParts(instant: Date, timezone: string): LocalParts {
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  const parts: Record<string, number> = {}
  for (const part of format.formatToParts(instant)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value)
  }
  return {
    year: parts.year ?? 1970,
    month: parts.month ?? 1,
    day: parts.day ?? 1,
    hour: parts.hour ?? 0,
    minute: parts.minute ?? 0,
  }
}

/** "HH:mm" to minutes after midnight; an unreadable value counts as midnight. */
export function minutesOf(hhmm: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim())
  if (match === null) return 0
  return Number(match[1]) * 60 + Number(match[2])
}

/** The UTC instant at which the wall clock of the time zone shows the given day and time. */
export function zonedInstant(day: { year: number; month: number; day: number }, minutes: number, timezone: string): Date {
  const guess = Date.UTC(day.year, day.month - 1, day.day, Math.floor(minutes / 60), minutes % 60)
  // Two corrections cover the offset change of a daylight-saving switch.
  let instant = guess
  for (let round = 0; round < 2; round += 1) {
    const shown = localParts(new Date(instant), timezone)
    const shownUtc = Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute)
    instant += guess - shownUtc
  }
  return new Date(instant)
}

export function addDays(day: { year: number; month: number; day: number }, days: number): { year: number; month: number; day: number } {
  const date = new Date(Date.UTC(day.year, day.month - 1, day.day + days))
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() }
}

/** Whether people are in the back office at this instant (a window past midnight such as 22:00-06:00 works too). */
export function withinBackOfficeHours(now: Date, rules: PolicyRules): boolean {
  const local = localParts(now, rules.backOffice.timezone)
  const minute = local.hour * 60 + local.minute
  const from = minutesOf(rules.backOffice.from)
  const to = minutesOf(rules.backOffice.to)
  if (from === to) return true
  return from < to ? minute >= from && minute < to : minute >= from || minute < to
}

/** When the next back-office shift starts, and whether that is today or tomorrow in the back office's zone. */
export function nextShiftStart(now: Date, rules: PolicyRules): { at: IsoTime; today: boolean } {
  const timezone = rules.backOffice.timezone
  const local = localParts(now, timezone)
  const from = minutesOf(rules.backOffice.from)
  const today = local.hour * 60 + local.minute < from
  const day = today ? local : addDays(local, 1)
  return { at: isoTime(zonedInstant(day, from, timezone)), today }
}

export function formatClock(instant: Date, timezone: string): string {
  const local = localParts(instant, timezone)
  return `${String(local.hour).padStart(2, '0')}:${String(local.minute).padStart(2, '0')}`
}
