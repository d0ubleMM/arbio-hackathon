import type { Clock, SecretName, SecretResolver, SeedSecret } from '@core/contracts'

/**
 * Secret values by unit and name, bound where the data says so to one reservation (personal codes) or to one
 * lock device, and valid from validFrom (inclusive) until validUntil (exclusive).
 *
 * Which secret a reference gets:
 * - A code that belongs to a reservation only ever goes to a reference that names that reservation. A
 *   reference with a reservationId prefers that reservation's code and otherwise takes a shared code of the
 *   unit (one that belongs to no reservation, such as the wifi password).
 * - A reference with a deviceId never gets the code of another device. It prefers that device's code and
 *   otherwise takes a code that is bound to no device (a personal code that opens every door on the way in).
 *   A reference without a deviceId prefers codes bound to no device.
 * - Only codes valid at the requested instant count (default: now on the injected clock). Among several, the
 *   one valid since the latest moment wins (it replaced the older one), then the one listed first.
 *
 * The values live only inside the closure: the returned object has no property that holds them, so logging
 * or serialising the resolver shows nothing. Nothing here throws or logs, so a value cannot end up in an
 * error message either. An unknown reference, an empty value and an unreadable validity all resolve to
 * undefined.
 */

interface StoredSecret {
  unitId: string
  name: SecretName
  value: string
  reservationId?: string
  deviceId?: string
  /** NaN when the validity cannot be read: such a secret is never handed out, only redacted. */
  fromMs: number
  untilMs: number
  order: number
}

interface Wanted {
  unitId: string
  name: string
  reservationId?: string
  deviceId?: string
}

/** What the redactor asks for: every value that could turn up in a text about one stay. */
export interface SecretValueQuery {
  /** The unit of the stay: all of its secrets count. */
  unitId: string
  /** The reservation: its personal codes count wherever they are filed. */
  reservationId?: string
  /** Lock devices on the way in: their codes count wherever they are filed. */
  deviceIds: readonly string[]
  /** Units of the same building, and the names that count for them (codes shared by the whole house). */
  buildingUnitIds: readonly string[]
  sharedNames: readonly SecretName[]
}

/**
 * The secrets behind resolvers made by createSecretResolver, for the redactor of this module only. Kept
 * outside the resolver objects so that they carry no values.
 */
const registry = new WeakMap<SecretResolver, readonly StoredSecret[]>()

function boundMs(value: unknown, open: number): number {
  if (value === undefined || value === null) return open
  return typeof value === 'string' ? Date.parse(value) : Number.NaN
}

