import type { WeeklyHours } from '@core/contracts'
import type { Weekday } from './time'

/**
 * Reads the free-text availability of people.json ("Mon to Fri 07:30 to 16:30, Sat 08:00 to 12:00",
 * "Every day except Wed", "Thu to Mon") into weekly working hours.
 *
 * These are heuristics over text written by people. The original text is always kept next to the result,
 * and everything the parser assumed or could not read is reported, so that nobody mistakes the hours for
 * data the pack states.
 *
 * The rules, in the order in which they are applied:
 *  1. The text is cut into clauses at commas, semicolons and at full stops that end a sentence (a full
 *     stop followed by a capital letter or a digit, so that "Sat 28.11. and Sun 29.11." stays whole).
 *  2. In a clause, days are read from: "every day" / "daily", "every day except X (and Y)", "weekdays"
 *     (Mon to Fri), "weekend(s)" (Sat and Sun), a range "X to Y" (it may wrap around the week: "Thu to Mon"
 *     is Thu, Fri, Sat, Sun, Mon), and single day names (also joined by "and").
 *  3. Times are read from ranges "HH:mm to HH:mm" (also "-" or "until"). A lone time is not a range.
 *  4. A clause with times but no days and a neighbouring clause with days but no times are one statement
 *     ("Night phone 23:00 to 07:00, Fri to Sun").
 *  5. A clause about emergency or on-call service ("emergency", "on call", "night phone") is not regular
 *     working time: it is listed under onCall and adds no hours.
 *  6. A clause that says when somebody is not there ("not reachable on weekends") adds no hours and is
 *     listed under unparsed.
 *  7. Days without times get the hours of the fallback for that weekday (for a cleaner: the hours of the
 *     cleaning partner), or DEFAULT_WORKING_DAY where the fallback has none. assumedTimes is then true.
 *  8. Times without any days in the whole text apply to every day (noted under assumptions).
 *  9. A range that ends at or before its start runs past midnight and is split into two slots, because a
 *     slot of the contract must start before it ends.
 */

export interface DaySlot {
  /** "HH:mm" */
  from: string
  /** "HH:mm" */
  to: string
}

export interface ParsedAvailability {
  /** The text as written in people.json; empty if the person has none. */
  text: string
  /** Regular working hours per weekday (0 = Sunday). A weekday without hours is absent. */
  hours: WeeklyHours
  /** True if at least one day was named without times and its hours come from the fallback or the default. */
  assumedTimes: boolean
  /** What the parser assumed, in plain words. */
  assumptions: string[]
  /** Clauses about emergency or on-call service. Not part of hours. */
  onCall: string[]
  /** Clauses the parser could not turn into hours. */
  unparsed: string[]
}

/** Used for a day that is named without times when no fallback hours exist. An assumption, not pack data. */
export const DEFAULT_WORKING_DAY: Readonly<DaySlot> = { from: '08:00', to: '17:00' }

const ALL_DAYS: readonly Weekday[] = [1, 2, 3, 4, 5, 6, 0]
const DAY_LABELS: Readonly<Record<Weekday, string>> = { 0: 'Sun', 1: 'Mon', 2: 'Tue', 3: 'Wed', 4: 'Thu', 5: 'Fri', 6: 'Sat' }

const DAY_NAMES: Readonly<Record<string, Weekday>> = {
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
  sun: 0,
  sunday: 0,
}

const DAY = '(mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)'
const EVERY_DAY_EXCEPT = new RegExp(`\\b(?:every ?day|daily|each day)\\s+except\\s+${DAY}(?:\\s+and\\s+${DAY})?\\b`, 'i')
const EVERY_DAY = /\b(?:every ?day|daily|each day)\b/i
const WEEKDAYS = /\bweekdays\b/i
const WEEKEND = /\bweekends?\b/i
const DAY_RANGE = new RegExp(`\\b${DAY}\\s*(?:to|-|–|until)\\s*${DAY}\\b`, 'i')
const SINGLE_DAY = new RegExp(`\\b${DAY}\\b`, 'gi')
const TIME_RANGE = /\b([01]?\d|2[0-3]):([0-5]\d)\s*(?:to|-|–|until)\s*([01]?\d|2[0-3]):([0-5]\d)\b/gi
const ON_CALL = /\b(?:emergenc(?:y|ies)|on[ -]call|night phone)\b/i
const NEGATION = /\b(?:not|never|closed|unavailable)\b/i

