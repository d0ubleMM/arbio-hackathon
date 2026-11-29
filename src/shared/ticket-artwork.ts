import type { QuestionCard, TicketRow } from '../core/contracts'

// Each entry is one square in the bundled illustration sheet, in reading order.
export const TICKET_ARTWORK_SHEET = [
  ['heating_quote', 'heating', 'tap', 'wifi'],
  ['access', 'cleanliness', 'electricity', 'washer'],
  ['booking', 'payment', 'luggage_storage', 'parking'],
  ['approval', 'reply', 'appointment', 'conversation'],
  ['hot_water', 'water_leak', 'appliance', 'missing_item'],
  ['item_request', 'pets', 'noise', 'mould'],
  ['pests', 'smoke_detector', 'gas_or_fire', 'arrival_info'],
  ['early_checkin', 'late_checkout', 'stay_extension', 'double_booking'],
] as const

export type TicketArtworkMotif = (typeof TICKET_ARTWORK_SHEET)[number][number]

const motifs: ReadonlySet<string> = new Set(TICKET_ARTWORK_SHEET.flat())

export function isTicketArtworkMotif(value: unknown): value is TicketArtworkMotif {
  return typeof value === 'string' && motifs.has(value)
}

/** A cleaning partner can report an outage or receive an order to clean the fixture itself. */
export function thermalWorkMotif(title: string): 'heating' | 'hot_water' | 'cleanliness' | undefined {
  const hotWater = /warm[ -]?wasser|heißwasser|heisswasser|hot[ -]?water|(?:dusche|shower).{0,18}(?:kalt|cold)|(?:kalt|cold).{0,18}(?:dusche|shower)/iu.test(title)
  if (!hotWater && !/heiz(?:ung|körper|kessel)|therme|radiator|heating|boiler|raum.{0,8}kalt|cold room/iu.test(title)) return
  const cleaningTask = /\b(?:reinigen|säubern|putzen|descale|scrub)\b|\breinigung (?:der|des|von)\b|\bclean (?:the |a )?(?:radiator|boiler|hot[ -]water)|(?:radiator|boiler) cleaning\b/iu.test(title)
  const fault = /ausfall|ausgefallen|defekt|störung|funktioniert nicht|kein(?:e|en)? (?:heizung|warmwasser)|outage|failed|no (?:heating|hot water)|not working/iu.test(title)
  if (cleaningTask && !fault) return 'cleanliness'
  return hotWater ? 'hot_water' : 'heating'
}

/** Convert a ticket category to a sheet motif; broad categories yield to a concrete heating fault. */
export function ticketArtworkCategory(category: string | undefined, title: string): TicketArtworkMotif | undefined {
  if (category === 'compensation_claim') return 'payment'
  if (category === 'key_handover') return 'access'
  if (!category || category === 'other' || category === 'cleanliness' || category === 'heating' || category === 'hot_water') {
    const subject = thermalWorkMotif(title)
    if (subject) return subject
  }
  return isTicketArtworkMotif(category) ? category : undefined
}

export function ticketActionMotif(ticket: Pick<TicketRow, 'status' | 'owner'>, question?: QuestionCard): TicketArtworkMotif | undefined {
  if (question?.contactCall) return 'conversation'
  if (question?.afterHoursCallOut || question?.kind === 'approval') return 'approval'
  if (question) return 'conversation'
  if (ticket.status === 'scheduled') return 'appointment'
  if (ticket.status === 'dispatched') return 'reply'
  if (ticket.owner === 'guest') return 'conversation'
}
