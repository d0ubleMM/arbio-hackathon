import type { LanguageTag, LocalizedText } from '@core/contracts'
import { fill, pick } from '@shared/i18n'

/** Text that people read and that only exists at the moment of delivery (it carries secret values). */

const ACCESS_CODE: LocalizedText = {
  en: 'Here is your personal door code: {{code}}\nIt works until your check-out. Please do not share it.',
  de: 'Hier ist Ihr persönlicher Türcode: {{code}}\nEr funktioniert bis zu Ihrem Check-out. Bitte geben Sie ihn nicht weiter.',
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
