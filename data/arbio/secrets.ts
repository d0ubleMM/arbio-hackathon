import { asId, type IsoTime, type ReservationId, type SecretName, type SeedSecret, type UnitId } from '@core/contracts'
import { getReservation } from './indexes'
import type { ArbioPack } from './load'
import { resolveAllUnits, type ResolvedUnit } from './resolve'
import { SENT_BY_AUTOMATIC_MESSAGE } from './schema'
import { localToIsoTime, toEpochMs, toIsoTime } from './time'
import { normalizeName } from './util'
import { unitSecrets } from './to-reference'

/**
 * Every secret of the pack, and the means to keep them out of everything else.
 *
 * The structured secrets come from where the pack keeps them on purpose: wifi passwords (unit profile),
 * personal door codes (smart_locks.json accessCodes, per reservation and device, with validity) and the
 * shared building door code (lock.defaultCode of a check-in step). Some codes exist only in free text:
 * key box and pickup codes in the automatic check-in messages, a backup key box code in a unit's notes and
 * the next month's building code in an e-mail of the building management. These are read with narrow
 * patterns of exactly those message formats; anything that does not match is simply not a secret here (the
 * agent then asks the back office).
 *
 * Old values that are no longer valid (earlier wifi passwords, codes of past stays, a superseded key box
 * code in a knowledge entry) are not SeedSecrets, but they are scrubbed like the valid ones: a code is
 * worth protecting even when somebody wrote it down a month ago.
 */

/** Text that replaces a secret value in every mapped free text. */
export const SECRET_PLACEHOLDER: Readonly<Record<SecretName, string>> = {
  door_code: '[DOOR_CODE]',
  wifi_password: '[WIFI_PASSWORD]',
  lockbox_code: '[LOCKBOX_CODE]',
  backup_code: '[BACKUP_CODE]',
  building_code: '[BUILDING_CODE]',
}

export interface ScrubValue {
  value: string
  name: SecretName
}

export interface PackSecrets {
  /** The secrets as the SecretResolver gets them. Never log or serialise. */
  secrets: SeedSecret[]
  /** Every value to remove from free text: the secrets above plus outdated ones. */
  scrubValues: ScrubValue[]
}

const CHECK_IN_KEY_BOX = /\bbox ([\w.]+), code (\d{3,8})\b/i
const CHECK_IN_PICKUP = /\bpickup code (\d{3,8})\b/i
const CHECK_IN_PERSONAL = /\bpersonal code for all doors:\s*(\d{3,8})\b/i
const CHECK_IN_BUILDING = /\bbuilding door code:\s*(\d{3,8})/i
const CHECK_IN_WIFI = /\bwifi:\s*(\S+)\s*\/\s*(\S+?)[.,;]?(?:\s|$)/i
const NOTE_KEY_BOX = /\bkey ?box\b[^\n]*?\bcode (\d{3,8})\b/i
const TEXT_CODE = /\bcode:?\s*\**\s*(\d{3,8})#?/gi
const TEXT_PASSWORD = /\bpasswor[dt]:?\s*\**\s*([^\s*]+)/gi
/** "ab dem 01.12.2026, 00:00 Uhr gilt für die Haustür Am Kanalbogen 7 der neue Code: 8124#" */
const BUILDING_CODE_CHANGE = /\bab dem (\d{2})\.(\d{2})\.(\d{4}),? (\d{2}):(\d{2}) Uhr gilt f(?:ü|ue)r die Haust(?:ü|ue)r (.+?) der neue Code:\s*(\d{3,8})/i

function secret(unitId: string, name: SecretName, value: string, extra: Omit<SeedSecret, 'unitId' | 'name' | 'value'> = {}): SeedSecret {
  return { unitId: asId<UnitId>(unitId), name, value, ...extra }
}

function personalDoorCodes(pack: ArbioPack): SeedSecret[] {
  return pack.accessCodes.flatMap((code) => {
    const stay = getReservation(pack, code.reservationResourceId)
    if (stay === undefined) return []
    return [
      secret(stay.reservation.unitResourceId, 'door_code', code.code, {
        reservationId: asId<ReservationId>(code.reservationResourceId),
        deviceId: code.smartLockResourceId,
        validFrom: toIsoTime(code.validFrom),
        validUntil: toIsoTime(code.validUntil),
      }),
    ]
  })
}

interface BuildingCodeChange {
  address: string
  validFrom: IsoTime
  code: string
}

