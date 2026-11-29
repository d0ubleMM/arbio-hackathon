import { isoTime } from '@core/contracts'
import type {
  Building,
  Directory,
  Guest,
  IsoTime,
  Party,
  PartyRole,
  RedactedText,
  Redactor,
  Reservation,
  ReservationId,
  SecretName,
  SecretRef,
  SecretResolver,
  Unit,
} from '@core/contracts'
import { addressRules, emailRules, looksLikeCompany, nameRules, phoneRules, secretRules } from './dictionary'
import { applyRules, EMAIL_RULES, GENERIC_RULES, matchForm, NUMBER_RULES, PLACEHOLDER } from './patterns'
import type { Rule } from './patterns'
import { hasCompleteSecretValues, secretValuesForRedaction } from './secrets'

/**
 * The redactor: the only way to obtain RedactedText, i.e. text that may be sent to a model provider.
 *
 * Text is matched in the decomposed form of patterns.ts (matchForm) and returned composed (NFC): wherever
 * nothing was replaced, the result says what the input said, with full-width and foreign digits as 0-9 and
 * without invisible format characters.
 */

// A new secret name in the contract fails to compile here until it is listed.
const KNOWN_SECRETS: Record<SecretName, true> = {
  door_code: true,
  wifi_password: true,
  lockbox_code: true,
  backup_code: true,
  building_code: true,
}
const isSecretName = (name: string): name is SecretName => Object.hasOwn(KNOWN_SECRETS, name)
const ALL_SECRET_NAMES: readonly SecretName[] = Object.keys(KNOWN_SECRETS).filter(isSecretName)
/** Codes that open the house for everyone in it, wherever the data files them. */
const SHARED_IN_BUILDING: readonly SecretName[] = ['building_code']

/** People whose names are replaced. Firms (technicians, cleaning partners, building management) keep theirs. */
const PERSON_PLACEHOLDERS: Partial<Record<PartyRole, string>> = {
  staff: PLACEHOLDER.staffName,
  cleaner: PLACEHOLDER.cleanerName,
  owner: PLACEHOLDER.ownerName,
}
const CONTRACTOR_PERSON_PLACEHOLDERS: Record<string, string | undefined> = {
  staff: PLACEHOLDER.staffName,
  cleaner: PLACEHOLDER.cleanerName,
}

const DAY_MS = 24 * 60 * 60 * 1000
const MAX_SAMPLED_DAYS = 62

interface RedactorOptions {
  directory: Directory
  secrets: SecretResolver
}

interface Stay {
  reservation: Reservation
  unit: Unit | undefined
  building: Building | undefined
}

/** This function is the only place that casts to RedactedText. */
function seal(text: string, rules: readonly Rule[]): RedactedText {
  const input = typeof text === 'string' ? text : ''
  return applyRules(matchForm(input), rules).normalize('NFC') as RedactedText
}

// ---------------------------------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------------------------------

/**
 * The locks on the way in: from the directory and from the check-in steps of the unit. The typeof checks here
 * and in peopleRules keep the redactor working on a directory written against the first contract version.
 */
function deviceIdsOf(directory: Directory, stay: Stay): string[] {
  const listed = typeof directory.listLockDevices === 'function' ? directory.listLockDevices(stay.reservation.unitId) : []
  const fromSteps = (stay.unit?.checkInSteps ?? []).flatMap((step) => (typeof step.deviceId === 'string' ? [step.deviceId] : []))
  return [...new Set([...listed.map((device) => device.id), ...fromSteps])]
}

/** Instants at which a code of this stay may have been valid: now, check-in, every day of the stay, the last moment. */
function instantsOfStay(reservation: Reservation): (IsoTime | undefined)[] {
  const instants: (IsoTime | undefined)[] = [undefined]
  const fromMs = Date.parse(reservation.checkIn)
  const toMs = Date.parse(reservation.checkOut)
  if (Number.isNaN(fromMs) || Number.isNaN(toMs) || toMs <= fromMs) return instants
  for (let day = 0, atMs = fromMs; atMs < toMs && day < MAX_SAMPLED_DAYS; day += 1, atMs += DAY_MS) {
    instants.push(isoTime(new Date(atMs)))
  }
  instants.push(isoTime(new Date(toMs - 1)))
  return instants
}

/** For a resolver of another make, which can only answer for one reference and one instant at a time. */
function sampledSecretValues(secrets: SecretResolver, stay: Stay, deviceIds: readonly string[]): string[] {
  const { reservation } = stay
  const values = new Set<string>()
  for (const name of ALL_SECRET_NAMES) {
    for (const reservationId of [undefined, reservation.id]) {
      for (const deviceId of [undefined, ...deviceIds]) {
        const ref: SecretRef = { unitId: reservation.unitId, name, reservationId, deviceId }
        for (const at of instantsOfStay(reservation)) {
          const value = secrets.resolve(ref, at)
          if (typeof value === 'string' && value !== '') values.add(value)
        }
      }
    }
  }
  return [...values]
}

function secretValuesOf(options: RedactorOptions, stay: Stay): string[] {
  const { directory, secrets } = options
  const deviceIds = deviceIdsOf(directory, stay)
  const buildingUnitIds = stay.unit === undefined ? [] : directory.listUnitsInBuilding(stay.unit.buildingId).map((unit) => unit.id)
  const complete = secretValuesForRedaction(secrets, {
    unitId: stay.reservation.unitId,
    reservationId: stay.reservation.id,
    deviceIds,
    buildingUnitIds,
    sharedNames: SHARED_IN_BUILDING,
  })
  return complete ?? sampledSecretValues(secrets, stay, deviceIds)
}

