import type { SecretName } from '@core/contracts'

/** Written as keys so that the compiler notices a new secret name. */
const SECRET_NAMES: Record<SecretName, true> = {
  door_code: true,
  wifi_password: true,
  lockbox_code: true,
  backup_code: true,
  building_code: true,
}

const SECRET_WORDS = [...Object.keys(SECRET_NAMES), 'password', 'passcode', 'secret']

/**
 * The secret word an attribute key contains, or undefined. Secrets live behind the SecretResolver; an
 * attribute that looks like one is never looked up, printed or rendered, even if a unit happens to hold it.
 */
export function secretWordIn(key: string): string | undefined {
  const lower = key.toLowerCase()
  return SECRET_WORDS.find(word => lower.includes(word))
}