/** Announcements of a new building door code in the shared mailbox. */
function buildingCodeChanges(pack: ArbioPack, timezoneOf: (address: string) => string | undefined): BuildingCodeChange[] {
  const changes: BuildingCodeChange[] = []
  for (const email of pack.emails) {
    const match = BUILDING_CODE_CHANGE.exec(email.body)
    if (match === null) continue
    const [, day, month, year, hour, minute, address, code] = match
    if (day === undefined || month === undefined || year === undefined || hour === undefined || minute === undefined || address === undefined || code === undefined) continue
    const zone = timezoneOf(address)
    if (zone === undefined) continue
    changes.push({ address: normalizeName(address), validFrom: localToIsoTime(`${year}-${month}-${day}`, `${hour}:${minute}`, zone), code })
  }
  return changes
}

function streetOf(resolved: ResolvedUnit): string | undefined {
  const address = resolved.address?.value
  return address === undefined ? undefined : normalizeName(`${address.street} ${address.houseNumber}`)
}

/**
 * The shared building door code (lock.defaultCode on a property or building step), one secret per unit of
 * the building. A change announced by e-mail ends the old code and starts the new one.
 */
function buildingCodes(pack: ArbioPack, units: readonly ResolvedUnit[]): SeedSecret[] {
  const timezoneOf = (address: string): string | undefined => units.find((unit) => streetOf(unit) === normalizeName(address))?.timezone
  const changes = buildingCodeChanges(pack, timezoneOf)
  const out: SeedSecret[] = []
  for (const unit of units) {
    const change = changes.find((candidate) => candidate.address === streetOf(unit))
    for (const step of unit.checkInSteps) {
      const code = step.value.lock.defaultCode
      if (step.layer === 'unit' || code === null || code === undefined || code.trim() === '') continue
      out.push(secret(unit.unit.resourceId, 'building_code', code.trim(), change === undefined ? {} : { validUntil: change.validFrom }))
      if (change !== undefined) out.push(secret(unit.unit.resourceId, 'building_code', change.code, { validFrom: change.validFrom }))
    }
  }
  return out
}

/** The automatic check-in messages of the pack, with the reservation they belong to, oldest first. */
function checkInMessages(pack: ArbioPack): { reservationId: string; unitId: string; at: IsoTime; body: string }[] {
  const out: { reservationId: string; unitId: string; at: IsoTime; body: string }[] = []
  for (const conversation of pack.conversations) {
    const stay = getReservation(pack, conversation.reservationResourceId)
    if (stay === undefined) continue
    for (const message of conversation.messages) {
      if (message.isIncoming || message.sentBy !== SENT_BY_AUTOMATIC_MESSAGE) continue
      out.push({ reservationId: stay.reservation.resourceId, unitId: stay.reservation.unitResourceId, at: toIsoTime(message.date), body: message.body })
    }
  }
  return out.sort((left, right) => toEpochMs(left.at) - toEpochMs(right.at))
}

/**
 * Key box codes per unit (the latest check-in message wins) and pickup codes per reservation, valid until
 * the reservation's check-out.
 */
function checkInMessageCodes(pack: ArbioPack): SeedSecret[] {
  const keyBoxByUnit = new Map<string, SeedSecret>()
  const pickups: SeedSecret[] = []
  for (const message of checkInMessages(pack)) {
    const keyBox = CHECK_IN_KEY_BOX.exec(message.body)?.[2]
    if (keyBox !== undefined) keyBoxByUnit.set(message.unitId, secret(message.unitId, 'lockbox_code', keyBox))
    const pickup = CHECK_IN_PICKUP.exec(message.body)?.[1]
    const stay = getReservation(pack, message.reservationId)
    if (pickup !== undefined && stay !== undefined) {
      pickups.push(secret(message.unitId, 'lockbox_code', pickup, { reservationId: asId<ReservationId>(message.reservationId), validFrom: message.at, validUntil: stay.checkOut }))
    }
  }
  return [...keyBoxByUnit.values(), ...pickups]
}

/**
 * A key box code written into a unit's own notes: the backup key box where the unit has a backup step.
 *
 * Owner's decision of 29 Nov 2026: a guest who is locked out and stands at the backup key box gets its code
 * once they passed the one-time code sent to the phone number of the booking. The code is therefore filed
 * as lockbox_code, the kind a verified guest may receive (policy rule resend_access_code, verification
 * reveal_access_secret). It stays the team-only backup_code only where the flat also has a key box from the
 * check-in messages: one name could not tell the two boxes apart, and the guest would get the wrong code.
 */
