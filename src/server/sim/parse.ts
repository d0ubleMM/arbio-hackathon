import type { DeviceEventKind, JobUpdated, Reservation } from '@core/contracts'

/**
 * Small German and English patterns for the replayed day's free text. The text is the pack's (untrusted)
 * sentence; every pattern only picks a value from a closed set or a bounded number, never copies instructions.
 */

// ---------------------------------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------------------------------

const BATTERY = /(battery|batterie|akku)/i
const CRITICAL = /(critical|kritisch|empty|leer|almost dead|fast leer)/i
const LOW = /(\blow\b|schwach|niedrig)/i
const UNREACHABLE = /(not reachable|unreachable|nicht erreichbar|keine verbindung|no connection)/i
const REJECTED = /(code rejected|wrong code|invalid code|falscher code|code abgelehnt|code ung(ü|ue)ltig)/i
const OPENED = /(opened|unlocked|ge(ö|oe)ffnet|entsperrt|aufgesperrt)/i
const PERSONAL_CODE = /(personal code|own code|pers(ö|oe)nliche[nm]? code|eigene[nm]? code)/i
const OFFLINE = /\boffline\b/i
const ONLINE = /(\bonline\b|wieder erreichbar|reachable again)/i

export interface ParsedDeviceText {
  kind: DeviceEventKind
  batteryLevel?: number
  /** The text says a guest's personal code was used. */
  personalCode: boolean
}

function percentIn(text: string): number | undefined {
  const match = /(\d{1,3})\s?(%|prozent|percent)/i.exec(text)
  if (match?.[1] === undefined) return undefined
  const value = Number(match[1])
  return value >= 0 && value <= 100 ? value : undefined
}

export function parseDeviceText(text: string): ParsedDeviceText {
  const personalCode = PERSONAL_CODE.test(text)
  if (BATTERY.test(text) && CRITICAL.test(text)) return withLevel('battery_critical', text, personalCode)
  if (BATTERY.test(text) && LOW.test(text)) return withLevel('battery_low', text, personalCode)
  if (UNREACHABLE.test(text)) return { kind: 'unreachable', personalCode }
  if (REJECTED.test(text)) return { kind: 'code_rejected', personalCode }
  if (OPENED.test(text)) return { kind: 'unlocked', personalCode }
  if (OFFLINE.test(text)) return { kind: 'offline', personalCode }
  if (ONLINE.test(text)) return { kind: 'online', personalCode }
  return { kind: 'other', personalCode }
}

function withLevel(kind: DeviceEventKind, text: string, personalCode: boolean): ParsedDeviceText {
  const batteryLevel = percentIn(text)
  return batteryLevel === undefined ? { kind, personalCode } : { kind, batteryLevel, personalCode }
}

// ---------------------------------------------------------------------------------------------------
// Cleaning jobs
// ---------------------------------------------------------------------------------------------------

const FINISHED = /(finished|\bdone\b|completed|fertig|erledigt|abgeschlossen)/i
const STARTED = /(arriv|starts?\b|started|begins?\b|kommt an|ist da|angekommen|beginnt|f(ä|ae)ngt an)/i

export function parseJobChange(text: string): JobUpdated['change'] {
  if (FINISHED.test(text)) return 'finished'
  if (STARTED.test(text)) return 'started'
  return 'note_added'
}

// ---------------------------------------------------------------------------------------------------
// New bookings
// ---------------------------------------------------------------------------------------------------

const MONTHS: readonly (readonly string[])[] = [
  ['january', 'jan', 'januar', 'jänner', 'jaenner'],
  ['february', 'feb', 'februar'],
  ['march', 'mar', 'märz', 'maerz', 'marz'],
  ['april', 'apr'],
  ['may', 'mai'],
  ['june', 'jun', 'juni'],
  ['july', 'jul', 'juli'],
  ['august', 'aug'],
  ['september', 'sep', 'sept'],
  ['october', 'oct', 'oktober', 'okt'],
  ['november', 'nov'],
  ['december', 'dec', 'dezember', 'dez'],
]

