import type { ContractorId, GuestId, SeedReference } from '@core/contracts'

const SEPARATORS = /[\s().\-/]/g
/** E.164 without the plus sign: no leading zero, at most 15 digits. */
const E164_DIGITS = /^[1-9]\d{6,14}$/

/**
 * Canonical E.164 form ("+491555550151") of a number written with spaces or separators, with a leading 00
 * instead of the plus sign, or with the bare country code as messaging providers deliver it. A national
 * number ("0155 ...") cannot be completed without guessing the country and yields undefined.
 */
export function normalizeE164(input: string): string | undefined {
  const compact = input.replace(SEPARATORS, '')
  const digits = compact.startsWith('+') ? compact.slice(1) : compact.startsWith('00') ? compact.slice(2) : compact
  return E164_DIGITS.test(digits) ? `+${digits}` : undefined
}

/** What the DEMO_* variables do to the reference data. Carries no phone number, so it is safe to log. */
export interface DemoPhoneSummary {
  /** True if DEMO_GUEST_PHONE is valid and at least one guest is in house. */
  guestPhoneApplied: boolean
  inHouseGuests: number
  /** Contractors whose address is replaced. */
  contractorIds: ContractorId[]
  /**
   * Contractors who end up with the address of an earlier contractor (one phone playing several roles).
   * Messages coming from that address are attributed to the earlier contractor, not to these.
   */
  shadowedContractorIds: ContractorId[]
  /** What was ignored and why. Names variables and known contractor ids only, never a value. */
  ignored: string[]
}

interface DemoPhones {
  guestPhone?: string
  contractorPhones: Map<ContractorId, string>
  ignored: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function readGuestPhone(env: Record<string, string | undefined>, ignored: string[]): string | undefined {
  const raw = env.DEMO_GUEST_PHONE?.trim()
  if (!raw) return undefined
  const phone = normalizeE164(raw)
  if (phone === undefined) ignored.push('DEMO_GUEST_PHONE is not an E.164 number')
  return phone
}

function readContractorPhones(
  reference: SeedReference,
  env: Record<string, string | undefined>,
  ignored: string[],
): Map<ContractorId, string> {
  const phones = new Map<ContractorId, string>()
  const raw = env.DEMO_CONTRACTOR_PHONES?.trim()
  if (!raw) return phones
  const entries = parseJsonObject(raw)
  if (entries === undefined) {
    ignored.push('DEMO_CONTRACTOR_PHONES is not a JSON object')
    return phones
  }
  for (const contractor of reference.contractors) {
    if (!Object.hasOwn(entries, contractor.id)) continue
    const value = entries[contractor.id]
    const phone = typeof value === 'string' ? normalizeE164(value) : undefined
    if (phone === undefined) ignored.push(`DEMO_CONTRACTOR_PHONES.${contractor.id} is not an E.164 number`)
    else phones.set(contractor.id, phone)
  }
  // Unknown keys are only counted: a key may be a mistyped id, but it may also be a phone number.
  const known = new Set<string>(reference.contractors.map((contractor) => contractor.id))
  const unknown = Object.keys(entries).filter((key) => !known.has(key)).length
  if (unknown > 0) ignored.push(`DEMO_CONTRACTOR_PHONES names ${unknown} unknown contractor id(s)`)
  return phones
}

function readDemoPhones(reference: SeedReference, env: Record<string, string | undefined>): DemoPhones {
  const ignored: string[] = []
  const guestPhone = readGuestPhone(env, ignored)
  const contractorPhones = readContractorPhones(reference, env, ignored)
  return { guestPhone, contractorPhones, ignored }
}

function inHouseGuestIds(reference: SeedReference): Set<GuestId> {
  return new Set(reference.reservations.filter((reservation) => reservation.status === 'in_house').map((reservation) => reservation.guestId))
}

/**
 * Returns an independent copy of the reference data in which DEMO_GUEST_PHONE replaces the phone of every
 * in-house guest and DEMO_CONTRACTOR_PHONES (JSON object, contractor id -> E.164 number) replaces contractor
 * addresses. Real numbers therefore only ever live in the environment, never in the repository.
 * Invalid input is ignored: a malformed value, an unknown contractor id or a number that is not E.164
 * leaves the affected entry as it was. The input is not modified. Works on a ReferenceSnapshot as well and
 * returns the same kind of reference it was given.
 */
export function applyDemoPhones<R extends SeedReference>(reference: R, env: Record<string, string | undefined>): R {
  const { guestPhone, contractorPhones } = readDemoPhones(reference, env)
  const inHouse = inHouseGuestIds(reference)
  const copy = structuredClone(reference)
  return {
    ...copy,
    guests: copy.guests.map((guest) =>
      guestPhone !== undefined && inHouse.has(guest.id) ? { ...guest, phoneE164: guestPhone } : guest,
    ),
    contractors: copy.contractors.map((contractor) => {
      const phone = contractorPhones.get(contractor.id)
      return phone === undefined ? contractor : { ...contractor, contact: { ...contractor.contact, addressE164: phone } }
    }),
  }
}

/** Contractors whose address, after the overrides, is already the address of a contractor listed before them. */
function shadowedContractors(reference: SeedReference, contractorPhones: Map<ContractorId, string>): ContractorId[] {
  const taken = new Set<string>()
  const shadowed: ContractorId[] = []
  for (const contractor of reference.contractors) {
    const address = contractorPhones.get(contractor.id) ?? normalizeE164(contractor.contact.addressE164)
    if (address === undefined) continue
    if (taken.has(address)) shadowed.push(contractor.id)
    taken.add(address)
  }
  return shadowed
}

/** Describes what applyDemoPhones does with the same input, for the start-up log. */
export function summarizeDemoPhones(reference: SeedReference, env: Record<string, string | undefined>): DemoPhoneSummary {
  const { guestPhone, contractorPhones, ignored } = readDemoPhones(reference, env)
  const inHouse = inHouseGuestIds(reference)
  const inHouseGuests = reference.guests.filter((guest) => inHouse.has(guest.id)).length
  return {
    guestPhoneApplied: guestPhone !== undefined && inHouseGuests > 0,
    inHouseGuests,
    contractorIds: [...contractorPhones.keys()],
    shadowedContractorIds: shadowedContractors(reference, contractorPhones),
    ignored,
  }
}
