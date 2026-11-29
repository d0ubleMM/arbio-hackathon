import type { StaffCallRow } from '@core/contracts'
import { formatSince, minutesSince, type Lang } from '../app/format'

/** "1 Anruf wartet auf dich", "2 Anrufe warten auf dich". */
export function callsWaitingText(count: number, lang: Lang): string {
  if (lang === 'de') return count === 1 ? '1 Anruf wartet auf dich' : `${count} Anrufe warten auf dich`
  return count === 1 ? '1 call is waiting for you' : `${count} calls are waiting for you`
}

/** The short form for the narrow top bar: "1 Anruf wartet", "2 Anrufe warten". */
export function callsShortText(count: number, lang: Lang): string {
  if (lang === 'de') return count === 1 ? '1 Anruf wartet' : `${count} Anrufe warten`
  return count === 1 ? '1 call waiting' : `${count} calls waiting`
}

export function callKindLabel(kind: StaffCallRow['kind'], lang: Lang): string {
  if (kind === 'whatsapp_ai') return lang === 'de' ? 'WhatsApp-Anruf mit KI' : 'WhatsApp call with AI'
  if (kind === 'whatsapp') return lang === 'de' ? 'WhatsApp-Anruf' : 'WhatsApp call'
  return lang === 'de' ? 'Audiogespräch im Browser' : 'Audio call in the browser'
}

/** "wartet seit 2 Min." for a waiting call, "läuft seit 2 Min." for one somebody joined. */
export function callSinceText(call: Pick<StaffCallRow, 'state' | 'since'>, now: Date, lang: Lang): string {
  const waiting = call.state === 'waiting'
  if (minutesSince(call.since, now) < 1) {
    if (lang === 'de') return waiting ? 'wartet seit unter 1 Min.' : 'läuft seit unter 1 Min.'
    return waiting ? 'waiting for under a minute' : 'running for under a minute'
  }
  const since = formatSince(call.since, now, lang)
  if (lang === 'de') return (waiting ? 'wartet ' : 'läuft ') + since
  return (waiting ? 'waiting for ' : 'running for ') + since
}

export const waitingCalls = (calls: StaffCallRow[] | undefined) => (calls ?? []).filter(call => call.state === 'waiting')
