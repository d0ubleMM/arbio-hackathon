import { isoTime, type TimeWindow } from '@core/contracts'
import { NUMBER_WORDS } from './numbers'

/**
 * Resolves simple German and English time phrases of craftsmen ("komme morgen vormittag", "Donnerstag
 * 14 Uhr", "in 2 Stunden", "between 2 and 4 pm") against the local time and time zone of the building.
 * All patterns run against folded text (lower case, umlauts spelled out).
 */

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WORKDAY: [number, number] = [8, 18]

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
    // An unknown time zone is treated as UTC rather than failing the whole interpretation.
    formatter = null
  }
  formatters.set(timezone, formatter)
  return formatter
}

/**
 * Wall-clock time as "naive" milliseconds: the local date and time written as if it were UTC. All calendar
 * arithmetic happens on naive values; only the final result is converted to a real instant.
 */
function wallClock(utcMs: number, timezone: string): number {
  const formatter = formatterFor(timezone)
  if (formatter === null) return utcMs
  const parts = new Map(formatter.formatToParts(new Date(utcMs)).map(part => [part.type, Number(part.value)]))
  const read = (type: Intl.DateTimeFormatPartTypes) => parts.get(type) ?? 0
  return Date.UTC(read('year'), read('month') - 1, read('day'), read('hour') % 24, read('minute'), read('second'))
}

function naiveToUtc(naiveMs: number, timezone: string): number {
  const offsetAt = (utcMs: number) => wallClock(utcMs, timezone) - utcMs
  const firstGuess = naiveMs - offsetAt(naiveMs)
  return naiveMs - offsetAt(firstGuess)
}

/** Reads nowLocal ("2026-11-28T14:05", with or without seconds; an instant with Z or an offset also works). */
export function parseNowLocal(nowLocal: string, timezone: string): number | undefined {
  if (/(?:z|[+-]\d{2}:?\d{2})\s*$/i.test(nowLocal)) {
    const instant = Date.parse(nowLocal)
    return Number.isNaN(instant) ? undefined : wallClock(instant, timezone)
  }
  const match = /(\d{4})-(\d{2})-(\d{2})(?:[t ](\d{2}):(\d{2}))?/i.exec(nowLocal)
  if (match === null) return undefined
  const naive = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4] ?? 0), Number(match[5] ?? 0))
  return Number.isNaN(naive) ? undefined : naive
}

function startOfDay(naiveMs: number): number {
  return naiveMs - (naiveMs % DAY)
}

export interface ResolvedWindow {
  window: TimeWindow
  /** false when only a day was named ("morgen", "Donnerstag") and the window is the whole working day. */
  precise: boolean
}

// ---------------------------------------------------------------------------------------------------
// Relative phrases: "in 2 Stunden", "gleich", "on my way"
// ---------------------------------------------------------------------------------------------------

const AMOUNT = String.raw`(\d{1,3}|${[...NUMBER_WORDS.keys()].sort((a, b) => b.length - a.length).join('|')})`
const RELATIVE = new RegExp(
  String.raw`\bin\s+(?:ca\.?\s+|circa\s+|etwa\s+|about\s+|around\s+)?${AMOUNT}\s*(halben\s+)?(stunden?|std|hours?|hrs?|h|minuten?|mins?|minutes?|tagen?|days?)\b`,
)
const HALF_HOUR = /\bin (?:(?:einer|ner) )?halben stunde\b|\bin half an hour\b/
const HOUR_AND_HALF = /\bin (?:anderthalb|eineinhalb) stunden\b|\bin an hour and a half\b/
const IMMEDIATELY = /\b(gleich|sofort|bin unterwegs|auf dem weg|fahre (?:jetzt |gleich )?los|on my way|omw|right away|right now|leaving now|heading over|be right there)\b/

function amountOf(text: string): number {
  return NUMBER_WORDS.get(text) ?? Number.parseInt(text, 10)
}

interface NaiveWindow {
  from: number
  to: number
  precise: boolean
}

