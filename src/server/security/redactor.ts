import type { Directory, RedactedText, Redactor, ReservationId, SecretName, SecretResolver, UnitId } from '@core/contracts'
import { addressRules, emailRules, nameRules, phoneRules, secretRules } from './dictionary'
import { applyRules, EMAIL_RULES, GENERIC_RULES, NUMBER_RULES } from './patterns'
import type { Rule } from './patterns'

/**
 * The redactor: the only way to obtain RedactedText, i.e. text that may be sent to a model provider.
 *
 * Text is matched in decomposed form (NFD) and returned in composed form (NFC), so the result is
 * canonically equivalent to the input wherever nothing was replaced.
 */

// A new secret name in the contract fails to compile here until it is listed.
const KNOWN_SECRETS: Record<SecretName, true> = { door_code: true, wifi_password: true, lockbox_code: true }
const isSecretName = (name: string): name is SecretName => Object.hasOwn(KNOWN_SECRETS, name)
const ALL_SECRET_NAMES = Object.keys(KNOWN_SECRETS).filter(isSecretName)

/** This function is the only place that casts to RedactedText. */
function seal(text: string, rules: readonly Rule[]): RedactedText {
  const input = typeof text === 'string' ? text : ''
  return applyRules(input.normalize('NFD'), rules).normalize('NFC') as RedactedText
}

/** Asks for every known secret name, not only the ones the unit lists, in case the unit data lags behind. */
function secretValues(secrets: SecretResolver, unitId: UnitId, listed: readonly SecretName[]): string[] {
  const names = new Set<SecretName>([...listed, ...ALL_SECRET_NAMES])
  const values: string[] = []
  for (const name of names) {
    const value = secrets.resolve({ unitId, name })
    if (typeof value === 'string') values.push(value)
  }
  return values
}

/**
 * Order matters. Secrets come first because they must go in every context. E-mail addresses come before
 * names because they contain them, the address before names because a street can carry a surname, and
 * everything known comes before the generic patterns so that it gets its specific placeholder.
 */
function reservationRules(options: { directory: Directory; secrets: SecretResolver }, reservationId: ReservationId): Rule[] {
  const { directory, secrets } = options
  const reservation = directory.getReservation(reservationId)
  if (reservation === undefined) return [...GENERIC_RULES]
  const guest = directory.getGuest(reservation.guestId)
  const unit = directory.getUnit(reservation.unitId)
  const building = unit === undefined ? undefined : directory.getBuilding(unit.buildingId)
  return [
    ...secretRules(secretValues(secrets, reservation.unitId, unit?.secrets ?? [])),
    ...emailRules(guest?.email),
    ...EMAIL_RULES,
    ...phoneRules(guest?.phoneE164),
    ...addressRules(building?.address),
    ...nameRules(guest?.displayName),
    ...NUMBER_RULES,
  ]
}

export function createRedactor(options: { directory: Directory; secrets: SecretResolver }): Redactor {
  return {
    forReservation(reservationId: ReservationId): (text: string) => RedactedText {
      const rules = reservationRules(options, reservationId)
      return (text) => seal(text, rules)
    },
    generic: (text) => seal(text, GENERIC_RULES),
  }
}
