import { instantToLocal, localToInstant, zoneOffsetMinutes } from '../../../data/arbio/time'
import { NUMBER_WORDS } from '../../adapters/mock/numbers'
import { fold } from '../../adapters/mock/text'
import { isoTime } from '../../core/contracts/ids'
import type { TimeWindow } from '../../core/contracts/common'

const minute = 60_000
const day = 24 * 60 * minute
const calendar = /\b(?:today|tomorrow|heute|morgen|\d{4}-\d{2}-\d{2})\b/g
const clock = /(?<![\w:.])(\d{1,2})(?:[:.](\d{2}))?\s*(am\b|pm\b|uhr\b)?(?![\w:\d])/g
const corrections = /\b(?:actually|correction|i meant|instead|korrektur|stattdessen|ich meinte|doch erst|doch nicht|won't work|doesn't work|nein[, ]|sorry[, ])/i
// Article forms in the shared number lexicon are quantities only next to a unit.
const hours = new Map([...NUMBER_WORDS].filter(([word]) => !/^(?:a|an|ein|eine|einer|einem|einen)$/.test(word)))
for (const [offset, name] of ['dreizehn', 'vierzehn', 'fuenfzehn', 'sechzehn', 'siebzehn', 'achtzehn',
  'neunzehn', 'zwanzig', 'einundzwanzig', 'zweiundzwanzig', 'dreiundzwanzig'].entries()) hours.set(name, 13 + offset)
const hourWord = new RegExp('\\b(' + [...hours.keys()].join('|') + ')\\b', 'g')
const normalize = (text: string) => fold(text).replace(/[’‘]/g, "'").replace(/\b([ap])\.\s*m\./g, '$1m')
  .replace(hourWord, word => String(hours.get(word)))

function localDay(label: string, at: Date | string, zone: string) {
  if (/^\d{4}-/.test(label)) {
    const date = new Date(label + 'T12:00:00Z')
    return Number.isFinite(+date) && date.toISOString().slice(0, 10) === label ? label : undefined
  }
  const today = instantToLocal(at, zone).date
  if (label === 'today' || label === 'heute') return today
  return new Date(Date.parse(today + 'T12:00:00Z') + day).toISOString().slice(0, 10)
}

function wallTime(rawHour: string, rawMinutes?: string, suffix?: string) {
  let hour = Number(rawHour)
  const mins = Number(rawMinutes ?? 0)
  if (mins > 59 || hour > 23) return
  if (suffix === 'pm' || suffix === 'am') {
    if (hour < 1 || hour > 12) return
    hour = hour % 12 + (suffix === 'pm' ? 12 : 0)
  }
  return String(hour).padStart(2, '0') + ':' + String(mins).padStart(2, '0')
}

// The pack deliberately normalizes nonexistent wall times. A guest-facing booking must instead ask
// for clarification if clocks skip this time or two instants have the same wall-clock label.
function unambiguousInstant(date: string, time: string, zone: string) {
  const instant = localToInstant(date, time, zone)
  const local = instantToLocal(instant, zone)
  if (local.date !== date || local.time !== time) return
  const shift = Math.abs(zoneOffsetMinutes(zone, new Date(+instant - day)) - zoneOffsetMinutes(zone, new Date(+instant + day))) * minute
  if (shift && [-shift, shift].some(offset => {
    const other = instantToLocal(new Date(+instant + offset), zone)
    return other.date === date && other.time === time
  })) return
  return instant
}

const unsupportedDate = /\b(?:montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|monday|tuesday|wednesday|thursday|friday|saturday|sunday|naechste\w*|next|tonight|yesterday|gestern|in \d+ (?:tagen?|days?))\b/
const unsafeOffer = /\b(?:not|cannot|can't|couldn't|nicht|kein\w*|statt|except|ausser|falls|wenn|unless|if|zuschlag\w*|kosten\w*|surcharge|fee|eur|euro|dollars?|am morgen|heute morgen|guten morgen|day after tomorrow|uebermorgen)\b|[€$£]/

