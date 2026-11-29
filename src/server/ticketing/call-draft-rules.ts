import { localWallClock, type DraftedField, type TicketDraftFields, type TicketDraftInput, type TicketDraftResult, type TicketDrafter } from '@adapters/gemini/ticket-draft'
import { resolveLocalTime } from '@adapters/gemini/time'

/**
 * A drafter without a model: fixed word patterns for team, urgency and time. It serves two purposes. When
 * the model fails it builds the draft from the employee's last sentences, and in tests it is the
 * deterministic stand-in for the model. It reads German and English and nothing else.
 */

type Team = NonNullable<TicketDraftFields['team']>
type Priority = NonNullable<TicketDraftFields['priority']>

const TEAM_WORDS: readonly (readonly [Team, RegExp])[] = [
  ['maintenance', /(?<!\p{L})(?:maintenance|plumber|technician|electrician|repair team|handwerker(?:in)?|haustechnik(?:er(?:in)?)?|hausmeister(?:in)?|techniker(?:in)?|klempner(?:in)?|installateur(?:in)?|elektriker(?:in)?)(?!\p{L})/iu],
  ['cleaning', /(?<!\p{L})(?:cleaners?|cleaning(?: team| crew| service)?|housekeeping|reinigung(?:skraft|skräfte|steam|sdienst)?|putzteam)(?!\p{L})/iu],
  ['local_ops', /(?<!\p{L})(?:local (?:ops|team|operations)|on[- ]site team|team vor ort|lokale[sn]? team)(?!\p{L})/iu],
  ['finance', /(?<!\p{L})(?:finance|accounting|buchhaltung|finanzteam)(?!\p{L})/iu],
  ['guest_experience', /(?<!\p{L})(?:guest experience|gästebetreuung|gaestebetreuung)(?!\p{L})/iu],
  ['guest_comms', /(?<!\p{L})(?:guest communications?|gästekommunikation|gaestekommunikation)(?!\p{L})/iu],
  ['central_ops', /(?<!\p{L})(?:central (?:ops|operations)|zentrale|reservierungsteam)(?!\p{L})/iu],
]

const TITLES: Record<'de' | 'en', Record<Team, string>> = {
  de: { maintenance: 'Haustechnik beauftragen', cleaning: 'Reinigung organisieren', local_ops: 'Team vor Ort beauftragen', guest_comms: 'Gast informieren',
    guest_experience: 'Anliegen des Gastes klären', central_ops: 'Buchung prüfen', finance: 'Abrechnung prüfen' },
  en: { maintenance: 'Arrange maintenance', cleaning: 'Arrange cleaning', local_ops: 'Contact the local team', guest_comms: 'Update the guest',
    guest_experience: 'Follow up with the guest', central_ops: 'Review the reservation', finance: 'Review the billing' },
}

const NUMBER_WORDS: Record<string, number> = {
  ein: 1, eins: 1, zwei: 2, drei: 3, vier: 4, fünf: 5, fuenf: 5, sechs: 6, sieben: 7, acht: 8, neun: 9, zehn: 10, elf: 11, zwölf: 12, zwoelf: 12,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, noon: 12,
}
const NUMBER = `(?:\\d{1,2}|${Object.keys(NUMBER_WORDS).join('|')})`
const WEEKDAYS: readonly RegExp[] = [/sonntag|sunday/, /montag|monday/, /dienstag|tuesday/, /mittwoch|wednesday/, /donnerstag|thursday/, /freitag|friday/, /samstag|sonnabend|saturday/]
const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

const word = (pattern: string) => new RegExp(`(?<!\\p{L})(?:${pattern})(?!\\p{L})`, 'iu')
const number = (text: string | undefined) => (text === undefined ? undefined : /^\d+$/.test(text) ? Number(text) : NUMBER_WORDS[text.toLowerCase()])

function priorityIn(text: string): Priority | undefined {
  if (word('nicht (?:so )?dringend|keine eile|hat zeit|eilt nicht|not urgent|no rush|niedrige priorität|priorität niedrig|low priority|priority low').test(text)) return 'low'
  if (word('notfall|emergency|lebensgefahr|gefahr für').test(text)) return 'emergency'
  if (word('dringend|dringlich|eilt|eilig|sofort|umgehend|so schnell wie möglich|urgent|asap|right away|immediately|hohe priorität|priorität hoch|high priority|priority high').test(text)) return 'high'
  if (word('normale priorität|priorität normal|normal priority|priority normal').test(text)) return 'normal'
  return undefined
}

