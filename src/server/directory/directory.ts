import type {
  Building,
  BuildingId,
  Contractor,
  ContractorId,
  DeviceEventReceived,
  EventEnvelope,
  Guest,
  GuestId,
  HistoryMessage,
  IsoTime,
  JobUpdated,
  KnowledgeArticle,
  LiveDirectory,
  LockDevice,
  Party,
  PartyRole,
  PlannedJob,
  ReferenceSnapshot,
  Reservation,
  ReservationId,
  ReservationUpserted,
  SeedReference,
  StayChanged,
  Team,
  Unit,
  UnitId,
} from '@core/contracts'
import { normalizeE164 } from './phones'

/**
 * The live directory: the reference snapshot, overlaid with what events changed.
 *
 * The snapshot is copied once and frozen; the overlay (reservations, guests, jobs, devices) lives in maps
 * that applyEvent replaces entries of, always with fresh frozen objects. Nothing handed out can be changed
 * and nothing handed out changes later: an entry returned before an event keeps its old values. Lists are
 * fresh arrays. Secret values are not copied: the directory only knows which secrets exist for a unit.
 */

/** Used as snapshotAt for a plain SeedReference without reservations. Arbio's snapshot moment. */
export const FALLBACK_SNAPSHOT_AT = '2026-11-28T09:00:00.000Z' as IsoTime

const DAY_MS = 86_400_000

/** Everything the directory reads, with the snapshot fields filled in for a plain SeedReference. */
interface Normalized {
  buildings: Building[]
  units: Unit[]
  guests: Guest[]
  reservations: Reservation[]
  contractors: Contractor[]
  parties: Party[]
  articles: KnowledgeArticle[]
  history: Partial<Record<ReservationId, HistoryMessage[]>>
  jobs: PlannedJob[]
  lockDevices: LockDevice[]
  snapshotAt: IsoTime
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value)) deepFreeze(child)
  return value
}

/** A frozen copy that shares nothing with the input. */
function frozenCopy<T>(value: T): T {
  return deepFreeze(structuredClone(value))
}

function isSnapshot(reference: SeedReference | ReferenceSnapshot): reference is ReferenceSnapshot {
  return 'snapshotAt' in reference && typeof reference.snapshotAt === 'string'
}

function earliestCheckIn(reservations: readonly Reservation[]): IsoTime | undefined {
  let earliest: { ms: number; at: IsoTime } | undefined
  for (const reservation of reservations) {
    const ms = Date.parse(reservation.checkIn)
    if (!Number.isNaN(ms) && (earliest === undefined || ms < earliest.ms)) earliest = { ms, at: reservation.checkIn }
  }
  return earliest === undefined ? undefined : (new Date(earliest.ms).toISOString() as IsoTime)
}

function normalize(reference: SeedReference | ReferenceSnapshot): Normalized {
  const base = {
    buildings: reference.buildings,
    units: reference.units,
    guests: reference.guests,
    reservations: reference.reservations,
    contractors: reference.contractors,
  }
  if (isSnapshot(reference)) {
    return frozenCopy({
      ...base,
      parties: reference.parties,
      articles: reference.articles,
      history: reference.history,
      jobs: reference.jobs,
      lockDevices: reference.lockDevices,
      snapshotAt: reference.snapshotAt,
    })
  }
  return frozenCopy({
    ...base,
    parties: [],
    articles: [],
    history: {},
    jobs: [],
    lockDevices: [],
    snapshotAt: earliestCheckIn(reference.reservations) ?? FALLBACK_SNAPSHOT_AT,
  })
}

/** The first entry wins when the source lists an id twice. Map keeps the order of the source. */
function byId<Id extends string, T extends { id: Id }>(items: readonly T[]): Map<Id, T> {
  const map = new Map<Id, T>()
  for (const item of items) if (!map.has(item.id)) map.set(item.id, item)
  return map
}

function groupBy<Key, T>(items: Iterable<T>, keyOf: (item: T) => Key): Map<Key, T[]> {
  const groups = new Map<Key, T[]>()
  for (const item of items) {
    const key = keyOf(item)
    const group = groups.get(key)
    if (group === undefined) groups.set(key, [item])
    else group.push(item)
  }
  return groups
}

// ---------------------------------------------------------------------------------------------------
// Reservations by unit
// ---------------------------------------------------------------------------------------------------

interface Stay {
  reservation: Reservation
  checkInMs: number
  checkOutMs: number
}

