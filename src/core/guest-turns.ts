import type { CaseState, GuestMessageReceived, TranscriptEntry } from './contracts'

export const RENEW_WORK_CHECK = { de: 'Abschlussfrage erneut stellen', en: 'Ask the completion question again' }

export const WORK_CHECK_UNAVAILABLE = {
  de: 'Für diesen Einsatz ist gerade keine neue Abschlussfrage verfügbar. Du kannst dem Team hier schreiben.',
  en: 'A new completion check is currently unavailable for this visit. You can message the team here.',
}

export function requestsWorkCheckRenewal(text: string): boolean {
  const normalized = text.trim().replace(/[.!?]$/, '').toLowerCase()
  return Object.values(RENEW_WORK_CHECK).some(phrase => phrase.toLowerCase() === normalized)
}

/** Only an unambiguous answer to the displayed question, without a second topic or an exception. */
export function completionReply(text: string): boolean | undefined {
  const words = text.trim().toLowerCase().replace(/[.!]+$/, '').replace(/[,; ]+/g, ' ').trim()
  if (/^(?:ja|yes|passt|behoben|fixed|gelöst|geloest|works)$/.test(words)) return true
  if (/^(?:nein|no|noch nicht|not fixed|nope)$/.test(words)) return false
  if (/^(?:ja )?(?:(?:es|das|alles) )?(?:funktioniert|klappt|geht) (?:jetzt )?wieder$/.test(words) ||
      /^(?:yes )?(?:(?:it|everything) )?(?:works|is working) (?:now|again)$/.test(words)) return true
  if (/^(?:nein )?(?:(?:es|das|alles) )?(?:funktioniert|klappt|geht) (?:immer noch|noch|weiterhin) nicht$/.test(words) ||
      /^(?:no )?(?:(?:it|everything) )?(?:still (?:doesn't|does not) work|still isn't working)$/.test(words)) return false
  return undefined
}

/** A reply about an earlier check and a renewal command belong to that check alone. */
export function workCheckReference(c: CaseState | undefined, message: GuestMessageReceived): string | undefined {
  if (message.supersededWorkCheck) return message.supersededWorkCheck
  const check = c?.resolution.workCheck
  if (!check || message.structured || message.mediaIds.length || message.arrivalReply) return undefined
  return requestsWorkCheckRenewal(message.text) ? 'resolution/' + check.id : undefined
}

/** A work-check control stays in the visible transcript without answering another question. */
export function isConversationTurn(entry: TranscriptEntry): boolean {
  return entry.from !== 'guest' || !entry.relatesTo?.workCheckKey
}

export function isGuestTurn(entry: TranscriptEntry): boolean {
  return entry.from === 'guest' && isConversationTurn(entry)
}