function dayOf(name: string | undefined): Weekday | undefined {
  return name === undefined ? undefined : DAY_NAMES[name.toLowerCase()]
}

/** The days from one weekday to another, both included, going forward through the week. */
function dayRange(from: Weekday, to: Weekday): Weekday[] {
  const days: Weekday[] = []
  let day = from
  for (let count = 0; count < 7; count++) {
    days.push(day)
    if (day === to) break
    day = ((day + 1) % 7) as Weekday
  }
  return days
}

function readDays(clause: string): Weekday[] | undefined {
  const except = EVERY_DAY_EXCEPT.exec(clause)
  if (except !== null) {
    const excluded = new Set([dayOf(except[1]), dayOf(except[2])])
    return ALL_DAYS.filter((day) => !excluded.has(day))
  }
  if (EVERY_DAY.test(clause)) return [...ALL_DAYS]
  const days = new Set<Weekday>()
  let rest = clause
  if (WEEKDAYS.test(rest)) {
    for (const day of dayRange(1, 5)) days.add(day)
    rest = rest.replace(WEEKDAYS, ' ')
  }
  if (WEEKEND.test(rest)) {
    days.add(6)
    days.add(0)
    rest = rest.replace(WEEKEND, ' ')
  }
  const range = DAY_RANGE.exec(rest)
  if (range !== null) {
    const from = dayOf(range[1])
    const to = dayOf(range[2])
    if (from !== undefined && to !== undefined) for (const day of dayRange(from, to)) days.add(day)
    rest = rest.replace(DAY_RANGE, ' ')
  }
  for (const match of rest.matchAll(SINGLE_DAY)) {
    const day = dayOf(match[1])
    if (day !== undefined) days.add(day)
  }
  return days.size === 0 ? undefined : ALL_DAYS.filter((day) => days.has(day))
}

function two(value: string | undefined): string {
  return (value ?? '0').padStart(2, '0')
}

function readTimes(clause: string): DaySlot[] {
  const slots: DaySlot[] = []
  for (const match of clause.matchAll(TIME_RANGE)) {
    slots.push({ from: `${two(match[1])}:${two(match[2])}`, to: `${two(match[3])}:${two(match[4])}` })
  }
  return slots
}

interface Clause {
  text: string
  days?: Weekday[]
  times: DaySlot[]
  onCall: boolean
  negated: boolean
}

function splitClauses(text: string): Clause[] {
  return text
    .split(/[,;]|\.(?=\s+[A-Z0-9])|\.\s*$/)
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((part) => {
      const clause: Clause = { text: part, times: readTimes(part), onCall: ON_CALL.test(part), negated: NEGATION.test(part) }
      const days = readDays(part)
      if (days !== undefined) clause.days = days
      return clause
    })
}

/** Rule 4: "23:00 to 07:00" next to "Fri to Sun" is one statement. */
function joinSplitStatements(clauses: Clause[]): Clause[] {
  const out: Clause[] = []
  for (let index = 0; index < clauses.length; index++) {
    const clause = clauses[index]
    if (clause === undefined) continue
    const next = clauses[index + 1]
    const timesOnly = (candidate: Clause): boolean => candidate.times.length > 0 && candidate.days === undefined
    const daysOnly = (candidate: Clause): boolean => candidate.times.length === 0 && candidate.days !== undefined && !candidate.negated
    if (next !== undefined && ((timesOnly(clause) && daysOnly(next)) || (daysOnly(clause) && timesOnly(next)))) {
      const joined: Clause = {
        text: `${clause.text}, ${next.text}`,
        times: [...clause.times, ...next.times],
        onCall: clause.onCall || next.onCall,
        negated: clause.negated || next.negated,
      }
      const days = clause.days ?? next.days
      if (days !== undefined) joined.days = days
      out.push(joined)
      index++
    } else {
      out.push(clause)
    }
  }
  return out
}