/** The team the text asks for. In "A statt B" and "nicht B, sondern A" the replaced team does not count. */
function teamIn(text: string): Team | undefined {
  const kept = text
    .replace(/(?<!\p{L})(?:statt|anstatt|anstelle von|instead of|rather than)\s+(?:(?:der|die|das|dem|den|the)\s+)?[\p{L}-]+(?:\s+(?:vor ort|team))?/giu, ' ')
    .replace(/(?<!\p{L})(?:nicht|not)\s+(?:(?:der|die|das|dem|den|the)\s+)?[\p{L}-]+(?=,?\s+(?:sondern|but)(?!\p{L}))/giu, ' ')
  let first: { team: Team; at: number } | undefined
  for (const [team, pattern] of TEAM_WORDS) {
    const at = kept.search(pattern)
    if (at >= 0 && (first === undefined || at < first.at)) first = { team, at }
  }
  return first?.team
}

/** The clock time the text names: "um neun", "8 Uhr", "14:30", "halb zehn", "at 9 am". */
function clockIn(text: string): { hour: number; minute: number } | undefined {
  const lower = text.toLowerCase()
  const half = new RegExp(`(?<!\\p{L})halb\\s+(${NUMBER})(?!\\p{L})`, 'u').exec(lower)
  // A dot separates hours and minutes only in front of "Uhr": "12.05" alone is a date or an amount.
  const digits = /(?<![\d.,])(\d{1,2}):(\d{2})(?![\d:])/.exec(lower) ?? /(?<![\d.,])(\d{1,2})\.(\d{2})\s*uhr(?!\p{L})/u.exec(lower)
  const spoken = new RegExp(`(?<![\\p{L}\\d.,:])(${NUMBER})\\s*(?:uhr|o'clock)(?!\\p{L})(?:\\s*(\\d{2})(?!\\d))?`, 'u').exec(lower)
  const meridiem = /(?<![\d.,:])(\d{1,2})\s*(am|pm|a\.m\.|p\.m\.)(?!\p{L})/u.exec(lower)
  // "um ein Angebot bitten" and "at one point" are not times, so the article-like words need "Uhr".
  const at = new RegExp(`(?<!\\p{L})(?:um|at|gegen)\\s+(?!(?:ein|one)(?!\\p{L}))(${NUMBER})(?![\\p{L}\\d]|[.,:]\\d)`, 'u').exec(lower)
  let hour: number | undefined
  let minute = 0
  if (half) {
    const next = number(half[1])
    if (next !== undefined) { hour = next - 1; minute = 30 }
  } else if (digits) {
    hour = Number(digits[1]); minute = Number(digits[2])
  } else if (spoken) {
    hour = number(spoken[1]); minute = spoken[2] === undefined ? 0 : Number(spoken[2])
  } else if (meridiem) {
    hour = Number(meridiem[1])
  } else if (at) {
    hour = number(at[1])
  }
  if (hour === undefined || hour < 0 || hour > 23 || minute > 59) return undefined
  const morning = word('früh|morgens|vormittags?|in the morning|nachts').test(lower) || meridiem?.[2]?.startsWith('a') === true
  const later = word('nachmittags?|abends?|afternoon|evening').test(lower) || meridiem?.[2]?.startsWith('p') === true
  // "um drei" at a service desk is the afternoon; nobody schedules a visit for three at night.
  if (hour < 12 && (later || (hour >= 1 && hour <= 6 && !morning))) hour += 12
  return { hour, minute }
}

/** How many days after today the text points to, if it names a day. */
function dayIn(text: string, todayWeekday: number): number | undefined {
  // "Guten Morgen" and "am Morgen" name a time of day, "heute Morgen" names today.
  const lower = text.toLowerCase().replace(/(?<!\p{L})(?:guten|am|good|this)\s+(?:morgen|morning)(?!\p{L})/gu, ' ')
  if (word('heute (?:morgen|früh)').test(lower)) return 0
  if (word('übermorgen|uebermorgen|day after tomorrow').test(lower)) return 2
  if (word('morgen|tomorrow').test(lower)) return 1
  if (word('heute|today|tonight').test(lower)) return 0
  const weekday = WEEKDAYS.findIndex((pattern) => word(pattern.source).test(lower))
  if (weekday < 0) return undefined
  return (weekday - todayWeekday + 7) % 7 || 7
}