function relativeWindow(text: string, now: number): NaiveWindow | undefined {
  if (HALF_HOUR.test(text)) return { from: now + 30 * MINUTE, to: now + 60 * MINUTE, precise: true }
  if (HOUR_AND_HALF.test(text)) return { from: now + 90 * MINUTE, to: now + 150 * MINUTE, precise: true }
  const match = RELATIVE.exec(text)
  if (match !== null) {
    const amount = amountOf(match[1])
    const unit = match[3]
    if (unit.startsWith('tag') || unit.startsWith('day')) {
      const day = startOfDay(now) + amount * DAY
      return { from: day + WORKDAY[0] * HOUR, to: day + WORKDAY[1] * HOUR, precise: false }
    }
    if (unit.startsWith('min')) {
      const from = now + amount * MINUTE
      return { from, to: from + 30 * MINUTE, precise: true }
    }
    const from = now + (match[2] === undefined ? amount * HOUR : 30 * MINUTE)
    return { from, to: from + HOUR, precise: true }
  }
  if (IMMEDIATELY.test(text)) return { from: now, to: now + HOUR, precise: true }
  return undefined
}

// ---------------------------------------------------------------------------------------------------
// Days: "morgen", "Donnerstag", "30.11.", "3. Dezember"
// ---------------------------------------------------------------------------------------------------

const WEEKDAYS: [RegExp, number][] = [
  [/\b(sonntag|sunday)s?\b/, 0],
  [/\b(montag|monday)s?\b/, 1],
  [/\b(dienstag|tuesday)s?\b/, 2],
  [/\b(mittwoch|wednesday)s?\b/, 3],
  [/\b(donnerstag|thursday)s?\b/, 4],
  [/\b(freitag|friday)s?\b/, 5],
  [/\b(samstag|sonnabend|saturday)s?\b/, 6],
]
const NEXT_WEEK = /\b(naechste[nr]? woche|kommende[nr]? woche|next week)\b/
const DAY_AFTER_TOMORROW = /\b(uebermorgen|day after tomorrow)\b/
const THIS_MORNING = /\b(heute (?:morgen|frueh)|this morning)\b/
const TOMORROW = /(?<!\b(?:guten|am|heute|jeden|good|every)\s)\b(morgen|tomorrow)\b/
const TODAY = /\b(heute|today|tonight)\b/
const NUMERIC_DATE = /\b(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})?(?!\d)|\bam (\d{1,2})\.(\d{1,2})\b(?!\s*uhr)/
const ISO_DATE = /\b(\d{4})-(\d{2})-(\d{2})\b/
const MONTHS: [string, number][] = [
  ['januar', 1], ['january', 1], ['jan', 1], ['februar', 2], ['february', 2], ['feb', 2], ['maerz', 3], ['march', 3],
  ['april', 4], ['apr', 4], ['mai', 5], ['may', 5], ['juni', 6], ['june', 6], ['juli', 7], ['july', 7],
  ['august', 8], ['aug', 8], ['september', 9], ['sept', 9], ['sep', 9], ['oktober', 10], ['october', 10], ['okt', 10],
  ['oct', 10], ['november', 11], ['nov', 11], ['dezember', 12], ['december', 12], ['dez', 12], ['dec', 12],
]
const MONTH_NAMES = MONTHS.map(([name]) => name).join('|')
const DAY_THEN_MONTH = new RegExp(String.raw`\b(\d{1,2})\.?\s*(?:of\s+)?(${MONTH_NAMES})\b`)
const MONTH_THEN_DAY = new RegExp(String.raw`\b(${MONTH_NAMES})\s+(\d{1,2})(?:st|nd|rd|th)?\b`)

interface DayReference {
  /** Naive start of the day. */
  day: number
  /** The matched text, so that its digits are not read as a clock time. */
  matched: string
}

/** A date without a year lies in the future: this year, or next year if it has already passed. */
function calendarDay(now: number, month: number, day: number, year?: number): number | undefined {
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined
  const thisYear = new Date(now).getUTCFullYear()
  if (year !== undefined) return Date.UTC(year < 100 ? 2000 + year : year, month - 1, day)
  const candidate = Date.UTC(thisYear, month - 1, day)
  return candidate < startOfDay(now) ? Date.UTC(thisYear + 1, month - 1, day) : candidate
}

