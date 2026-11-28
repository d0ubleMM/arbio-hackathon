import type { SecretRef, SecretResolver, SeedSecret } from '@core/contracts'

/**
 * Secret values by unit and name.
 *
 * The values live only inside the closure: the returned object has no property that holds them, so logging
 * or serialising the resolver shows nothing. Nothing here throws or logs, so a value cannot end up in an
 * error message either. An unknown reference and an empty value both resolve to undefined.
 */
export function createSecretResolver(secrets: SeedSecret[]): SecretResolver {
  const values = new Map<string, string>()
  // The separator cannot occur in a unit id or a secret name, so two different pairs never share a key.
  const keyOf = (unitId: string, name: string): string => `${unitId}\u0000${name}`

  for (const secret of Array.isArray(secrets) ? secrets : []) {
    if (typeof secret?.value === 'string' && secret.value !== '') values.set(keyOf(secret.unitId, secret.name), secret.value)
  }

  return {
    resolve(ref: SecretRef): string | undefined {
      if (ref === null || typeof ref !== 'object') return undefined
      return values.get(keyOf(ref.unitId, ref.name))
    },
  }
}