/** The instant a spoken time denotes on the building's wall clock, or undefined if the text names none. */
export function spokenDue(text: string, now: Date, timeZone: string): string | undefined {
  let today: string
  try {
    today = localWallClock(now, timeZone)
  } catch {
    return undefined
  }
  const midnight = Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1, Number(today.slice(8, 10)))
  const day = dayIn(text, new Date(midnight).getUTCDay())
  const lower = text.toLowerCase()
  const clock = clockIn(text) ?? (day === undefined ? undefined
    : word('mittags?|noon').test(lower) ? { hour: 12, minute: 0 }
    : word('nachmittags?|afternoon').test(lower) ? { hour: 15, minute: 0 }
    : word('abends?|evening|tonight').test(lower) ? { hour: 18, minute: 0 }
    : word('früh|vormittags?|am morgen|heute morgen|morning').test(lower) ? { hour: 9, minute: 0 }
    : { hour: 18, minute: 0 })
  if (clock === undefined) return undefined
  const at = (days: number) => {
    const date = new Date(midnight + days * DAY_MS).toISOString().slice(0, 10)
    return resolveLocalTime(`${date}T${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}`, timeZone)
  }
  // A time without a day is today, or tomorrow once that time has passed.
  const due = day === undefined ? [at(0), at(1)].find((candidate) => candidate !== undefined && candidate.getTime() > now.getTime()) : at(day)
  return due === undefined || due.getTime() <= now.getTime() ? undefined : due.toISOString()
}

const NO_DUE = 'ohne (?:frist|termin|fälligkeit)|keine (?:frist|fälligkeit)|kein termin|frist (?:entfernen|löschen|raus)|no (?:deadline|due (?:date|time))|remove the (?:deadline|due (?:date|time))'
const NO_ACCESS = 'ohne (?:zugang|zutritt)|kein(?:en)? (?:zugang|zutritt)|no access|without access'
const ACCESS = 'mit (?:zugang|zutritt)|(?:zugang|zutritt) (?:nötig|erforderlich|notwendig)|braucht (?:zugang|zutritt)|needs? access|access (?:needed|required)'
const TITLE = /(?<!\p{L})(?:titel|title)\s*(?::|soll|should be|lautet|ist|is)?\s*:?\s*["„“]?([^"„“”.!?\n]{3,150})/iu

function revise(input: TicketDraftInput, instruction: string): TicketDraftResult {
  const fields: TicketDraftFields = {}
  const changed: DraftedField[] = []
  const set = <K extends DraftedField>(key: K, value: TicketDraftFields[K]) => {
    if (value !== undefined) fields[key] = value
    changed.push(key)
  }
  const title = TITLE.exec(instruction)?.[1]?.trim()
  if (title) set('title', title)
  const priority = priorityIn(instruction)
  if (priority) set('priority', priority)
  const team = title ? undefined : teamIn(instruction)
  if (team) set('team', team)
  if (word(NO_DUE).test(instruction)) set('dueBy', undefined)
  else {
    const due = spokenDue(instruction, input.now, input.timezone)
    if (due) set('dueBy', due)
  }
  if (word(NO_ACCESS).test(instruction)) set('needsAccess', false)
  else if (word(ACCESS).test(instruction)) set('needsAccess', true)
  return { fields, changed }
}

function fresh(input: TicketDraftInput): TicketDraftResult {
  const spoken = input.sentences.filter((sentence) => sentence.speaker === 'staff').map((sentence) => sentence.text.replace(/\s+/g, ' ').trim()).filter(Boolean)
  const source = [...spoken.slice(-3), ...(input.instruction ? [input.instruction.replace(/\s+/g, ' ').trim()] : [])]
  if (source.length === 0) return { fields: {} }
  const text = source.join(' ')
  // The newest sentence that names a team, a time or an urgency wins: a correction comes after the promise.
  const newest = <T>(read: (line: string) => T | undefined) => source.map(read).findLast((value) => value !== undefined)
  const team = newest(teamIn) ?? 'local_ops'
  const priority = newest(priorityIn) ?? 'normal'
  const dueBy = newest((line) => spokenDue(line, input.now, input.timezone))
  const onSite = team === 'maintenance' || team === 'cleaning'
  return {
    fields: {
      title: TITLES[input.language.toLowerCase().startsWith('de') ? 'de' : 'en'][team],
      brief: text.slice(0, 880),
      team,
      priority,
      scope: onSite ? 'unit' : 'reservation',
      needsAccess: onSite,
      ...(dueBy === undefined ? {} : { dueBy }),
    },
  }
}

/** Deterministic: the same input gives the same draft. Used as the fallback and as the drafter in tests. */
export function createRuleTicketDrafter(): TicketDrafter {
  return {
    async draft(input) {
      return input.current !== undefined && input.instruction !== undefined ? revise(input, input.instruction) : fresh(input)
    },
  }
}