/** Unparseable times sort last and never satisfy a comparison. Ties keep the source order (stable sort). */
function byCheckIn(a: Stay, b: Stay): number {
  const left = Number.isNaN(a.checkInMs) ? Infinity : a.checkInMs
  const right = Number.isNaN(b.checkInMs) ? Infinity : b.checkInMs
  return left === right ? 0 : left < right ? -1 : 1
}

function staysByUnit(reservations: Iterable<Reservation>): Map<UnitId, Stay[]> {
  const stays: Stay[] = []
  for (const reservation of reservations) stays.push({ reservation, checkInMs: Date.parse(reservation.checkIn), checkOutMs: Date.parse(reservation.checkOut) })
  const groups = groupBy(stays, (stay) => stay.reservation.unitId)
  for (const group of groups.values()) group.sort(byCheckIn)
  return groups
}

// ---------------------------------------------------------------------------------------------------
// Contractors
// ---------------------------------------------------------------------------------------------------

function normalizeSkill(skill: string): string {
  return skill.trim().toLowerCase().replace(/[\s-]+/g, '_')
}

function serves(contractor: Contractor, buildingId: BuildingId): boolean {
  return contractor.serviceBuildingIds === 'all' || contractor.serviceBuildingIds.includes(buildingId)
}

function contractorsByAddress(contractors: Iterable<Contractor>): Map<string, Contractor> {
  const map = new Map<string, Contractor>()
  for (const contractor of contractors) {
    const address = normalizeE164(contractor.contact.addressE164)
    if (address !== undefined && !map.has(address)) map.set(address, contractor)
  }
  return map
}

// ---------------------------------------------------------------------------------------------------
// Parties
// ---------------------------------------------------------------------------------------------------

/** Lower case, without accents, ß as ss, punctuation as spaces. */
export function nameKey(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/ß/g, 'ss')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/**
 * Words that do not tell one party from another ("HV Brandl", "Frau Weiß", "... GmbH"). "guest" is how the
 * pack's situation events name a guest; it must not find the team guest_comm_de_at.
 */
const GENERIC_WORDS: ReadonlySet<string> = new Set(['gmbh', 'herr', 'frau', 'und', 'and', 'the', 'der', 'die', 'das', 'von', 'mr', 'mrs', 'ms', 'hr', 'fr', 'hv', 'co', 'guest'])

function distinctiveWords(text: string): string[] {
  return nameKey(text)
    .split(' ')
    .filter((word) => word.length >= 3 && !GENERIC_WORDS.has(word))
}

function wordsOf(text: string): Set<string> {
  return new Set(nameKey(text).split(' '))
}

/** The single candidate, or undefined when there is none or the name is ambiguous. */
function onlyOne(candidates: readonly Party[]): Party | undefined {
  return candidates.length === 1 ? candidates[0] : undefined
}

/**
 * The party a name in a message stands for. First an exact match of the name (case, accents and
 * punctuation ignored); then the one party whose name contains every distinctive word of the query; else
 * the one party whose name contains at least one of them and whose name and description together contain
 * all: "HV Brandl" finds the building management whose contact person is Petra Brandl, "Lindenhof
 * Grundbesitz GmbH (S. Weiß)" finds the owner. A partial name that fits several parties ("Hausverwaltung",
 * "Wien") or only a description ("Hofgarten" is in the owner's description) finds nobody: attributing a
 * message to the wrong owner or building management would give a stranger their authority.
 */
function findParty(parties: readonly Party[], query: string): Party | undefined {
  const key = nameKey(query)
  if (key === '') return undefined
  const exact = parties.find((party) => nameKey(party.name) === key)
  if (exact !== undefined) return exact
  const words = distinctiveWords(query)
  if (words.length === 0) return undefined
  const byName = parties.filter((party) => {
    const name = wordsOf(party.name)
    return words.every((word) => name.has(word))
  })
  if (byName.length > 0) return onlyOne(byName)
  return onlyOne(
    parties.filter((party) => {
      const name = wordsOf(party.name)
      const all = wordsOf(`${party.name} ${party.description ?? ''}`)
      return words.some((word) => name.has(word)) && words.every((word) => all.has(word))
    }),
  )
}

/** Roles that are responsible for a unit through a city as a whole. Teams and staff of a city are not. */
const CITY_RESPONSIBLE_ROLES: ReadonlySet<PartyRole> = new Set(['owner', 'building_management'])

interface UnitChain {
  unitId: string
  buildingId: string
  propertyId?: string
  city?: string
}

