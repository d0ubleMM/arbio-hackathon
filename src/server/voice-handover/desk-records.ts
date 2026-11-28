import type { EventEnvelope } from '../../core/contracts/events'
import type { CaseState } from '../../core/contracts/state'
import type { Directory } from '../../core/contracts/reference'
import type { RedactedText } from '../../core/contracts/security'

export type DeskDirectory = Pick<Directory, 'getUnit' | 'getReservation' | 'nextCheckIn'> &
  Partial<Pick<Directory, 'listLockDevices' | 'listReservationsForUnit' | 'listJobs' | 'getBuilding' | 'conversationHistory'>>
export type DeskRecord = { label: string; value: string }
export const recordGroups = ['access', 'calendar', 'equipment', 'housekeeping'] as const
export type RecordGroup = typeof recordGroups[number]

const entryLayers = {property: ['Property entrance','Grundstückszugang'], building: ['Building entrance','Hauseingang'],
  unit: ['Apartment door','Wohnungstür']} as const
const deviceStates = new Set(['online','offline','unreachable','reachable','jammed','low_battery','unknown'])

export function bookingConflict(c: CaseState, directory: DeskDirectory) {
  const stay = directory.getReservation(c.reservationId)
  if (!stay || stay.status === 'cancelled' || stay.paymentState !== 'paid') return false
  return directory.listReservationsForUnit?.(c.unitId).some(other => other.id !== stay.id &&
    other.status !== 'cancelled' && other.paymentState === 'paid' && other.checkIn < stay.checkOut && stay.checkIn < other.checkOut) ?? false
}

export function lookupRecords(c: CaseState, directory: DeskDirectory, group: RecordGroup,
  redact: (s: string) => RedactedText, asOf: string): DeskRecord[] {
  const unit = directory.getUnit(c.unitId)
  const stay = directory.getReservation(c.reservationId)
  const de = c.language.toLowerCase().startsWith('de')
  const t = (en: string, german: string) => de ? german : en
  const rows: DeskRecord[] = []
  const add = (label: string, value: string) => rows.push({label: redact(label), value: redact(value).slice(0, 260)})
  function attr(key: string, label: string) {
    const value = unit?.attributes[key]
    if (value !== undefined && value !== '') {
      const display = key.endsWith('.status') ? String(value).replaceAll('_', ' ') : String(value)
      add(label, display)
    }
  }
  const zone = directory.getBuilding?.(c.buildingId)?.timezone ?? 'UTC'
  const date = (s: string) => new Intl.DateTimeFormat(de ? 'de-DE' : 'en-GB', {
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: zone, timeZoneName: 'short',
  }).format(new Date(s))
  if (group === 'access') {
    for (const device of directory.listLockDevices?.(c.unitId) ?? []) {
      const step = unit?.checkInSteps?.find(s => s.deviceId === device.id)
      const label = step ? entryLayers[step.layer][de ? 1 : 0] : t('Access device','Zutrittsgerät')
      const status = deviceStates.has(device.status) ? device.status : t('Status unavailable','Status unbekannt')
      const battery = device.batteryLevel
      add(t('Lock record · ', 'Schlossakte · ') + label, [status,
        typeof battery === 'number' && Number.isFinite(battery) && battery >= 0 && battery <= 100
          ? t('battery ', 'Batterie ') + battery + '%' : ''].filter(Boolean).join(' · '))
    }
    const type = unit?.attributes['lock.type']
    if (type === 'smart_lock' || type === 'physical_key') add(t('Unit record · entrance lock', 'Wohnungsakte · Türschloss'),
      type === 'smart_lock' ? t('Smart lock','Elektronisches Schloss') : t('Physical key','Mechanischer Schlüssel'))
  }
  if (group === 'calendar' && stay) {
    add(t('Reservation · booked stay', 'Buchung · gebuchter Aufenthalt'), date(stay.checkIn) + ' – ' + date(stay.checkOut))
    if (bookingConflict(c, directory)) add(t('Booking calendar · conflict', 'Kalender · Überschneidung'),
      t('Another paid booking overlaps this stay in the same apartment.', 'Eine weitere bezahlte Buchung überschneidet sich in derselben Wohnung.'))
    const next = directory.nextCheckIn(c.unitId, stay.checkIn)
    if (next) add(t('Calendar · next arrival', 'Kalender · nächste Anreise'), date(next.checkIn))
  }
  if (group === 'equipment') {
    const fields = [
      ['equipment.washing_machine.status', 'Washing machine', 'Waschmaschine'],
      ['equipment.washing_machine.note', 'Washing machine · service note', 'Waschmaschine · Servicevermerk'],
      ['boiler.description', 'Hot water system', 'Warmwassersystem'],
      ['heating.description', 'Heating system', 'Heizung'],
      ['equipment.router.model', 'Router model', 'Routermodell'],
      ['router.location', 'Router location', 'Routerstandort'],
      ['parking.description', 'Parking', 'Parken'],
      ['pets.max', 'Listing · maximum pets', 'Inserat · maximale Tierzahl'],
    ]
    for (const [key, en, german] of fields) attr(key, t(en, german))
  }
  if (group === 'housekeeping') {
    const jobs = directory.listJobs?.({unitId: c.unitId}) ?? []
    const day = (s: string) => new Intl.DateTimeFormat('en-CA', {timeZone: zone}).format(new Date(s))
    for (const job of jobs.filter(j => j.department === 'housekeeping' && j.scheduledAt &&
      day(j.scheduledAt) === day(asOf) && j.status !== 'cancelled').slice(0, 5)) {
      const states = {finished: t('Finished', 'Erledigt'), in_progress: t('In progress', 'In Arbeit'),
        not_started: t('Scheduled', 'Geplant'), cancelled: t('Cancelled', 'Storniert')}
      add(t('Cleaning plan', 'Reinigungsplan'), date(job.scheduledAt!) + ' · ' + states[job.status])
    }
  }
  return rows
}


export function lockEvents(c: CaseState, directory: DeskDirectory, ledger: readonly EventEnvelope[],
  redact: (s: string) => RedactedText, asOf: string): DeskRecord[] {
  const steps = directory.getUnit(c.unitId)?.checkInSteps ?? []
  const opened = new Map<string, DeskRecord>()
  const de = c.language.toLowerCase().startsWith('de')
  for (const event of ledger) {
    const p = event.payload
    if (p.type !== 'device.event_received' || p.kind !== 'unlocked' || p.reservationId !== c.reservationId ||
      (p.unitId !== undefined && p.unitId !== c.unitId) ||
      event.at > asOf || Date.parse(asOf) - Date.parse(event.at) > 2 * 3600_000) continue
    const step = steps.find(s => s.deviceId === p.deviceId)
    if (step) opened.set(p.deviceId, {label: (de ? 'Zutrittsprotokoll · ' : 'Access log · ') + redact(entryLayers[step.layer][de ? 1 : 0]),
      value: de ? 'Mit dem Zugang dieser Buchung geöffnet.' : 'Opened with this reservation’s access.'})
  }
  return [...opened.values()]
}
