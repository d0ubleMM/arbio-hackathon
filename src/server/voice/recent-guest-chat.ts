import type { LiveSessionBrief, TranscriptEntry } from '@core/contracts'
import { redactPersonalData } from '../../../live/src/privacy'

/** Only messages exchanged with the guest. Links and verification replies have no place in a camera call. */
export function recentGuestChat(entries: readonly TranscriptEntry[], redact: (text: string) => string): NonNullable<LiveSessionBrief['recentChat']> {
  const turns: NonNullable<LiveSessionBrief['recentChat']> = []
  for (let i = entries.length - 1; i >= 0 && turns.length < 8; i--) {
    const entry = entries[i]!
    if (entry.from !== 'guest' && entry.from !== 'agent' || entry.via && entry.via !== 'chat') continue
    if (/^\s*[\d -]{3,12}\s*$/.test(entry.text) || /\b(?:pin|passwort|password|kennwort|verification code|bestätigungscode|zugangscode|türcode|door code)\b/i.test(entry.text)) continue
    const text = redactPersonalData(redact(entry.text.replace(/(?:https?:\/\/|www\.)\S+/gi, ''))).replace(/\s+/g, ' ').trim().slice(0, 300)
    if (text) turns.push({ role: entry.from, text })
  }
  return turns.reverse()
}
