import type { Money, TimeWindow } from '@core/contracts'
import { findMoney } from './numbers'
import { fold } from './text'
import { resolveTimeWindow } from './time'

/**
 * Offers with a time and a price, as craftsmen and partners make them: "today at 16:00 with the weekend
 * surcharge (180 EUR call out), or Monday at 08:00 at the normal rate". Each alternative is read on its own.
 */

export interface Offer {
  window?: TimeWindow
  cost?: Money
  /** Canned English note, never the sender's own words. */
  note?: string
}

const ALTERNATIVE = /,?\s+(?:oder|or|alternativ|alternatively|otherwise|sonst)\s+|;\s*/

const NOTES: [RegExp, string][] = [
  [/\b(wochenendzuschlag|wochenend|weekend surcharge|weekend rate|surcharge|zuschlag|notdienst|emergency rate|nachtzuschlag)/, 'surcharge'],
  [/\b(normal rate|normalen? (satz|preis|tarif)|regulaer\w*|regular rate|normal price|ohne zuschlag|no surcharge)/, 'normal rate'],
  [/\b(anfahrt|call[ -]?out|callout)/, 'call-out fee'],
  [/\b(?:plus (?:hours|labou?r|stunden)|zuz(?:ueglich|gl\.?) (?:stunden|arbeitszeit))/i, 'plus hours'],
  [/\b(angebot|quote|kostenvoranschlag|estimate)\b/, 'quote'],
  [/\b(zweite[rn]?|second) (termin|besuch|visit|one)\b/, 'second visit'],
]

function noteOf(foldedSegment: string): string | undefined {
  const notes = NOTES.filter(([pattern]) => pattern.test(foldedSegment)).map(([, note]) => note)
  return notes.length === 0 ? undefined : notes.join(', ')
}

/** A price or time in a refusal, question or condition is not an offered appointment. */
function clearBookingAlternative(segment: string): boolean {
  if (/[?]|\b(?:if|unless|maybe|might|possibly|tentative(?:ly)?|probably|cannot|can['’]?t|couldn['’]?t|won['’]?t|not (?:available|free|possible|able|come)|unavailable|no availability|fully booked|abgesagt|abgelehnt|ausgebucht|leider nicht|nicht|kein(?:e[nmrs]?)? termin|falls|wenn|eventuell|vielleicht|versuchen|voraussichtlich|unter vorbehalt)\b/i.test(segment)) return false
  if (/(?:[$£]|\b(?:usd|gbp|chf|dollars?|pounds?)\b)/.test(segment)) return false
  // A complex fee breakdown stays with the person reading the original quote.
  const amounts = segment.match(/\d[\d.,]*\s*(?:eur(?:os?)?\b|€)|(?:€|\beur(?:os?)?\b)\s*\d[\d.,]*/g)
  return (amounts?.length ?? 0) <= 1
}

/** Splits a text into its alternatives and keeps those that name a time or a price. */
export function readOffers(text: string, nowLocal: string, timezone: string, english: boolean, requireExplicitSlot = false): Offer[] {
  const offers: Offer[] = []
  const alternatives = requireExplicitSlot ? fold(text).split(/,?\s+(?:oder|or|alternativ|alternatively|otherwise|sonst|but|aber|however|jedoch)\s+|;\s*/) : fold(text).split(ALTERNATIVE)
  for (const segment of alternatives) {
    if (requireExplicitSlot && !clearBookingAlternative(segment)) continue
    // A booking approval must name an actual date and clock given by the contractor. The ordinary
    // conversational reader can also interpret phrases such as "Monday morning".
    if (requireExplicitSlot && (!/\b(?:[0-2]?\d[:.]\d{2}|\d{1,2}\s*(?:uhr|pm|am))\b/.test(segment) ||
      !/\b(?:today|tomorrow|heute|morgen|mon(?:day|tag)|tue(?:sday)?|dienstag|wed(?:nesday)?|mittwoch|thu(?:rsday)?|donnerstag|fri(?:day)?|freitag|sat(?:urday)?|samstag|sun(?:day)?|sonntag|\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{1,2}\.\d{2,4})\b/.test(segment))) continue
    const window = resolveTimeWindow(segment, nowLocal, timezone, english, requireExplicitSlot)?.window
    const cost = findMoney(segment)
    if (window === undefined && cost === undefined) continue
    const note = noteOf(segment)
    offers.push({ ...(window === undefined ? {} : { window }), ...(cost === undefined ? {} : { cost }), ...(note === undefined ? {} : { note }) })
  }
  return offers
}

/** Canned English description of offers for internal summaries: "from 2026-11-28T15:00:00.000Z, 180.00 EUR (surcharge); or ...". */
export function describeOffers(offers: Offer[]): string {
  const parts = offers.map(offer => {
    const when = offer.window === undefined ? 'no time given' : `from ${offer.window.from}`
    const cost = offer.cost === undefined ? '' : `, ${(offer.cost.amountMinor / 100).toFixed(2)} EUR`
    const note = offer.note === undefined ? '' : ` (${offer.note})`
    return `${when}${cost}${note}`
  })
  return parts.join('; or ')
}