function chainMatches(chain: UnitChain, level: 'city' | 'property' | 'building' | 'unit', id: string): boolean {
  if (level === 'unit') return id === chain.unitId
  if (level === 'building') return id === chain.buildingId
  if (level === 'property') return chain.propertyId !== undefined && id === chain.propertyId
  return chain.city !== undefined && nameKey(id) === nameKey(chain.city)
}

// ---------------------------------------------------------------------------------------------------
// Knowledge
// ---------------------------------------------------------------------------------------------------

const SPECIFICITY = { unit: 0, building: 1, property: 2, city: 3 } as const

/**
 * The most specific link that matches the unit decides; the article applies only if that link includes.
 * At the same level an exclude wins over an include. Sorted most specific first, then newest first.
 */
function articlesFor(articles: readonly KnowledgeArticle[], chain: UnitChain): KnowledgeArticle[] {
  const applicable: { article: KnowledgeArticle; specificity: number }[] = []
  for (const article of articles) {
    const decisive = article.links
      .filter((link) => chainMatches(chain, link.level, link.id))
      .sort((left, right) => SPECIFICITY[left.level] - SPECIFICITY[right.level] || Number(left.mode === 'include') - Number(right.mode === 'include'))[0]
    if (decisive !== undefined && decisive.mode === 'include') applicable.push({ article, specificity: SPECIFICITY[decisive.level] })
  }
  return applicable
    .sort((left, right) => left.specificity - right.specificity || Date.parse(right.article.updatedAt) - Date.parse(left.article.updatedAt))
    .map((entry) => entry.article)
}

// ---------------------------------------------------------------------------------------------------
// Jobs and devices
// ---------------------------------------------------------------------------------------------------

/** Earliest first; jobs without a time last; then by id. */
function byScheduled(left: PlannedJob, right: PlannedJob): number {
  const a = left.scheduledAt === undefined ? Infinity : Date.parse(left.scheduledAt)
  const b = right.scheduledAt === undefined ? Infinity : Date.parse(right.scheduledAt)
  if (a !== b) return a < b ? -1 : 1
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

const DEVICE_STATUS_BY_KIND: Readonly<Partial<Record<DeviceEventReceived['kind'], string>>> = {
  offline: 'offline',
  unreachable: 'unreachable',
  online: 'online',
}

// ---------------------------------------------------------------------------------------------------
// The overlay
// ---------------------------------------------------------------------------------------------------

interface Live {
  reservations: Map<ReservationId, Reservation>
  guests: Map<GuestId, Guest>
  jobs: Map<string, PlannedJob>
  devices: Map<string, LockDevice>
  /** Derived from reservations; rebuilt after a change. */
  stays?: Map<UnitId, Stay[]>
}

function initialLive(base: Normalized): Live {
  return {
    reservations: byId<ReservationId, Reservation>(base.reservations),
    guests: byId<GuestId, Guest>(base.guests),
    jobs: byId<string, PlannedJob>(base.jobs),
    devices: byId<string, LockDevice>(base.lockDevices),
  }
}

function applyReservationUpserted(live: Live, payload: ReservationUpserted): void {
  live.reservations.set(payload.reservation.id, frozenCopy(payload.reservation))
  live.stays = undefined
  const guest = payload.guest
  if (guest === undefined) return
  // A stub carries no contact data; contact data known from the snapshot stays.
  const existing = live.guests.get(guest.id)
  live.guests.set(guest.id, deepFreeze({ ...structuredClone(existing), id: guest.id, displayName: guest.displayName, language: guest.language }))
}

const STATUS_BY_CHANGE: Readonly<Partial<Record<StayChanged['change'], Reservation['status']>>> = {
  arrived: 'in_house',
  departed: 'checked_out',
  no_show: 'cancelled',
}

const LIFECYCLE_BY_CHANGE: Readonly<Partial<Record<StayChanged['change'], string>>> = {
  arrived: 'during_stay',
  departed: 'post_checkout',
  no_show: 'no_show',
}

function applyStayChanged(live: Live, payload: StayChanged): void {
  const current = live.reservations.get(payload.reservationId)
  if (current === undefined) return
  const next: Reservation = structuredClone(current)
  const status = STATUS_BY_CHANGE[payload.change]
  if (status !== undefined) next.status = status
  const lifecycle = LIFECYCLE_BY_CHANGE[payload.change]
  if (lifecycle !== undefined && next.lifecycleState !== undefined) next.lifecycleState = lifecycle
  if (payload.checkIn !== undefined) next.checkIn = payload.checkIn
  if (payload.checkOut !== undefined) next.checkOut = payload.checkOut
  if (payload.checkIn !== undefined || payload.checkOut !== undefined) {
    const span = Date.parse(next.checkOut) - Date.parse(next.checkIn)
    if (!Number.isNaN(span)) next.nights = Math.max(1, Math.round(span / DAY_MS))
  }
  live.reservations.set(next.id, deepFreeze(next))
  live.stays = undefined
}

function applyJobUpdated(live: Live, payload: JobUpdated): void {
  live.jobs.set(payload.job.id, frozenCopy(payload.job))
}

function isPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
}

