import type { HeatingNotice } from '@core/contracts'
import type { ArbioPack } from './load'
import type { RawProperty } from './schema'
import { instantToLocal, localToIsoTime, toIsoTime } from './time'

function normalizedAddress(text: string): string {
  return text.toLowerCase().replace(/straße|strasse|str\./g, 'str').replace(/[^a-z0-9äöüß]+/g, ' ').trim()
}

/** Import only a dated interruption covering this address and building, from one of its registered contacts. */
export function heatingNotices(pack: ArbioPack, property: RawProperty, street: string, buildingLabel: string, multipleBuildings: boolean, zone: string): HeatingNotice[] {
  const contacts = property.pointOfContacts.filter(contact => contact.type === 'owner' || contact.type === 'property_manager_external')
  const part = /\(Front building\)$/i.test(buildingLabel) ? 'vorderhaus' : /\(Back building\)$/i.test(buildingLabel) ? 'hinterhaus' : undefined
  return pack.emails.flatMap(mail => {
    if (!contacts.some(contact => contact.email.toLowerCase() === mail.from.email.toLowerCase())) return []
    if (!/wartungsarbeiten.*heizung/i.test(mail.subject) || /abgesagt|aufgehoben|verschoben|entfällt/i.test(mail.subject + ' ' + mail.body)) return []
    const body = mail.body.toLowerCase()
    if (!normalizedAddress(body).includes(' ' + normalizedAddress(street) + ' ')) return []
    if (multipleBuildings && (!part || !body.includes(part) || body.includes(part === 'vorderhaus' ? 'hinterhaus' : 'vorderhaus'))) return []
    if (!/kein warmwasser und keine heizung/.test(body)) return []
    const times = /\b(\d{2})\.(\d{2})\.(\d{4}),?\s+von\s+([01]\d|2[0-3]):([0-5]\d)\s+bis\s+(?:ca\.?\s*)?([01]\d|2[0-3]):([0-5]\d)\s*uhr/i.exec(body)
    if (!times) return []
    const [, day, month, year, startHour, startMinute, endHour, endMinute] = times
    const date = year + '-' + month + '-' + day
    const start = localToIsoTime(date, startHour + ':' + startMinute, zone)
    const end = localToIsoTime(date, endHour + ':' + endMinute, zone)
    if (instantToLocal(start, zone).date !== date || end <= start) return []
    return [{ id: mail.id, received: toIsoTime(mail.receivedAt), start, end }]
  })
}
