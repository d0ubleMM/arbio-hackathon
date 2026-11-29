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