/** Unknown devices are ignored: the directory only tracks devices the reference data knows. */
function applyDeviceEvent(live: Live, payload: DeviceEventReceived, at: IsoTime): void {
  const current = live.devices.get(payload.deviceId)
  if (current === undefined) return
  const next: LockDevice = structuredClone(current)
  // A device report is outside input: a level that is no percentage would mislead the battery checks.
  if (isPercent(payload.batteryLevel)) next.batteryLevel = payload.batteryLevel
  next.status = DEVICE_STATUS_BY_KIND[payload.kind] ?? (current.status === 'offline' || current.status === 'unreachable' ? 'online' : current.status)
  if (payload.kind !== 'offline' && payload.kind !== 'unreachable') next.lastSeenAt = at
  live.devices.set(next.id, deepFreeze(next))
}

function applyToLive(live: Live, event: EventEnvelope): void {
  const payload = event.payload
  switch (payload.type) {
    case 'reservation.upserted':
      applyReservationUpserted(live, payload)
      return
    case 'stay.changed':
      applyStayChanged(live, payload)
      return
    case 'job.updated':
      applyJobUpdated(live, payload)
      return
    case 'device.event_received':
      applyDeviceEvent(live, payload, event.at)
      return
    default:
      return
  }
}

// ---------------------------------------------------------------------------------------------------
// The directory
// ---------------------------------------------------------------------------------------------------

/**
 * Builds the live directory from a ReferenceSnapshot (Arbio's pack) or from a plain SeedReference. For a
 * SeedReference the snapshot-only lookups (parties, articles, history, jobs, lock devices) are empty and
 * snapshotAt is the earliest check-in, or FALLBACK_SNAPSHOT_AT without reservations. Deterministic and in
 * memory; the input is neither changed nor referenced afterwards.
 */