function optionalId(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function toStored(secret: unknown, order: number): StoredSecret | undefined {
  if (secret === null || typeof secret !== 'object') return undefined
  const { unitId, name, value, reservationId, deviceId, validFrom, validUntil } = secret as Partial<Record<keyof SeedSecret, unknown>>
  if (typeof unitId !== 'string' || typeof name !== 'string' || typeof value !== 'string' || value === '') return undefined
  return {
    unitId,
    name: name as SecretName,
    value,
    reservationId: optionalId(reservationId),
    deviceId: optionalId(deviceId),
    fromMs: boundMs(validFrom, Number.NEGATIVE_INFINITY),
    untilMs: boundMs(validUntil, Number.POSITIVE_INFINITY),
    order,
  }
}

function toWanted(ref: unknown): Wanted | undefined {
  if (ref === null || typeof ref !== 'object') return undefined
  const { unitId, name, reservationId, deviceId } = ref as Record<string, unknown>
  if (typeof unitId !== 'string' || typeof name !== 'string') return undefined
  return { unitId, name, reservationId: optionalId(reservationId), deviceId: optionalId(deviceId) }
}

/** Half-open: a code with validUntil 11:00 no longer opens the door at 11:00. */
function validAt(secret: StoredSecret, atMs: number): boolean {
  return secret.fromMs <= atMs && atMs < secret.untilMs
}

/** 2: the reservation the reference names. 1: no reservation. 0: another reservation, never handed out. */
function reservationFit(secret: StoredSecret, wanted: Wanted): number {
  if (secret.reservationId === undefined) return 1
  return secret.reservationId === wanted.reservationId ? 2 : 0
}

/** 2: the device the reference names, or no device on either side. 1: the other acceptable case. 0: another device. */
function deviceFit(secret: StoredSecret, wanted: Wanted): number {
  if (wanted.deviceId === undefined) return secret.deviceId === undefined ? 2 : 1
  if (secret.deviceId === undefined) return 1
  return secret.deviceId === wanted.deviceId ? 2 : 0
}

interface Candidate {
  secret: StoredSecret
  /** Compared element by element, higher first. */
  rank: readonly number[]
}

function compareCandidates(a: Candidate, b: Candidate): number {
  for (let index = 0; index < a.rank.length; index += 1) {
    const left = a.rank[index] ?? 0
    const right = b.rank[index] ?? 0
    if (left !== right) return left > right ? -1 : 1
  }
  return a.secret.order - b.secret.order
}

function pick(secrets: readonly StoredSecret[], wanted: Wanted, atMs: number): string | undefined {
  const candidates: Candidate[] = []
  for (const secret of secrets) {
    if (secret.unitId !== wanted.unitId || secret.name !== wanted.name || !validAt(secret, atMs)) continue
    const byReservation = reservationFit(secret, wanted)
    const byDevice = deviceFit(secret, wanted)
    if (byReservation > 0 && byDevice > 0) candidates.push({ secret, rank: [byReservation, byDevice, secret.fromMs] })
  }
  candidates.sort(compareCandidates)
  return candidates[0]?.secret.value
}

function instantMs(at: unknown, clock: Clock | undefined): number {
  if (at === undefined) return (clock?.now() ?? new Date()).getTime()
  return typeof at === 'string' ? Date.parse(at) : Number.NaN
}

export function createSecretResolver(secrets: SeedSecret[], options: { clock?: Clock } = {}): SecretResolver {
  const stored: StoredSecret[] = []
  const list: readonly unknown[] = Array.isArray(secrets) ? secrets : []
  list.forEach((secret, order) => {
    const entry = toStored(secret, order)
    if (entry !== undefined) stored.push(entry)
  })
  const { clock } = options

  const resolver: SecretResolver = {
    resolve(ref, at) {
      const wanted = toWanted(ref)
      const atMs = instantMs(at, clock)
      return wanted === undefined || Number.isNaN(atMs) ? undefined : pick(stored, wanted, atMs)
    },
  }
  registry.set(resolver, stored)
  return resolver
}

function relevantForRedaction(secret: StoredSecret, query: SecretValueQuery, devices: ReadonlySet<string>, units: ReadonlySet<string>): boolean {
  if (secret.unitId === query.unitId) return true
  if (query.reservationId !== undefined && secret.reservationId === query.reservationId) return true
  if (secret.deviceId !== undefined && devices.has(secret.deviceId)) return true
  return units.has(secret.unitId) && query.sharedNames.includes(secret.name)
}

/** Registered resolvers own an immutable copy of all secret values for their entire lifetime. */
export function hasCompleteSecretValues(resolver: SecretResolver): boolean {
  return registry.has(resolver)
}

/**
 * Every value that could turn up in a text about one stay, whatever its validity: past and future codes are
 * still secrets. undefined if the resolver was not made by createSecretResolver; the caller then has to ask
 * resolve().
 */
export function secretValuesForRedaction(resolver: SecretResolver, query: SecretValueQuery): string[] | undefined {
  const stored = registry.get(resolver)
  if (stored === undefined) return undefined
  const devices = new Set(query.deviceIds)
  const units = new Set(query.buildingUnitIds)
  const values = new Set<string>()
  for (const secret of stored) {
    if (relevantForRedaction(secret, query, devices, units)) values.add(secret.value)
  }
  return [...values]
}
