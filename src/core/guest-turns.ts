import type { CaseState, GuestMessageReceived, TranscriptEntry } from './contracts'

export const RENEW_WORK_CHECK = { de: 'Abschlussfrage erneut stellen', en: 'Ask the completion question again' }

/** A reply about an earlier check and a renewal command belong to that check alone. */
export function workCheckReference(c: CaseState | undefined, message: GuestMessageReceived): string | undefined {
  if (message.supersededWorkCheck) return message.supersededWorkCheck
  const check = c?.resolution.workCheck
  if (!check || message.structured || message.mediaIds.length || message.arrivalReply) return undefined
  const text = message.text.trim().replace(/[.!?]$/, '').toLowerCase()
  return Object.values(RENEW_WORK_CHECK).some(phrase => phrase.toLowerCase() === text) ? 'resolution/' + check.id : undefined
}

/** A work-check control stays in the visible transcript without answering another question. */
export function isConversationTurn(entry: TranscriptEntry): boolean {
  return entry.from !== 'guest' || !entry.relatesTo?.workCheckKey
}

export function isGuestTurn(entry: TranscriptEntry): boolean {
  return entry.from === 'guest' && isConversationTurn(entry)
}