function explicitDate(text: string, now: number): DayReference | undefined {
  const iso = ISO_DATE.exec(text)
  if (iso !== null) return { day: Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])), matched: iso[0] }
  const numeric = NUMERIC_DATE.exec(text)
  if (numeric !== null) {
    const day = calendarDay(now, Number(numeric[2] ?? numeric[5]), Number(numeric[1] ?? numeric[4]), numeric[3] === undefined ? undefined : Number(numeric[3]))
    if (day !== undefined) return { day, matched: numeric[0] }
  }
  const dayFirst = DAY_THEN_MONTH.exec(text)
  const monthFirst = dayFirst === null ? MONTH_THEN_DAY.exec(text) : null
  const monthName = dayFirst?.[2] ?? monthFirst?.[1]
  const dayNumber = dayFirst?.[1] ?? monthFirst?.[2]
  const month = MONTHS.find(([name]) => name === monthName)?.[1]
  if (month === undefined || dayNumber === undefined) return undefined
  const day = calendarDay(now, month, Number(dayNumber))
  return day === undefined ? undefined : { day, matched: (dayFirst ?? monthFirst)?.[0] ?? '' }
}

function weekday(text: string, now: number): DayReference | undefined {
  const today = new Date(now).getUTCDay()
  for (const [pattern, target] of WEEKDAYS) {
    const match = pattern.exec(text)
    if (match === null) continue
    let offset = (target - today + 7) % 7
    if (NEXT_WEEK.test(text)) {
      const untilMonday = (8 - today) % 7 || 7
      offset = untilMonday + ((target + 6) % 7)
    }
    return { day: startOfDay(now) + offset * DAY, matched: match[0] }
  }
  return undefined
}

function dayReference(text: string, now: number): DayReference | undefined {
  const today = startOfDay(now)
  const explicit = explicitDate(text, now)
  if (explicit !== undefined) return explicit
  const afterTomorrow = DAY_AFTER_TOMORROW.exec(text)
  if (afterTomorrow !== null) return { day: today + 2 * DAY, matched: afterTomorrow[0] }
  const thisMorning = THIS_MORNING.exec(text)
  if (thisMorning !== null) return { day: today, matched: '' }
  const named = weekday(text, now)
  if (named !== undefined) return named
  const tomorrow = TOMORROW.exec(text)
  if (tomorrow !== null) return { day: today + DAY, matched: tomorrow[0] }
  const todayMatch = TODAY.exec(text)
  return todayMatch === null ? undefined : { day: today, matched: '' }
}

// ---------------------------------------------------------------------------------------------------
// Parts of the day and clock times
// ---------------------------------------------------------------------------------------------------

type PartName = 'early' | 'forenoon' | 'noon' | 'afternoon' | 'evening'

const PARTS: [RegExp, PartName, [number, number]][] = [
  [/\b(vormittags?|late morning)\b/, 'forenoon', [9, 12]],
  [/\b(nachmittags?|afternoon)\b/, 'afternoon', [13, 17]],
  [/\b(mittags?|noon|midday|lunchtime)\b/, 'noon', [12, 14]],
  [/\b(abends?|evening|tonight)\b/, 'evening', [17, 20]],
  [/\b(frueh|morgens|am morgen|heute morgen|early|morning|first thing)\b/, 'early', [8, 11]],
]

interface PartOfDay {
  name: PartName
  hours: [number, number]
}

function partOfDay(text: string): PartOfDay | undefined {
  for (const [pattern, name, hours] of PARTS) {
    if (pattern.test(text)) return { name, hours }
  }
  return undefined
}

type ClockMode = 'at' | 'from' | 'until' | 'range'

interface Clock {
  mode: ClockMode
  /** Minutes after midnight. */
  from: number
  to?: number
}