function addSlot(hours: Map<Weekday, DaySlot[]>, day: Weekday, slot: DaySlot): void {
  const slots = hours.get(day) ?? []
  if (!slots.some((existing) => existing.from === slot.from && existing.to === slot.to)) slots.push({ ...slot })
  hours.set(day, slots)
}

/** Rule 9: a slot must start before it ends; a range past midnight becomes two slots. */
function addRange(hours: Map<Weekday, DaySlot[]>, day: Weekday, slot: DaySlot, assumptions: Set<string>): void {
  if (slot.from < slot.to) {
    addSlot(hours, day, slot)
    return
  }
  assumptions.add(`${slot.from} to ${slot.to} runs past midnight and was split at 00:00`)
  if (slot.from < '23:59') addSlot(hours, day, { from: slot.from, to: '23:59' })
  if (slot.to > '00:00') addSlot(hours, ((day + 1) % 7) as Weekday, { from: '00:00', to: slot.to })
}

function describeDays(days: readonly Weekday[]): string {
  return days.map((day) => DAY_LABELS[day]).join(', ')
}

/**
 * Parses an availability text. fallback supplies the hours for days that are named without times; pass
 * the hours of the cleaning partner when parsing one of its cleaners.
 */
export function parseAvailability(text: string | undefined, fallback: WeeklyHours = {}): ParsedAvailability {
  const original = text ?? ''
  const hours = new Map<Weekday, DaySlot[]>()
  const assumptions = new Set<string>()
  const onCall: string[] = []
  const unparsed: string[] = []
  let assumedTimes = false

  const clauses = joinSplitStatements(splitClauses(original))
  const anyDays = clauses.some((clause) => clause.days !== undefined && !clause.onCall && !clause.negated)

  for (const clause of clauses) {
    if (clause.onCall) {
      onCall.push(clause.text)
      continue
    }
    if (clause.negated || (clause.days === undefined && clause.times.length === 0)) {
      unparsed.push(clause.text)
      continue
    }
    if (clause.days === undefined) {
      if (anyDays) {
        // Times that belong to no day while other clauses name days: unclear what they refer to.
        unparsed.push(clause.text)
        continue
      }
      assumptions.add(`"${clause.text}" names no days: applied to every day`)
      for (const day of ALL_DAYS) for (const slot of clause.times) addRange(hours, day, slot, assumptions)
      continue
    }
    if (clause.times.length > 0) {
      for (const day of clause.days) for (const slot of clause.times) addRange(hours, day, slot, assumptions)
      continue
    }
    assumedTimes = true
    const fromFallback: Weekday[] = []
    const fromDefault: Weekday[] = []
    for (const day of clause.days) {
      const slots = fallback[day]
      if (slots !== undefined && slots.length > 0) {
        fromFallback.push(day)
        for (const slot of slots) addSlot(hours, day, slot)
      } else {
        fromDefault.push(day)
        addSlot(hours, day, DEFAULT_WORKING_DAY)
      }
    }
    if (fromFallback.length > 0) assumptions.add(`no times given for ${describeDays(fromFallback)}: taken from the fallback hours`)
    if (fromDefault.length > 0) assumptions.add(`no times given for ${describeDays(fromDefault)}: assumed ${DEFAULT_WORKING_DAY.from} to ${DEFAULT_WORKING_DAY.to}`)
  }

  const result: WeeklyHours = {}
  for (const day of [0, 1, 2, 3, 4, 5, 6] as const) {
    const slots = hours.get(day)
    if (slots !== undefined && slots.length > 0) result[day] = [...slots].sort((left, right) => (left.from < right.from ? -1 : left.from > right.from ? 1 : 0))
  }
  return { text: original, hours: result, assumedTimes, assumptions: [...assumptions], onCall, unparsed }
}