// The simulator models each spoken start as a 30-minute appointment. External partners supply both endpoints.
export function extractVisitOptions(text: string, at: Date | string, zone: string): TimeWindow[] {
  const normalized = normalize(text)
  if (unsafeOffer.test(normalized) || unsupportedDate.test(normalized)) return []
  const parts = normalized.split(/\s*[,;]?\s+\b(?:oder|or)\b\s+/)
  if (parts.length !== 2) return []
  const parsed = parts.map(part => ({
    days: [...part.matchAll(calendar)].map(m => m[0]),
    times: [...part.replace(calendar, ' ').matchAll(clock)],
  }))
  if (parsed.some(p => p.days.length > 1 || p.times.length !== 1)) return []
  const [first, second] = parsed
  const label = first.days[0] ?? second.days[0]
  if (!label) return []
  try {
    const result: TimeWindow[] = []
    for (const entry of parsed) {
      const match = entry.times[0]
      // Only a trailing shared meridiem can complete an earlier bare EN time ("2 or 5 pm").
      const suffix = entry === first && Number(match[1]) <= 12 ? second.times[0][3] : undefined
      if (/\b(?:today|tomorrow|or)\b/.test(normalized) && Number(match[1]) <= 12 && !match[3] && !suffix && !match[2]) return []
      const time = wallTime(match[1], match[2], match[3] ?? suffix)
      const date = localDay(entry.days[0] ?? label, at, zone)
      const instant = date && time ? unambiguousInstant(date, time, zone) : undefined
      if (!instant || +instant <= +new Date(at)) return []
      result.push({ from: isoTime(instant), to: isoTime(new Date(+instant + 30 * minute)) })
    }
    return result[0].from === result[1].from ? [] : result
  } catch { return [] }
}

type Availability = { time: string; inclusive: boolean }
type Turn = { from: string; text: string; at: string | Date; historical?: boolean }
const presence = /\b(?:da|zu hause|zuhause|in (?:der|meiner) wohnung|anwesend|verfuegbar|available|free|home|back|in (?:the|my) apartment)\b/
const uncertainty = /\b(?:nicht|not|never|nie|vielleicht|eventuell|maybe|possibly|unsure|ausser|except|if|wenn|nur bis|until|weg|away|telefonisch|phone|online)\b/
const boundary = /\b(ab|nach|from|after)\s+(\d{1,2})(?:[:.](\d{2}))?\s*(am\b|pm\b|uhr\b)?(?![\w:\d])/g

export function guestAvailability(transcript: readonly Turn[], zone: string) {
  const rules = new Map<string, Availability>()
  let previousDate: string | undefined
  try {
    for (const turn of transcript) {
      if (turn.from !== 'guest' || turn.historical) continue
      const text = normalize(turn.text)
      const labels = [...text.matchAll(calendar)]
      const correction = corrections.test(text)
      const date = labels.length === 1 ? localDay(labels[0][0], turn.at, zone) : correction ? previousDate : undefined
      if (!date) continue
      const short = /^(?:morgen|heute|tomorrow|today)\s+(?:erst |only )?(?:ab|nach|from|after)\s/.test(text)
      const bound = [...text.matchAll(boundary)]
      const firstPerson = /\b(?:ich|wir|i|we)\b/.test(text)
      if (!(firstPerson && presence.test(text)) && !short && !correction) continue
      rules.delete(date)
      previousDate = date
      if (labels.length > 1 || uncertainty.test(text) || !bound.length) continue
      if (!correction && (bound.length > 1 || [...text.replace(calendar, '').matchAll(clock)].length !== 1)) continue
      const m = bound[bound.length - 1]
      if (/\b(?:tomorrow|today|after|from)\b/.test(text) && Number(m[2]) <= 12 && !m[4] && !m[3]) continue
      const time = wallTime(m[2], m[3], m[4])
      if (time) rules.set(date, { time, inclusive: m[1] === 'ab' || m[1] === 'from' })
    }
    return rules
  } catch { return new Map<string, Availability>() }
}

export function matchGuestAvailability(transcript: readonly Turn[], windows: readonly TimeWindow[], zone: string):
  { recommended?: number; conflict: number[] } {
  const rules = guestAvailability(transcript,zone)
  try {
    const conflict: number[] = []
    const matches: number[] = []
    windows.forEach((window, i) => {
      const local = instantToLocal(window.from, zone)
      const rule = rules.get(local.date)
      if (rule) {
        if (local.time > rule.time || rule.inclusive && local.time === rule.time) matches.push(i)
        else conflict.push(i)
      }
    })
    return matches.length === 1 ? { recommended: matches[0], conflict } : { conflict }
  } catch { return { conflict: [] } }
}