const TIME = String.raw`(\d{1,2})(?:[:.](\d{2}))?`
const NOT_A_TIME = String.raw`(?!\s*(?:stunden?|minuten?|tagen?|tage|wochen?|hours?|minutes?|days?|weeks?|euro|eur|€|mal|times|[.:]?\d))`
const RANGE = new RegExp(
  String.raw`\b(zwischen|between|von|from)?\s*${TIME}\s*(?:uhr|h)?\s*(am|pm)?\s*(?:-|–|bis|und|and|to|until|till)\s*(?:ca\.?\s*|circa\s*|etwa\s*|about\s*)?${TIME}\s*(uhr|h|am|pm)?${NOT_A_TIME}`,
)
const COLON_TIME = /\b(\d{1,2}):(\d{2})\s*(?:uhr|h)?\s*(am|pm)?\b/
const DOT_TIME = /\b(\d{1,2})\.(\d{2})\s*uhr\b/
const HOUR_TIME = /\b(\d{1,2})\s*(?:uhr|h)\b(?:\s*(\d{2})\b)?/
const MERIDIEM_TIME = /\b(\d{1,2})\s*(am|pm)\b/
const CUED_TIME = new RegExp(String.raw`\b(um|gegen|ab|at|around|by|after|from|bis|until|before|vor|nach|spaetestens)\s+(?:ca\.?\s+)?(\d{1,2})\b${NOT_A_TIME}`)
const FROM_CUE = /\b(ab|from|after|nach|fruehestens)\s*(?:ca\.?\s*)?$/
const UNTIL_CUE = /\b(bis|until|till|by|before|vor|spaetestens)\s*(?:ca\.?\s*)?$/

/** "um 2" means two in the afternoon for a craftsman unless the morning is named. */
function toMinutes(hour: number, minute: number, meridiem: string | undefined, part: PartOfDay | undefined): number | undefined {
  if (hour > 23 || minute > 59) return undefined
  let resolved = hour
  if (meridiem === 'pm' && hour < 12) resolved = hour + 12
  else if (meridiem === 'am' && hour === 12) resolved = 0
  else if (meridiem === undefined) {
    const morningNamed = part !== undefined && (part.name === 'early' || part.name === 'forenoon')
    if (hour >= 1 && hour <= 6 && !morningNamed) resolved = hour + 12
    else if (hour >= 7 && hour <= 11 && part !== undefined && (part.name === 'evening' || part.name === 'afternoon')) resolved = hour + 12
  }
  return resolved * 60 + minute
}

function modeBefore(text: string, index: number): ClockMode {
  const before = text.slice(0, index)
  if (FROM_CUE.test(before)) return 'from'
  if (UNTIL_CUE.test(before)) return 'until'
  return 'at'
}

function rangeClock(text: string, part: PartOfDay | undefined, english: boolean): Clock | undefined {
  const match = RANGE.exec(text)
  if (match === null) return undefined
  const [, cue, hour1, minute1, meridiem1, hour2, minute2, unit] = match
  const hasColon = minute1 !== undefined || minute2 !== undefined
  if (cue === undefined && unit === undefined && !hasColon) return undefined
  const trailing = unit === 'am' || unit === 'pm' ? unit : undefined
  if ((trailing === 'am' || meridiem1 === 'am') && !english) return undefined
  const from = toMinutes(Number(hour1), Number(minute1 ?? 0), meridiem1 ?? trailing, part)
  let to = toMinutes(Number(hour2), Number(minute2 ?? 0), trailing, part)
  if (from === undefined || to === undefined) return undefined
  if (to <= from && to + 12 * 60 < 24 * 60) to += 12 * 60
  return to > from ? { mode: 'range', from, to } : undefined
}

