import type { IsoTime, MediaId, NormalizedBox, QuestionCard, TicketRow } from '@core/contracts'

/**
 * Optional fields the web client already renders but the contract does not carry yet. They are requested
 * from the main session (see the client's contract requests). Until the server sends them the UI simply
 * leaves the line out. Nothing here is required for the client to work.
 */

/** "10:42 geändert: Gast meldet Warmwasser wieder da, jetzt Prüfung vor nächster Anreise". */
export interface TicketChange {
  at: IsoTime
  text: string
  reason?: string
}

export type TicketRowView = TicketRow & { lastChange?: TicketChange }

/** For cleanliness and damage questions: the reference picture next to the guest's picture. */
export interface QuestionMedia {
  referenceMediaId?: MediaId
  guestMediaId?: MediaId
  box?: NormalizedBox
  label?: string
}

export type QuestionCardView = QuestionCard & { media?: QuestionMedia }

export function lastChangeOf(ticket: TicketRow): TicketChange | undefined {
  return (ticket as TicketRowView).lastChange
}

export function mediaOf(question: QuestionCard): QuestionMedia | undefined {
  return (question as QuestionCardView).media
}