// ---------------------------------------------------------------------------------------------------
// People other than the guest
// ---------------------------------------------------------------------------------------------------

function addName(byPlaceholder: Map<string, string[]>, placeholder: string | undefined, name: unknown): void {
  if (placeholder === undefined || typeof name !== 'string' || looksLikeCompany(name)) return
  byPlaceholder.set(placeholder, [...(byPlaceholder.get(placeholder) ?? []), name])
}

/** Colleagues, cleaners and owners known to the directory, as parties and as contractors. */
function peopleRules(directory: Directory): Rule[] {
  const byPlaceholder = new Map<string, string[]>()
  const parties: Party[] = typeof directory.listParties === 'function' ? directory.listParties() : []
  for (const party of parties) addName(byPlaceholder, PERSON_PLACEHOLDERS[party.role], party.name)
  for (const contractor of directory.listContractors()) {
    addName(byPlaceholder, contractor.kind === undefined ? undefined : CONTRACTOR_PERSON_PLACEHOLDERS[contractor.kind], contractor.name)
  }
  return [...byPlaceholder].flatMap(([placeholder, names]) => nameRules(names, placeholder))
}

// ---------------------------------------------------------------------------------------------------

function stayOf(directory: Directory, reservationId: ReservationId): Stay | undefined {
  const reservation = directory.getReservation(reservationId)
  if (reservation === undefined) return undefined
  const unit = directory.getUnit(reservation.unitId)
  const building = unit === undefined ? undefined : directory.getBuilding(unit.buildingId)
  return { reservation, unit, building }
}

/**
 * Order matters. Secrets come first because they must go in every context. E-mail addresses come before
 * names because they contain them, the address before names because a street can carry a surname, the
 * guest before other people so that a shared first name gets the guest's placeholder, and everything known
 * comes before the generic patterns so that it gets its specific placeholder.
 */
function reservationRules(options: RedactorOptions, reservationId: ReservationId): Rule[] {
  const { directory } = options
  const people = peopleRules(directory)
  const stay = stayOf(directory, reservationId)
  if (stay === undefined) return [...EMAIL_RULES, ...people, ...NUMBER_RULES]
  const guest = directory.getGuest(stay.reservation.guestId)
  return [
    ...secretRules(secretValuesOf(options, stay)),
    ...emailRules(guest?.email),
    ...EMAIL_RULES,
    ...phoneRules(guest?.phoneE164),
    ...addressRules(stay.building?.address),
    ...nameRules([guest?.displayName], PLACEHOLDER.guestName),
    ...people,
    ...NUMBER_RULES,
  ]
}

function combinedRules(options: RedactorOptions, stays: readonly Stay[], records: readonly (Guest | undefined)[]): Rule[] {
  const buildings = new Map<Building['id'], Building>()
  const secretValues = new Set<string>()
  for (const stay of stays) {
    if (stay.building) buildings.set(stay.building.id, stay.building)
    for (const secret of secretValuesOf(options, stay)) secretValues.add(secret)
  }
  const names = [...new Set(records.map((guest) => guest?.displayName))]
  const people: Rule[] = []
  const secrets: Rule[] = []
  const values = [...secretValues].sort((a, b) => b.length - a.length)
  for (let offset = 0; offset < values.length; offset += 5) secrets.push(...secretRules(values.slice(offset, offset + 5)))
  // Keep each alternation small enough for the regular expression engine, even on a large portfolio.
  for (let offset = 0; offset < names.length; offset += 5) {
    people.push(...nameRules(names.slice(offset, offset + 5), PLACEHOLDER.guestName))
  }
  return [
    ...secrets,
    ...[...new Set(records.map((guest) => guest?.email))].flatMap(emailRules),
    ...EMAIL_RULES,
    ...[...new Set(records.map((guest) => guest?.phoneE164))].flatMap(phoneRules),
    ...[...buildings.values()].flatMap((building) => addressRules(building.address)),
    ...people,
    ...peopleRules(options.directory),
    ...NUMBER_RULES,
  ]
}

export function createRedactor(options: RedactorOptions): Redactor {
  const cacheable = hasCompleteSecretValues(options.secrets)
  let combined: { references: readonly unknown[]; scrub: (text: string) => RedactedText } | undefined
  return {
    forReservation(reservationId: ReservationId): (text: string) => RedactedText {
      const rules = reservationRules(options, reservationId)
      return (text) => seal(text, rules)
    },
    forReservations(reservationIds) {
      const { directory } = options
      const stays = [...new Set(reservationIds)].sort()
        .map((id) => stayOf(directory, id)).filter((stay) => stay !== undefined)
      const records = stays.map((stay) => directory.getGuest(stay.reservation.guestId))
      // The live directory replaces edited records with new frozen objects.
      const units = new Map(stays.map((stay) => [stay.reservation.unitId, stay]))
      const devices = [...units.values()].map((stay) => JSON.stringify(deviceIdsOf(directory, stay).sort()))
      const references = [
        ...stays.flatMap((stay, index) => [stay.reservation, stay.unit, stay.building, records[index]]),
        ...devices,
      ]
      if (combined?.references.length === references.length &&
          combined.references.every((entry, index) => entry === references[index])) return combined.scrub
      const rules = combinedRules(options, stays, records)
      const scrub = (text: string) => seal(text, rules)
      if (cacheable) combined = { references, scrub }
      return scrub
    },
    generic: (text) => seal(text, GENERIC_RULES),
  }
}
