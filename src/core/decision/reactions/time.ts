import type { LanguageTag, PolicyRules, TimeWindow } from '@core/contracts'

/**
 * Times as guests read them: in the building's time zone, "today", "tomorrow" or the weekday. Pure: every
 * function takes the current time as an argument.
 */

const MINUTE_MS = 60_000
const DAY_MINUTES = 24 * 60

/** Minutes a colleague needs to reply during office hours after a handover. Assumption to confirm with Arbio. */
export const HANDOVER_REPLY_MINUTES = 15
/** Outside office hours only the night phone answers (Arbio: one person from Guest Communication). Assumption. */
export const NIGHT_PHONE_REPLY_MINUTES = 30

export type OutOfHours = 'night_phone' | 'next_shift'

interface LocalParts {
  day: string
  minutes: number
}

function localParts(date: Date, timeZone: string): LocalParts {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const value = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? '00'
  return { day: `${value('year')}-${value('month')}-${value('day')}`, minutes: Number(value('hour')) * 60 + Number(value('minute')) }
}

function minutesOf(hhmm: string): number {
  const [hours, minutes] = hhmm.split(':').map(Number)
  return (hours ?? 0) * 60 + (minutes ?? 0)
}

export function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * MINUTE_MS)
}

/** Rounded up to the next full five minutes, so that a promise reads "by 10:25" and not "by 10:23". */
function roundUp(date: Date): Date {
  const step = 5 * MINUTE_MS
  return new Date(Math.ceil(date.getTime() / step) * step)
}

export function withinOfficeHours(date: Date, rules: PolicyRules): boolean {
  const { minutes } = localParts(date, rules.backOffice.timezone)
  return minutes >= minutesOf(rules.backOffice.from) && minutes < minutesOf(rules.backOffice.to)
}

/** The next moment the back office opens (Arbio: 07:00), from a moment outside office hours. */
function nextOpening(date: Date, rules: PolicyRules): Date {
  const { minutes } = localParts(date, rules.backOffice.timezone)
  const opens = minutesOf(rules.backOffice.from)
  const wait = opens > minutes ? opens - minutes : DAY_MINUTES - minutes + opens
  const exact = addMinutes(date, wait)
  return new Date(Math.floor(exact.getTime() / MINUTE_MS) * MINUTE_MS)
}

/**
 * By when a person answers: within the given minutes during office hours; outside them either the night phone
 * or the first minutes of the next shift. Never a time inside a closed office.
 */
export function replyBy(now: Date, rules: PolicyRules, minutes: number, outOfHours: OutOfHours): Date {
  const inShift = roundUp(addMinutes(now, minutes))
  // Shortly before closing, a promise that only the day shift keeps moves to the next shift.
  if (withinOfficeHours(now, rules) && (outOfHours === 'night_phone' || withinOfficeHours(inShift, rules))) return inShift
  if (outOfHours === 'night_phone') return roundUp(addMinutes(now, NIGHT_PHONE_REPLY_MINUTES))
  return roundUp(addMinutes(nextOpening(outOfHoursFrom(now, rules), rules), minutes))
}

/** The moment the office is closed: now outside office hours, else the closing time today. */
function outOfHoursFrom(now: Date, rules: PolicyRules): Date {
  if (!withinOfficeHours(now, rules)) return now
  const { minutes } = localParts(now, rules.backOffice.timezone)
  return addMinutes(now, minutesOf(rules.backOffice.to) - minutes)
}

// ---------------------------------------------------------------------------------------------------
// Guest-facing wording
// ---------------------------------------------------------------------------------------------------

export type DayWord = 'today' | 'tomorrow' | 'other'

function isGerman(language: LanguageTag): boolean {
  return language.toLowerCase().split('-')[0] === 'de'
}

export function clock(date: Date, timeZone: string): string {
  const { minutes } = localParts(date, timeZone)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`
}

export function dayWord(date: Date, now: Date, timeZone: string): DayWord {
  const target = localParts(date, timeZone).day
  if (target === localParts(now, timeZone).day) return 'today'
  if (target === localParts(addMinutes(now, DAY_MINUTES), timeZone).day) return 'tomorrow'
  return 'other'
}

export function weekdayAndDate(date: Date, timeZone: string, language: LanguageTag): string {
  return new Intl.DateTimeFormat(isGerman(language) ? 'de-DE' : 'en-GB', {
    timeZone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(date)
}

/** "today between 16:00 and 18:00", "am Montag, 30. November, zwischen 08:00 und 10:00 Uhr". */
export function describeWindow(window: TimeWindow, now: Date, timeZone: string, language: LanguageTag): string {
  const from = new Date(window.from)
  const to = new Date(window.to)
  const de = isGerman(language)
  const span =
    clock(from, timeZone) === clock(to, timeZone) || to.getTime() <= from.getTime()
      ? de
        ? `um ${clock(from, timeZone)} Uhr`
        : `at ${clock(from, timeZone)}`
      : de
        ? `zwischen ${clock(from, timeZone)} und ${clock(to, timeZone)} Uhr`
        : `between ${clock(from, timeZone)} and ${clock(to, timeZone)}`
  const day = dayWord(from, now, timeZone)
  if (day === 'today') return de ? `heute ${span}` : `today ${span}`
  if (day === 'tomorrow') return de ? `morgen ${span}` : `tomorrow ${span}`
  return de ? `am ${weekdayAndDate(from, timeZone, language)}, ${span}` : `on ${weekdayAndDate(from, timeZone, language)} ${span}`
}

/** "by 10:25", "bis morgen, 07:15 Uhr". */
export function describeDeadline(date: Date, now: Date, timeZone: string, language: LanguageTag): string {
  const time = clock(date, timeZone)
  const de = isGerman(language)
  const day = dayWord(date, now, timeZone)
  if (day === 'today') return de ? `bis ${time} Uhr` : `by ${time}`
  if (day === 'tomorrow') return de ? `bis morgen, ${time} Uhr` : `by ${time} tomorrow`
  return de ? `bis ${weekdayAndDate(date, timeZone, language)}, ${time} Uhr` : `by ${time} on ${weekdayAndDate(date, timeZone, language)}`
}

/** For the back office (English): "Sat 28 Nov 16:00-18:00". */
export function describeWindowForStaff(window: TimeWindow, timeZone: string): string {
  const from = new Date(window.from)
  const to = new Date(window.to)
  const day = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short' }).format(from)
  const toPart = to.getTime() > from.getTime() ? `-${clock(to, timeZone)}` : ''
  return `${day} ${clock(from, timeZone)}${toPart}`
}

export function isValidWindow(window: TimeWindow | undefined): window is TimeWindow {
  if (window === undefined) return false
  const from = Date.parse(window.from)
  const to = Date.parse(window.to)
  return Number.isFinite(from) && Number.isFinite(to) && to >= from
}
