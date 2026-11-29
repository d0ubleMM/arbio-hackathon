import type { Money, QuestionCard, TimeWindow } from '@core/contracts'
import { contactCallLabel } from '../../../src/shared/i18n'
export { contactCallLabel }

export function staffQuestionText(question: Pick<QuestionCard, 'text' | 'contactCall'>, lang: Lang): string {
  const call = question.contactCall
  return call ? contactCallLabel(call.kind, lang, call.contacts.length === 1 ? call.contacts[0]!.name : undefined) : question.text
}

export type Lang = 'de' | 'en'

/** Berlin and Vienna share one offset; every time on screen is local time of the flats. */
export const TIME_ZONE = 'Europe/Berlin'

export function langFromTag(tag: string | undefined | null): Lang {
  return tag && tag.toLowerCase().startsWith('de') ? 'de' : tag && tag.toLowerCase().startsWith('en') ? 'en' : 'de'
}

const locale = (lang: Lang) => (lang === 'de' ? 'de-DE' : 'en-GB')

function dayKey(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
}

function daysBetween(from: Date, to: Date): number {
  const a = Date.parse(dayKey(from) + 'T00:00:00Z')
  const b = Date.parse(dayKey(to) + 'T00:00:00Z')
  return Math.round((b - a) / 86_400_000)
}

export function formatTime(iso: string, lang: Lang): string {
  return new Intl.DateTimeFormat(locale(lang), { timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso))
}

/** "heute", "morgen", "gestern" or a short date such as "Mo., 30.11." / "Mon 30 Nov". */
export function formatDay(iso: string, now: Date, lang: Lang): string {
  const date = new Date(iso)
  const diff = daysBetween(now, date)
  if (diff === 0) return lang === 'de' ? 'heute' : 'today'
  if (diff === 1) return lang === 'de' ? 'morgen' : 'tomorrow'
  if (diff === -1) return lang === 'de' ? 'gestern' : 'yesterday'
  return new Intl.DateTimeFormat(locale(lang), { timeZone: TIME_ZONE, weekday: 'short', day: 'numeric', month: lang === 'de' ? 'numeric' : 'short' }).format(date)
}

/** "14:20" today, otherwise "morgen 08:00" or "Mo., 30.11. 08:00". */
export function formatWhen(iso: string, now: Date, lang: Lang): string {
  const day = formatDay(iso, now, lang)
  const time = formatTime(iso, lang)
  if (day === 'heute' || day === 'today') return time
  return `${day} ${time}`
}

/**
 * A window as people say it: "heute 14:00–16:00", "gegen 14:20" when both ends are the same, or
 * "morgen 08:00–10:00".
 */
export function formatWindow(window: Pick<TimeWindow, 'from' | 'to'> | { from: string; to: string }, now: Date, lang: Lang): string {
  const day = formatDay(window.from, now, lang)
  const from = formatTime(window.from, lang)
  const to = formatTime(window.to, lang)
  const sameDay = daysBetween(new Date(window.from), new Date(window.to)) === 0
  if (window.from === window.to) {
    const around = lang === 'de' ? 'gegen' : 'around'
    return day === 'heute' || day === 'today' ? `${around} ${from}` : `${day} ${around} ${from}`
  }
  if (!sameDay) return `${day} ${from} – ${formatDay(window.to, now, lang)} ${to}`
  return `${day} ${from}–${to}`
}

