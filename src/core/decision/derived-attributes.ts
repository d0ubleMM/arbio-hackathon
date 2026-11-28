import type { CheckInStep, Directory, Reservation, Unit, UnitAttributeValue } from '@core/contracts'
import { formatClock } from './time'

/**
 * DERIVED UNIT ATTRIBUTES: playbook texts name a few attributes that the unit data holds in structured form
 * rather than as one dotted key (the way in lives in Unit.checkInSteps, the check-in time in the booking).
 * They are read from there, so the agent answers from the data it has instead of asking the back office
 * "what is stored for checkin.instructions" while the answer sits in the directory (S02: Daniel's late
 * arrival question at 10:00).
 *
 * Only code free text leaves here: check-in steps carry no codes by contract (CheckInStep.instructions), and
 * as a second line of defence a step with a run of four or more digits is left out. Internal maintenance
 * notes inside a step ("Lock batteries changed 29.07.2026") are dropped sentence by sentence.
 */

const BACKUP_TITLE = /\b(backup|spare|ersatz)/i
const CODE_LIKE = /\d{4,}/
const INTERNAL_NOTE = /\bbatter(y|ies)\b|\bbatterie/i

function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map(part => part.trim())
    .filter(part => part !== '')
}

function guestText(text: string): string | undefined {
  const kept = sentences(text).filter(sentence => !INTERNAL_NOTE.test(sentence))
  const joined = kept.join(' ').trim()
  if (joined === '' || CODE_LIKE.test(joined)) return undefined
  return joined
}

function orderedSteps(unit: Unit): CheckInStep[] {
  return [...(unit.checkInSteps ?? [])].sort((left, right) => left.order - right.order)
}

/** The way in, door by door, without the backup key: "Courtyard gate: ... Apartment door: ...". */
function checkInInstructions(unit: Unit): string | undefined {
  const parts = orderedSteps(unit)
    .filter(step => !BACKUP_TITLE.test(step.title))
    .flatMap(step => {
      const text = guestText(step.instructions)
      return text === undefined ? [] : [`${step.title}: ${text}`]
    })
  return parts.length === 0 ? undefined : parts.join(' ')
}

/** Where the backup key is, from the backup step: "a key box is in the bike room of the courtyard (left side)." */
function backupLocation(unit: Unit): string | undefined {
  const step = orderedSteps(unit).find(candidate => BACKUP_TITLE.test(candidate.title))
  if (step === undefined) return undefined
  const text = guestText(step.instructions)
  if (text === undefined) return undefined
  const where = sentences(text.replace(/^only if[^:]*:\s*/i, ''))
    .filter(sentence => !/\bask us\b|\bcode\b/i.test(sentence))
    .join(' ')
    .trim()
  if (where === '') return undefined
  return where.charAt(0).toUpperCase() + where.slice(1)
}

/** Check-in time of this booking, local to the building. */
function checkInTime(directory: Directory, unit: Unit, reservation: Reservation | undefined): string | undefined {
  if (reservation === undefined || reservation.unitId !== unit.id) return undefined
  const instant = new Date(reservation.checkIn)
  if (Number.isNaN(instant.getTime())) return undefined
  const zone = directory.getBuilding(unit.buildingId)?.timezone ?? 'Europe/Berlin'
  return formatClock(instant, zone)
}

export function derivedAttribute(
  key: string,
  unit: Unit | undefined,
  reservation: Reservation | undefined,
  directory: Directory,
): UnitAttributeValue | undefined {
  if (unit === undefined) return undefined
  switch (key) {
    case 'checkin.instructions':
      return checkInInstructions(unit)
    case 'lock.backup.location':
      return backupLocation(unit)
    case 'checkin.time':
      return checkInTime(directory, unit, reservation)
    default:
      return undefined
  }
}

/**
 * A piece of equipment the unit data lists nowhere (no "equipment.<item>." key at all) is not in the flat:
 * a step that needs its location cannot apply, and asking the back office where it stands only delays the
 * guest (S04: Balcony 21 has no electric heater, yet "Wo steht das elektrische Heizgerät?" went out).
 * Units without any equipment list are not judged: there a missing key still means "nobody wrote it down".
 */
export function equipmentAbsent(key: string, unit: Unit | undefined): boolean {
  if (unit === undefined) return false
  const match = /^equipment\.([^.]+)\./.exec(key)
  if (match === null) return false
  const keys = Object.keys(unit.attributes)
  if (!keys.some(candidate => candidate.startsWith('equipment.'))) return false
  const prefix = `equipment.${match[1] ?? ''}`
  return !keys.some(candidate => candidate === prefix || candidate.startsWith(`${prefix}.`) || candidate.startsWith(`${prefix}_`))
}