export function createDirectory(reference: SeedReference | ReferenceSnapshot): LiveDirectory {
  const base = normalize(reference)
  const originalReservations = byId<ReservationId, Reservation>(base.reservations)
  const datedSnapshot = isSnapshot(reference)
  const buildings = byId<BuildingId, Building>(base.buildings)
  const units = byId<UnitId, Unit>(base.units)
  const contractors = byId<ContractorId, Contractor>(base.contractors)
  const unitsByBuilding = groupBy(units.values(), (unit) => unit.buildingId)
  const byAddress = contractorsByAddress(contractors.values())
  const skills = new Map([...contractors.values()].map((contractor) => [contractor.id, new Set(contractor.skills.map(normalizeSkill))]))
  const parties = [...byId<string, Party>(base.parties).values()]
  const articles = [...byId<string, KnowledgeArticle>(base.articles).values()]
  let live = initialLive(base)

  const stays = (): Map<UnitId, Stay[]> => {
    live.stays ??= staysByUnit(live.reservations.values())
    return live.stays
  }
  const activeStays = (unitId: UnitId): Stay[] => (stays().get(unitId) ?? []).filter((stay) => stay.reservation.status !== 'cancelled')

  const chainOf = (unitId: UnitId): UnitChain | undefined => {
    const unit = units.get(unitId)
    if (unit === undefined) return undefined
    const building = buildings.get(unit.buildingId)
    const chain: UnitChain = { unitId: unit.id, buildingId: unit.buildingId }
    if (building?.propertyId !== undefined) chain.propertyId = building.propertyId
    const city = building?.city ?? building?.address.city
    if (city !== undefined) chain.city = city
    return chain
  }

  return {
    getReservation: (id) => live.reservations.get(id),
    getGuest: (id) => live.guests.get(id),
    getUnit: (id) => units.get(id),
    getBuilding: (id) => buildings.get(id),
    getContractor: (id) => contractors.get(id),

    listBuildings: () => [...buildings.values()],
    listUnitsInBuilding: (id) => [...(unitsByBuilding.get(id) ?? [])],
    /** In the order of the source data; reservations added by events come last. */
    listReservations: () => [...live.reservations.values()],
    /** Every reservation of the unit, cancelled ones included, by check-in time. */
    listReservationsForUnit: (unitId) => (stays().get(unitId) ?? []).map((stay) => stay.reservation),

    nextCheckIn(unitId: UnitId, after: IsoTime): Reservation | undefined {
      const afterMs = Date.parse(after)
      return activeStays(unitId).find((stay) => stay.checkInMs > afterMs)?.reservation
    },

    previousCheckOut(unitId: UnitId, before: IsoTime): Reservation | undefined {
      const beforeMs = Date.parse(before)
      let latest: Stay | undefined
      for (const stay of activeStays(unitId)) {
        if (stay.checkOutMs <= beforeMs && (latest === undefined || stay.checkOutMs >= latest.checkOutMs)) latest = stay
      }
      return latest?.reservation
    },

    /** A skill matches regardless of case and of spaces, hyphens or underscores; a blank skill does not filter. */
    listContractors(filter: { team?: Team; buildingId?: BuildingId; skill?: string } = {}): Contractor[] {
      const { team, buildingId } = filter
      const skill = filter.skill === undefined ? '' : normalizeSkill(filter.skill)
      return [...contractors.values()].filter(
        (contractor) =>
          (team === undefined || contractor.team === team) &&
          (buildingId === undefined || serves(contractor, buildingId)) &&
          (skill === '' || skills.get(contractor.id)?.has(skill) === true),
      )
    },

    /** Compares canonical E.164 forms. If several contractors share an address, the first one wins. */
    findContractorByAddress(addressE164: string): Contractor | undefined {
      if (typeof addressE164 !== 'string') return undefined
      const address = normalizeE164(addressE164)
      return address === undefined ? undefined : byAddress.get(address)
    },

    listParties(filter: { role?: PartyRole; city?: string } = {}): Party[] {
      const city = filter.city === undefined ? undefined : nameKey(filter.city)
      return parties.filter(
        (party) =>
          (filter.role === undefined || party.role === filter.role) &&
          (city === undefined || (party.city !== undefined && nameKey(party.city) === city) || (party.scope ?? []).some((scope) => scope.level === 'city' && nameKey(scope.id) === city)),
      )
    },

    findPartyByName: (name) => (typeof name === 'string' ? findParty(parties, name) : undefined),

    partiesForUnit(unitId: UnitId): Party[] {
      const chain = chainOf(unitId)
      if (chain === undefined) return []
      return parties.filter((party) =>
        (party.scope ?? []).some((scope) => (scope.level !== 'city' || CITY_RESPONSIBLE_ROLES.has(party.role)) && chainMatches(chain, scope.level, scope.id)),
      )
    },

    listArticles(unitId: UnitId): KnowledgeArticle[] {
      const chain = chainOf(unitId)
      return chain === undefined ? [] : articlesFor(articles, chain)
    },

    conversationHistory: (id) => originalReservations.get(id)?.guestId === live.reservations.get(id)?.guestId ? [...(base.history[id] ?? [])] : [],

    listJobs(filter: { unitId?: UnitId; reservationId?: ReservationId; status?: PlannedJob['status'] }): PlannedJob[] {
      return [...live.jobs.values()]
        .filter(
          (job) =>
            (filter.unitId === undefined || job.unitId === filter.unitId) &&
            (filter.reservationId === undefined || job.reservationId === filter.reservationId) &&
            (filter.status === undefined || job.status === filter.status),
        )
        .sort(byScheduled)
    },

    getJob: (id) => live.jobs.get(id),

    /** In the order of the unit's way in (gate, house door, apartment door), then any other device of the unit. */
    listLockDevices(unitId: UnitId): LockDevice[] {
      const devices = [...live.devices.values()].filter((device) => device.unitIds.includes(unitId))
      const order = (units.get(unitId)?.checkInSteps ?? []).flatMap((step) => (step.deviceId === undefined ? [] : [step.deviceId]))
      const rank = (device: LockDevice): number => {
        const index = order.indexOf(device.id)
        return index === -1 ? order.length : index
      }
      return devices.sort((left, right) => rank(left) - rank(right))
    },

    getLockDevice: (id) => live.devices.get(id),

    snapshotAt: () => base.snapshotAt,
    snapshotGuestAt: (id, at) => datedSnapshot && Date.parse(base.snapshotAt) <= Date.parse(at) ? originalReservations.get(id)?.guestId : undefined,

    applyEvent(event: EventEnvelope): void {
      applyToLive(live, event)
    },

    reset(): void {
      live = initialLive(base)
    },
  }
}