/** Waiting time as a short phrase: "seit 42 Min.", "seit 2 Std. 5 Min.", "seit 3 Tagen". */
export function formatSince(iso: string, now: Date, lang: Lang): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - Date.parse(iso)) / 60_000))
  if (lang === 'de') {
    if (minutes < 1) return 'gerade eben'
    if (minutes < 60) return `seit ${minutes} Min.`
    if (minutes < 24 * 60) {
      const h = Math.floor(minutes / 60)
      const m = minutes % 60
      return m ? `seit ${h} Std. ${m} Min.` : `seit ${h} Std.`
    }
    const d = Math.floor(minutes / (24 * 60))
    return d === 1 ? 'seit 1 Tag' : `seit ${d} Tagen`
  }
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min`
  if (minutes < 24 * 60) {
    const h = Math.floor(minutes / 60)
    const m = minutes % 60
    return m ? `${h} h ${m} min` : `${h} h`
  }
  const d = Math.floor(minutes / (24 * 60))
  return d === 1 ? '1 day' : `${d} days`
}

export function minutesSince(iso: string, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - Date.parse(iso)) / 60_000))
}

export function formatMoney(money: Money, lang: Lang): string {
  const amount = money.amountMinor / 100
  return new Intl.NumberFormat(locale(lang), {
    style: 'currency',
    currency: money.currency,
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(amount)
}

/** "Do., 26.11. – Di., 1.12." */
export function formatStay(checkIn: string, checkOut: string, lang: Lang): string {
  const f = new Intl.DateTimeFormat(locale(lang), { timeZone: TIME_ZONE, weekday: 'short', day: 'numeric', month: lang === 'de' ? 'numeric' : 'short' })
  return `${f.format(new Date(checkIn))} – ${f.format(new Date(checkOut))}`
}

export function formatDateTime(iso: string, lang: Lang): string {
  return new Intl.DateTimeFormat(locale(lang), { timeZone: TIME_ZONE, day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso))
}

export function formatPercent(share: number, lang: Lang): string {
  return new Intl.NumberFormat(locale(lang), { style: 'percent', maximumFractionDigits: 0 }).format(share)
}

export function formatNumber(value: number, lang: Lang, digits = 0): string {
  return new Intl.NumberFormat(locale(lang), { maximumFractionDigits: digits }).format(value)
}

const CATEGORY_LABELS: Record<string, { de: string; en: string }> = {
  heating: { de: 'Heizung', en: 'Heating' },
  hot_water: { de: 'Warmwasser', en: 'Hot water' },
  tap: { de: 'Wasserhahn', en: 'Tap' },
  water_leak: { de: 'Wasserschaden', en: 'Water leak' },
  electricity: { de: 'Strom', en: 'Electricity' },
  appliance: { de: 'Gerät', en: 'Appliance' },
  wifi: { de: 'WLAN', en: 'Wi-Fi' },
  access: { de: 'Zugang', en: 'Access' },
  key_handover: { de: 'Schlüsselübergabe', en: 'Key handover' },
  cleanliness: { de: 'Sauberkeit', en: 'Cleanliness' },
  missing_item: { de: 'Fehlt etwas', en: 'Missing item' },
  item_request: { de: 'Wunsch', en: 'Item request' },
  late_checkout: { de: 'Später Check-out', en: 'Late check-out' },
  early_checkin: { de: 'Früher Check-in', en: 'Early check-in' },
  stay_extension: { de: 'Verlängerung', en: 'Extension' },
  parking: { de: 'Parken', en: 'Parking' },
  luggage_storage: { de: 'Gepäck', en: 'Luggage' },
  pets: { de: 'Haustiere', en: 'Pets' },
  noise: { de: 'Lärm', en: 'Noise' },
  mould: { de: 'Schimmel', en: 'Mould' },
  pests: { de: 'Schädlinge', en: 'Pests' },
  smoke_detector: { de: 'Rauchmelder', en: 'Smoke detector' },
  double_booking: { de: 'Doppelbuchung', en: 'Double booking' },
  compensation_claim: { de: 'Entschädigung', en: 'Compensation' },
  payment: { de: 'Zahlung', en: 'Payment' },
  arrival_info: { de: 'Anreise', en: 'Arrival' },
  gas_or_fire: { de: 'Gas oder Feuer', en: 'Gas or fire' },
  other: { de: 'Sonstiges', en: 'Other' },
}

/** A case category in plain words ("Heizung"), never the raw code. */
export function categoryLabel(category: string | null | undefined, lang: Lang): string {
  if (!category) return '–'
  return CATEGORY_LABELS[category]?.[lang] ?? category.replace(/_/g, ' ')
}

/** caseContext in staff-rows emits a machine-generated category in the second slot. */
export function questionContextLine(line: string, index: number, lang: Lang): string {
  if (index !== 1) return line
  const match = /^Category: (not classified yet|[a-z][a-z0-9]*(?:_[a-z0-9]+)*)$/.exec(line)
  if (!match) return line
  const value = match[1] === 'not classified yet'
    ? (lang === 'de' ? 'Noch nicht eingeordnet' : 'Not classified yet')
    : categoryLabel(match[1], lang)
  return (lang === 'de' ? 'Kategorie: ' : 'Category: ') + value
}