function monthOf(word: string): number | undefined {
  const key = word.toLowerCase().replace(/\.$/, '')
  const index = MONTHS.findIndex((names) => names.includes(key))
  return index === -1 ? undefined : index + 1
}

export interface DayOfYear {
  day: number
  /** 1..12 */
  month: number
}

/** Dates like "29 November", "2. Dezember" or "29.11." in the order they appear. */
export function datesIn(text: string): DayOfYear[] {
  const found: { index: number; date: DayOfYear }[] = []
  for (const match of text.matchAll(/(\d{1,2})\.?\s+([A-Za-zÄÖÜäöü]{3,10}\.?)/g)) {
    const month = match[2] === undefined ? undefined : monthOf(match[2])
    const day = Number(match[1])
    if (month !== undefined && day >= 1 && day <= 31) found.push({ index: match.index, date: { day, month } })
  }
  for (const match of text.matchAll(/\b(\d{1,2})\.(\d{1,2})\.(\d{2,4})?/g)) {
    const day = Number(match[1])
    const month = Number(match[2])
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) found.push({ index: match.index, date: { day, month } })
  }
  return found.sort((left, right) => left.index - right.index).map((entry) => entry.date)
}

const GUESTS = /(\d{1,2})\s*(guests?|g(ä|ae)ste|personen|persons|people|adults|erwachsene)/i

export function guestCountIn(text: string): number | undefined {
  const match = GUESTS.exec(text)
  if (match?.[1] === undefined) return undefined
  const count = Number(match[1])
  return count >= 1 && count <= 30 ? count : undefined
}

const CHANNELS: readonly [RegExp, Reservation['channel']][] = [
  [/airbnb/i, 'airbnb'],
  [/expedia/i, 'expedia'],
  [/vrbo/i, 'vrbo'],
  // "booking" alone is just a booking; the channel is Booking.com.
  [/booking\s?\.?\s?com/i, 'booking'],
  [/\b(direct|direkt)/i, 'direct'],
]

export function channelIn(text: string): Reservation['channel'] {
  return CHANNELS.find(([pattern]) => pattern.test(text))?.[1] ?? 'other'
}

/**
 * The calendar date of a day in a booking text, in the year that puts it nearest after the reference
 * (a booking made in late November "for 2 January" means next year).
 */
export function resolveYear(date: DayOfYear, reference: Date): { year: number; month: number; day: number } {
  const referenceYear = reference.getUTCFullYear()
  const sameYear = Date.UTC(referenceYear, date.month - 1, date.day)
  const halfYearMs = 183 * 24 * 3_600_000
  const year = sameYear < reference.getTime() - halfYearMs ? referenceYear + 1 : referenceYear
  return { year, month: date.month, day: date.day }
}

// ---------------------------------------------------------------------------------------------------
// Observation hygiene
// ---------------------------------------------------------------------------------------------------

const PHONE = /\+\d[\d\s/().-]{6,}\d/g
const LOCAL_PHONE = /\b0\d{2,4}[\s/-]?\d{5,}\b/g
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/g
const LABELLED_CODE = /(code|pin|passcode|codice|código)(\s*(is|ist|lautet|:|=|-))?\s*#?\d{3,8}#?/gi
const LABELLED_PASSWORD = /(password|passwort|kennwort|wifi key|wlan-?schl(ü|ue)ssel)(\s*(is|ist|lautet|:|=|-))?\s*["'„“]?[^\s"'“”]{4,}["'“”]?/gi
const PINPAD_CODE = /(^|[\s(])#?\d{3,8}#(?=$|[\s.,!?)])/g

/** Removes phone numbers, e-mail addresses and anything that looks like an access code from a text. */
export function scrubText(text: string): string {
  return text
    .replace(EMAIL, '[email]')
    .replace(PHONE, '[number]')
    .replace(LOCAL_PHONE, '[number]')
    .replace(LABELLED_PASSWORD, (_match, word: string) => `${word} [hidden]`)
    .replace(LABELLED_CODE, (_match, word: string) => `${word} [hidden]`)
    .replace(PINPAD_CODE, (_match, lead: string) => `${lead}[hidden]`)
}