function singleClock(text: string, part: PartOfDay | undefined, english: boolean): Clock | undefined {
  const colon = COLON_TIME.exec(text)
  const dotted = colon === null ? DOT_TIME.exec(text) : null
  const hourOnly = colon === null && dotted === null ? HOUR_TIME.exec(text) : null
  const meridiem = colon === null && dotted === null && hourOnly === null ? MERIDIEM_TIME.exec(text) : null
  const found = colon ?? dotted ?? hourOnly
  if (found !== null) {
    const marker = colon !== null && (colon[3] === 'pm' || (colon[3] === 'am' && english)) ? colon[3] : undefined
    const minutes = toMinutes(Number(found[1]), Number(found[2] ?? 0), marker, part)
    return minutes === undefined ? undefined : { mode: modeBefore(text, found.index), from: minutes }
  }
  if (meridiem !== null && (meridiem[2] === 'pm' || english)) {
    const minutes = toMinutes(Number(meridiem[1]), 0, meridiem[2], part)
    return minutes === undefined ? undefined : { mode: modeBefore(text, meridiem.index), from: minutes }
  }
  const cued = CUED_TIME.exec(text)
  if (cued === null) return undefined
  const minutes = toMinutes(Number(cued[2]), 0, undefined, part)
  return minutes === undefined ? undefined : { mode: modeBefore(text, cued.index + cued[1].length + 1), from: minutes }
}

// ---------------------------------------------------------------------------------------------------

function clockWindow(clock: Clock, day: number, now: number): NaiveWindow {
  const from = day + clock.from * MINUTE
  switch (clock.mode) {
    case 'range':
      return { from, to: day + (clock.to ?? clock.from + 60) * MINUTE, precise: true }
    case 'from':
      return { from, to: Math.max(from + 2 * HOUR, day + WORKDAY[1] * HOUR), precise: true }
    case 'until': {
      const earliest = Math.max(day + WORKDAY[0] * HOUR, startOfDay(now) === day ? now : 0)
      return { from: earliest < from ? earliest : from - HOUR, to: from, precise: true }
    }
    default:
      return { from, to: from + HOUR, precise: true }
  }
}

function resolveNaive(text: string, now: number, english: boolean): NaiveWindow | undefined {
  const relative = relativeWindow(text, now)
  if (relative !== undefined) return relative
  const reference = dayReference(text, now)
  const rest = reference === undefined || reference.matched.length === 0 ? text : text.replace(reference.matched, ' ')
  const part = partOfDay(text)
  const clock = rangeClock(rest, part, english) ?? singleClock(rest, part, english)
  const today = startOfDay(now)
  if (clock !== undefined) {
    // Without a day the next occurrence of that time is meant.
    const day = reference?.day ?? (today + clock.from * MINUTE > now ? today : today + DAY)
    return clockWindow(clock, day, now)
  }
  if (part !== undefined) {
    const day = reference?.day ?? (today + part.hours[1] * HOUR > now ? today : today + DAY)
    return { from: day + part.hours[0] * HOUR, to: day + part.hours[1] * HOUR, precise: true }
  }
  if (reference === undefined) return undefined
  const from = reference.day + WORKDAY[0] * HOUR
  const to = reference.day + WORKDAY[1] * HOUR
  if (reference.day !== today || now <= from) return { from, to, precise: false }
  return now < to - HOUR ? { from: now, to, precise: false } : { from: now, to: now + 2 * HOUR, precise: false }
}

/**
 * The time window a folded phrase names, as UTC instants, or undefined if it names none.
 * english switches on "am" as a meridiem ("at 9 am"), which in German is a preposition.
 */
export function resolveTimeWindow(foldedText: string, nowLocal: string, timezone: string, english: boolean, preserveArrivalTime = false): ResolvedWindow | undefined {
  const now = parseNowLocal(nowLocal, timezone)
  if (now === undefined) return undefined
  const naive = resolveNaive(foldedText, now, english)
  if (naive === undefined || naive.to <= naive.from) return undefined
  const from = naiveToUtc(naive.from, timezone)
  const hasRange = preserveArrivalTime && rangeClock(foldedText, partOfDay(foldedText), english) !== undefined
  const to = preserveArrivalTime && !hasRange ? from : naiveToUtc(naive.to, timezone)
  return { window: { from: isoTime(new Date(from)), to: isoTime(new Date(to)) }, precise: naive.precise }
}