function noteCodes(units: readonly ResolvedUnit[], keyBoxUnits: ReadonlySet<string>): SeedSecret[] {
  const out: SeedSecret[] = []
  for (const unit of units) {
    const code = NOTE_KEY_BOX.exec(unit.unit.operationalInfo.notes ?? '')?.[1]
    if (code === undefined) continue
    const hasBackup = unit.checkInSteps.some((step) => step.value.lock.classification === 'backup')
    out.push(secret(unit.unit.resourceId, hasBackup && keyBoxUnits.has(unit.unit.resourceId) ? 'backup_code' : 'lockbox_code', code))
  }
  return out
}

function matchesOf(pattern: RegExp, text: string): string[] {
  return [...text.matchAll(pattern)].flatMap((match) => (match[1] === undefined ? [] : [match[1]]))
}

/** Values that are no SeedSecret (outdated, or of past stays) but must not be shown either. */
function outdatedValues(pack: ArbioPack): ScrubValue[] {
  const out: ScrubValue[] = []
  for (const message of checkInMessages(pack)) {
    const personal = CHECK_IN_PERSONAL.exec(message.body)?.[1]
    if (personal !== undefined) out.push({ value: personal, name: 'door_code' })
    const building = CHECK_IN_BUILDING.exec(message.body)?.[1]
    if (building !== undefined) out.push({ value: building, name: 'building_code' })
    const keyBox = CHECK_IN_KEY_BOX.exec(message.body)?.[2]
    if (keyBox !== undefined) out.push({ value: keyBox, name: 'lockbox_code' })
    const pickup = CHECK_IN_PICKUP.exec(message.body)?.[1]
    if (pickup !== undefined) out.push({ value: pickup, name: 'lockbox_code' })
    const wifi = CHECK_IN_WIFI.exec(message.body)?.[2]
    if (wifi !== undefined) out.push({ value: wifi, name: 'wifi_password' })
  }
  const texts = [
    ...pack.knowledge.map((entry) => entry.latestRevision.bodyMarkdown),
    ...pack.units.map((unit) => unit.operationalInfo.notes ?? ''),
    ...pack.properties.map((property) => property.operationalInfo.notes ?? ''),
  ]
  for (const text of texts) {
    for (const value of matchesOf(TEXT_CODE, text)) out.push({ value, name: 'lockbox_code' })
    for (const value of matchesOf(TEXT_PASSWORD, text)) out.push({ value, name: 'wifi_password' })
  }
  return out
}

/** Collects every secret of the pack. Pure function of the pack. */
export function packSecrets(pack: ArbioPack): PackSecrets {
  const units = resolveAllUnits(pack)
  const checkIn = checkInMessageCodes(pack)
  const keyBoxUnits = new Set(checkIn.filter((entry) => entry.reservationId === undefined).map((entry) => String(entry.unitId)))
  const secrets = [
    ...units.flatMap(unitSecrets),
    ...personalDoorCodes(pack),
    ...buildingCodes(pack, units),
    ...checkIn,
    ...noteCodes(units, keyBoxUnits),
  ]
  const scrubValues = [...secrets.map((entry) => ({ value: entry.value, name: entry.name })), ...outdatedValues(pack)]
  return { secrets, scrubValues }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * A function that replaces every known secret value in a text with its placeholder ("[DOOR_CODE]"). A value
 * only counts as a whole token (not inside a longer number or word), so "4471#" is scrubbed and "144712" is
 * not. Longer values are replaced first. Values shorter than three characters are ignored: they would
 * destroy ordinary text and are no protection anyway.
 */
export function createScrubber(values: readonly ScrubValue[]): (text: string) => string {
  const byValue = new Map<string, SecretName>()
  for (const entry of values) {
    const value = entry.value.trim()
    if (value.length >= 3 && !byValue.has(value)) byValue.set(value, entry.name)
  }
  if (byValue.size === 0) return (text) => text
  const ordered = [...byValue.keys()].sort((left, right) => right.length - left.length)
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:${ordered.map(escapeRegExp).join('|')})(?![\\p{L}\\p{N}])`, 'gu')
  return (text) => text.replace(pattern, (match) => SECRET_PLACEHOLDER[byValue.get(match) ?? 'door_code'])
}

