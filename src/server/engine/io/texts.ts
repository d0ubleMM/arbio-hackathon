import type { LanguageTag, LocalizedText } from '@core/contracts'
import { fill, pick } from '@shared/i18n'

/** Text that people read and that only exists at the moment of delivery (it carries secret values). */

const ACCESS_CODE: LocalizedText = {
  en: 'Here is your personal door code: {{code}}\nIt works until your check-out. Please do not share it.',
  de: 'Hier ist dein persönlicher Türcode: {{code}}\nEr funktioniert bis zu deinem Check-out. Bitte gib ihn nicht weiter.',
}
const BUILDING_CODE: LocalizedText = {
  en: 'House door: {{code}}',
  de: 'Haustür: {{code}}',
}
const WIFI: LocalizedText = {
  en: 'Wifi network: {{ssid}}\nPassword: {{password}}',
  de: 'WLAN: {{ssid}}\nPasswort: {{password}}',
}
const WIFI_WITHOUT_NAME: LocalizedText = {
  en: 'Wifi password: {{password}}',
  de: 'WLAN-Passwort: {{password}}',
}

export function accessCodeText(language: LanguageTag, code: string, buildingCode?: string): string {
  const lines = [fill(pick(ACCESS_CODE, language), { code })]
  if (buildingCode !== undefined && buildingCode !== code) lines.push(fill(pick(BUILDING_CODE, language), { code: buildingCode }))
  return lines.join('\n')
}

export function wifiText(language: LanguageTag, password: string, ssid?: string): string {
  return ssid === undefined ? fill(pick(WIFI_WITHOUT_NAME, language), { password }) : fill(pick(WIFI, language), { ssid, password })
}

const UNMATCHED_CONTRACTOR: LocalizedText = {
  en: '{{name}} sent a message that I could not match to a job. Which job is it about, and what should happen?',
  de: '{{name}} hat eine Nachricht geschickt, die ich keinem Auftrag zuordnen kann. Um welchen Auftrag geht es, und was soll passieren?',
}
const UNCLEAR_CONTRACTOR: LocalizedText = {
  en: '{{name}} replied about "{{title}}", and I am not sure what it means. Please read it and decide the next step.',
  de: '{{name}} hat zu „{{title}}“ geantwortet, und ich bin nicht sicher, was gemeint ist. Bitte lesen und den nächsten Schritt entscheiden.',
}
const UNMATCHED_WHY: LocalizedText = {
  en: 'The reply has no open job of this craftsman to attach to.',
  de: 'Die Antwort passt zu keinem offenen Auftrag dieses Handwerkers.',
}
const UNCLEAR_WHY: LocalizedText = {
  en: 'I could not read the reply with enough confidence to update the ticket myself.',
  de: 'Ich konnte die Antwort nicht sicher genug lesen, um das Ticket selbst zu ändern.',
}

export function contractorQuestionText(language: LanguageTag, input: { name: string; title?: string }): { text: string; why: string } {
  if (input.title === undefined) {
    return { text: fill(pick(UNMATCHED_CONTRACTOR, language), { name: input.name }), why: pick(UNMATCHED_WHY, language) }
  }
  return { text: fill(pick(UNCLEAR_CONTRACTOR, language), { name: input.name, title: input.title }), why: pick(UNCLEAR_WHY, language) }
}

const LATE_DECLINE: LocalizedText = {
  en: '{{name}} declined "{{title}}", but the job is already under way or reported done. It stays assigned to them. Please read the message and decide whether someone else has to finish it.',
  de: '{{name}} hat „{{title}}“ abgesagt, obwohl der Auftrag schon läuft oder als erledigt gemeldet ist. Er bleibt zugewiesen. Bitte die Nachricht lesen und entscheiden, ob jemand anderes ihn zu Ende bringen muss.',
}
const LATE_DECLINE_WHY: LocalizedText = {
  en: 'A job that was started or reported done is not handed to the next craftsman on a decline alone.',
  de: 'Ein begonnener oder als erledigt gemeldeter Auftrag geht nicht allein wegen einer Absage an den nächsten Handwerker.',
}

export function lateDeclineQuestionText(language: LanguageTag, input: { name: string; title: string }): { text: string; why: string } {
  return { text: fill(pick(LATE_DECLINE, language), input), why: pick(LATE_DECLINE_WHY, language) }
}

const COST_IN_REPLY: LocalizedText = {
  en: '{{name}} names a cost of {{amount}} for "{{title}}"{{visit}}. Nothing is booked yet. Approve the cost?',
  de: '{{name}} nennt für „{{title}}“ Kosten von {{amount}}{{visit}}. Es ist noch nichts gebucht. Kosten freigeben?',
}
const COST_VISIT: LocalizedText = {
  en: ' and offers to come {{window}}',
  de: ' und bietet als Termin {{window}} an',
}
const COST_IN_REPLY_WHY: LocalizedText = {
  en: 'The amount is above what a craftsman may charge without approval, so the reply was not taken as an acceptance. After your answer the craftsman is told, and the visit is booked once they confirm it.',
  de: 'Der Betrag liegt über dem, was ein Handwerker ohne Freigabe berechnen darf; die Antwort wurde deshalb nicht als Zusage gebucht. Nach deiner Antwort erfährt es der Handwerker, und der Termin wird gebucht, sobald er ihn bestätigt.',
}
const APPROVE: LocalizedText = { en: 'Approve', de: 'Freigeben' }
const REJECT: LocalizedText = { en: 'Reject', de: 'Ablehnen' }

function locale(language: LanguageTag): string {
  return language.toLowerCase().startsWith('de') ? 'de-DE' : 'en-GB'
}

function moneyText(amount: { amountMinor: number; currency: string }, language: LanguageTag): string {
  const value = (amount.amountMinor / 100).toLocaleString(locale(language), { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return `${value} ${amount.currency}`
}

function windowText(window: { from: string; to: string }, timezone: string, language: LanguageTag): string {
  const day: Intl.DateTimeFormatOptions = { timeZone: timezone, weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }
  const time: Intl.DateTimeFormatOptions = { timeZone: timezone, hour: '2-digit', minute: '2-digit', hour12: false }
  try {
    return `${new Date(window.from).toLocaleString(locale(language), day)}–${new Date(window.to).toLocaleString(locale(language), time)}`
  } catch {
    return `${window.from} – ${window.to}`
  }
}

/** The approval question for a cost a craftsman named while accepting or proposing a visit. */
export function contractorCostQuestionText(
  language: LanguageTag,
  input: { name: string; title: string; amount: { amountMinor: number; currency: string }; timezone: string; window?: { from: string; to: string } },
): { text: string; why: string; options: string[] } {
  const visit = input.window === undefined ? '' : fill(pick(COST_VISIT, language), { window: windowText(input.window, input.timezone, language) })
  return {
    text: fill(pick(COST_IN_REPLY, language), { name: input.name, title: input.title, amount: moneyText(input.amount, language), visit }),
    why: pick(COST_IN_REPLY_WHY, language),
    options: [pick(APPROVE, language), pick(REJECT, language)],
  }
}
