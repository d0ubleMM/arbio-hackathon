import type { IsoTime } from '@core/contracts'
import type { ArbioPack } from './load'
import { resolveUnit, type Sourced } from './resolve'
import {
  SENT_BY_AUTOMATIC_MESSAGE,
  SENT_BY_AUTO_REPLY,
  type JobDepartment,
  type PersonType,
  type RawAccessCode,
  type RawCheckInStep,
  type RawConversation,
  type RawJob,
  type RawKnowledgeEntry,
  type RawLockDevice,
  type RawMessage,
  type RawPerson,
  type RawPointOfContact,
  type RawReservation,
  type RawSituation,
  type RawSituationEvent,
  type RawUnit,
} from './schema'
import { daysBetween, localToIsoTime, toEpochMs, toIsoTime } from './time'
import { deepFreeze, groupBy, normalizeName } from './util'

/**
 * Lookups over the pack. Every function takes the pack first; the maps behind them are built once per pack
 * object and cached, so calling them in a loop is cheap. Results are frozen and shared: do not change them.
 *
 * Time: arrivalDate + checkInTime, departureDate + checkOutTime and a job's scheduledDate + scheduledTime
 * are local time in the city of the unit (Europe/Berlin or Europe/Vienna). They are converted once through
 * that zone and handed out as UTC instants. Instants passed in may be a Date or any ISO string with a zone.
 */

// ---------------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------------

/** A reservation with its stay as instants. */
export interface ResolvedReservation {
  reservation: RawReservation
  unit: RawUnit
  /** IANA zone of the unit's city. */
  timezone: string
  /** arrivalDate + checkInTime in the unit's zone. */
  checkIn: IsoTime
  /** departureDate + checkOutTime in the unit's zone. */
  checkOut: IsoTime
  nights: number
  /** False for cancelled, expired and no_show reservations: they do not occupy the unit. */
  active: boolean
}

/** Two active reservations booked into the same unit at the same time. */
export interface ReservationOverlap {
  unitResourceId: string
  /** The reservation that arrives first. */
  first: ResolvedReservation
  second: ResolvedReservation
  /** The time during which both are booked into the unit. */
  from: IsoTime
  to: IsoTime
  /** Nights that are booked twice. */
  nights: number
  /** HOW_WE_WORK 10: the daily double-booking check "only counts cases where both guests have paid". */
  bothPaid: boolean
}

/** A personal code of a reservation on one lock. accessCode.code is a secret. */
export interface ReservationAccessCode {
  accessCode: RawAccessCode
  device: RawLockDevice
  /** The check-in step of the reservation's unit that uses this lock (gate, house door, apartment door). */
  step?: Sourced<RawCheckInStep>
  validFrom: IsoTime
  validUntil: IsoTime
}

/** A lock device on the way into a unit, with the check-in step it belongs to. */
export interface UnitLockDevice {
  device: RawLockDevice
  step: Sourced<RawCheckInStep>
}

/** An entry of the cleaning and repair plan. */
export interface ResolvedJob {
  job: RawJob
  unit: RawUnit
  timezone: string
  /** scheduledDate + scheduledTime in the unit's zone. Undefined for a job without a date and time. */
  scheduledAt?: IsoTime
  finishedAt?: IsoTime
  /** True while the status is not_started. */
  open: boolean
  /** The assignee names, each with its people.json entry where one exists (not every name has one). */
  assignees: { name: string; person?: RawPerson }[]
}

export interface JobFilter {
  /** 'open': not_started. 'finished': finished. Omit for both. */
  state?: 'open' | 'finished'
  department?: JobDepartment
}

/** A knowledge entry that applies to a unit, with the link that makes it apply. */
export interface ApplicableKnowledge {
  entry: RawKnowledgeEntry
  via: { layer: 'unit' | 'property' | 'city'; resourceId: string; linkMode: string }
}

export interface KnowledgeFilter {
  /** Only entries the automatic replies may use. */
  aiEligibleOnly?: boolean
  /** Also entries whose status is not "published". */
  includeUnpublished?: boolean
}

/**
 * Who wrote a message (README, "Useful values"): sentBy null is the guest, "Auto-reply" is the automatic
 * replies, "Arbio (automatic message)" is the booking confirmation and the check-in message, anything else
 * is a colleague.
 */
export type MessageAuthorKind = 'guest' | 'auto_reply' | 'automatic_message' | 'colleague'

export interface MessageAuthor {
  kind: MessageAuthorKind
  /** sentBy as written. Absent for guests. */
  name?: string
  /** The people.json entry of a colleague or of the Auto-reply tool. */
  person?: RawPerson
}

/** An internal team or a cleaning partner with its people. */
export interface ArbioTeam {
  team: RawPerson
  /** 'cleaning_partner': a team whose members are cleaners (CleanCrew Berlin, Sauber & Co Wien). */
  kind: 'internal' | 'cleaning_partner'
  /** attributes.availability as written, e.g. "Mon to Fri 08:00 to 18:00. Weekend: on call." */
  availability?: string
  city?: string
  members: RawPerson[]
}

/** One "what can still happen" event of a situation. */
export interface SituationEvent {
  situationId: string
  at: IsoTime
  /** README: events whose text starts with "If" only happen if someone acts, or does not. */
  conditional: boolean
  event: RawSituationEvent
}

/** Everybody the pack knows under an e-mail address. */
export interface AddressOwner {
  people: RawPerson[]
  /** Points of contact of properties and units: owner, building management, Arbio property manager. */
  contacts: Sourced<RawPointOfContact>[]
}

// ---------------------------------------------------------------------------------------------------
// The cached maps
// ---------------------------------------------------------------------------------------------------

interface PackIndex {
  reservationsById: Map<string, ResolvedReservation>
  /** Sorted by check-in. */
  reservationsByUnit: Map<string, ResolvedReservation[]>
  conversationsByReservation: Map<string, RawConversation[]>
  accessCodesByReservation: Map<string, RawAccessCode[]>
  devicesById: Map<string, RawLockDevice>
  jobsByUnit: Map<string, ResolvedJob[]>
  jobsByReservation: Map<string, ResolvedJob[]>
  peopleById: Map<string, RawPerson>
  peopleByName: Map<string, RawPerson>
}

const INACTIVE_STATES: ReadonlySet<string> = new Set(['cancelled', 'expired', 'no_show'])

const packIndexes = new WeakMap<ArbioPack, PackIndex>()

function byInstant<T>(instantOf: (item: T) => IsoTime | undefined, tieOf: (item: T) => string | number) {
  return (left: T, right: T): number => {
    const a = instantOf(left)
    const b = instantOf(right)
    if (a !== b) {
      if (a === undefined) return 1
      if (b === undefined) return -1
      return a < b ? -1 : 1
    }
    const tieA = tieOf(left)
    const tieB = tieOf(right)
    return tieA === tieB ? 0 : tieA < tieB ? -1 : 1
  }
}

function resolveReservation(pack: ArbioPack, reservation: RawReservation): ResolvedReservation {
  const { unit, timezone } = resolveUnit(pack, reservation.unitResourceId)
  return {
    reservation,
    unit,
    timezone,
    checkIn: localToIsoTime(reservation.arrivalDate, reservation.checkInTime, timezone),
    checkOut: localToIsoTime(reservation.departureDate, reservation.checkOutTime, timezone),
    nights: daysBetween(reservation.arrivalDate, reservation.departureDate),
    active: !INACTIVE_STATES.has(reservation.lifecycleState),
  }
}

function resolveJob(pack: ArbioPack, job: RawJob, peopleByName: Map<string, RawPerson>): ResolvedJob {
  const { unit, timezone } = resolveUnit(pack, job.unitResourceId)
  const resolved: ResolvedJob = {
    job,
    unit,
    timezone,
    open: job.status === 'not_started',
    assignees: job.assignees.map((name) => {
      const person = peopleByName.get(normalizeName(name))
      return person === undefined ? { name } : { name, person }
    }),
  }
  if (job.scheduledDate !== null && job.scheduledTime !== null) resolved.scheduledAt = localToIsoTime(job.scheduledDate, job.scheduledTime, timezone)
  if (job.finishedAt !== null) resolved.finishedAt = toIsoTime(job.finishedAt)
  return resolved
}

function indexOf(pack: ArbioPack): PackIndex {
  const cached = packIndexes.get(pack)
  if (cached !== undefined) return cached

  const peopleById = new Map(pack.people.map((person) => [person._id, person]))
  const peopleByName = new Map(pack.people.map((person) => [normalizeName(person.name), person]))

  const reservations = pack.reservations.map((reservation) => resolveReservation(pack, reservation))
  const reservationsByUnit = groupBy(reservations, (entry) => entry.reservation.unitResourceId)
  for (const list of reservationsByUnit.values()) list.sort(byInstant<ResolvedReservation>((entry) => entry.checkIn, (entry) => entry.reservation.resourceId))

  const jobs = pack.jobs.map((job) => resolveJob(pack, job, peopleByName))
  const jobOrder = byInstant<ResolvedJob>((entry) => entry.scheduledAt, (entry) => entry.job.jobId)
  const jobsByUnit = groupBy(jobs, (entry) => entry.job.unitResourceId)
  for (const list of jobsByUnit.values()) list.sort(jobOrder)
  const jobsByReservation = groupBy(
    jobs.filter((entry) => entry.job.reservationResourceId !== null),
    (entry) => entry.job.reservationResourceId ?? '',
  )
  for (const list of jobsByReservation.values()) list.sort(jobOrder)

  const conversationsByReservation = groupBy(pack.conversations, (conversation) => conversation.reservationResourceId)
  for (const list of conversationsByReservation.values()) list.sort((left, right) => toEpochMs(right.latestActivityAt) - toEpochMs(left.latestActivityAt))

  // The entries are handed out to callers and shared between them, so they are frozen. The lists inside
  // the maps stay private: the functions below return copies.
  for (const entry of reservations) deepFreeze(entry)
  for (const entry of jobs) deepFreeze(entry)

  const index: PackIndex = {
    reservationsById: new Map(reservations.map((entry) => [entry.reservation.resourceId, entry])),
    reservationsByUnit,
    conversationsByReservation,
    accessCodesByReservation: groupBy(pack.accessCodes, (code) => code.reservationResourceId),
    devicesById: new Map(pack.lockDevices.map((device) => [device.resourceId, device])),
    jobsByUnit,
    jobsByReservation,
    peopleById,
    peopleByName,
  }
  packIndexes.set(pack, index)
  return index
}

// ---------------------------------------------------------------------------------------------------
// Reservations
// ---------------------------------------------------------------------------------------------------

export function getReservation(pack: ArbioPack, reservationResourceId: string): ResolvedReservation | undefined {
  return indexOf(pack).reservationsById.get(reservationResourceId)
}

/** Every reservation of the pack with its stay as instants, in file order. */
export function allReservations(pack: ArbioPack): ResolvedReservation[] {
  const index = indexOf(pack)
  return pack.reservations.flatMap((reservation) => index.reservationsById.get(reservation.resourceId) ?? [])
}

/**
 * The reservations of a unit sorted by arrival. Includes cancelled ones (look at active) unless activeOnly
 * is set. An unknown unit has none.
 */
export function reservationsOfUnit(pack: ArbioPack, unitResourceId: string, options: { activeOnly?: boolean } = {}): ResolvedReservation[] {
  const all = indexOf(pack).reservationsByUnit.get(unitResourceId) ?? []
  return options.activeOnly === true ? all.filter((entry) => entry.active) : [...all]
}

/**
 * The active reservations whose stay contains the instant, both ends included, sorted by arrival. More
 * than one means the unit is double booked at that moment.
 *
 * The end is included because the pack does the same: the reservation that checks out exactly at the
 * snapshot time (10:00 in Vienna) is still "during_stay" and its door codes are still "active".
 */
export function reservationsInUnitAt(pack: ArbioPack, unitResourceId: string, instant: Date | string): ResolvedReservation[] {
  const at = toEpochMs(instant)
  return reservationsOfUnit(pack, unitResourceId, { activeOnly: true }).filter((entry) => toEpochMs(entry.checkIn) <= at && at <= toEpochMs(entry.checkOut))
}

/**
 * The reservation that is in the unit at the instant according to the booked dates. If the unit is double
 * booked at that moment this is the one that arrived first; reservationsInUnitAt returns all of them.
 */
export function reservationInUnitAt(pack: ArbioPack, unitResourceId: string, instant: Date | string): ResolvedReservation | undefined {
  return reservationsInUnitAt(pack, unitResourceId, instant)[0]
}

/** The first active reservation of the unit whose check-in is after the instant. */
export function nextArrivalAfter(pack: ArbioPack, unitResourceId: string, instant: Date | string): ResolvedReservation | undefined {
  const at = toEpochMs(instant)
  return reservationsOfUnit(pack, unitResourceId, { activeOnly: true }).find((entry) => toEpochMs(entry.checkIn) > at)
}

/** The last active reservation of the unit whose check-out is at or before the instant. */
export function previousDepartureBefore(pack: ArbioPack, unitResourceId: string, instant: Date | string): ResolvedReservation | undefined {
  const at = toEpochMs(instant)
  const departed = reservationsOfUnit(pack, unitResourceId, { activeOnly: true }).filter((entry) => toEpochMs(entry.checkOut) <= at)
  let last: ResolvedReservation | undefined
  for (const entry of departed) {
    if (last === undefined || entry.checkOut >= last.checkOut) last = entry
  }
  return last
}

/**
 * Double bookings: pairs of active reservations in the same unit whose stays overlap. Without a unit id,
 * all units are checked. A departure and an arrival on the same day do not overlap (check-out is in the
 * morning, check-in at 15:00).
 */
export function overlappingReservations(pack: ArbioPack, unitResourceId?: string): ReservationOverlap[] {
  const unitIds = unitResourceId === undefined ? pack.units.map((unit) => unit.resourceId) : [unitResourceId]
  const overlaps: ReservationOverlap[] = []
  for (const unitId of unitIds) {
    const stays = reservationsOfUnit(pack, unitId, { activeOnly: true })
    stays.forEach((first, position) => {
      for (const second of stays.slice(position + 1)) {
        if (first.checkIn < second.checkOut && second.checkIn < first.checkOut) {
          const laterArrival = first.reservation.arrivalDate > second.reservation.arrivalDate ? first.reservation.arrivalDate : second.reservation.arrivalDate
          const earlierDeparture = first.reservation.departureDate < second.reservation.departureDate ? first.reservation.departureDate : second.reservation.departureDate
          overlaps.push({
            unitResourceId: unitId,
            first,
            second,
            from: first.checkIn > second.checkIn ? first.checkIn : second.checkIn,
            to: first.checkOut < second.checkOut ? first.checkOut : second.checkOut,
            nights: Math.max(0, daysBetween(laterArrival, earlierDeparture)),
            bothPaid: first.reservation.paymentState === 'paid' && second.reservation.paymentState === 'paid',
          })
        }
      }
    })
  }
  return overlaps
}

/** The reservations that are in house at the snapshot according to the pack itself (lifecycleState during_stay). */
export function inHouseAtSnapshot(pack: ArbioPack): ResolvedReservation[] {
  return allReservations(pack).filter((entry) => entry.reservation.lifecycleState === 'during_stay')
}

// ---------------------------------------------------------------------------------------------------
// Locks and access codes
// ---------------------------------------------------------------------------------------------------

export function findLockDevice(pack: ArbioPack, smartLockResourceId: string): RawLockDevice | undefined {
  return indexOf(pack).devicesById.get(smartLockResourceId)
}

/**
 * The lock devices on the way into a unit, in the order of its check-in steps (gate, house door, apartment
 * door). Steps without a device (keys, key boxes, plain keypads) are not listed; resolveUnit has all steps.
 */
export function lockDevicesOfUnit(pack: ArbioPack, unitResourceId: string): UnitLockDevice[] {
  const index = indexOf(pack)
  const devices: UnitLockDevice[] = []
  for (const step of resolveUnit(pack, unitResourceId).checkInSteps) {
    const deviceId = step.value.lock.smartLockResourceId
    const device = deviceId === null ? undefined : index.devicesById.get(deviceId)
    if (device !== undefined) devices.push({ device, step })
  }
  return devices
}

/** The units that are reached through a lock: one for an apartment lock, several for a gate or house door. */
export function unitsOfLockDevice(pack: ArbioPack, smartLockResourceId: string): RawUnit[] {
  return pack.units.filter((unit) => lockDevicesOfUnit(pack, unit.resourceId).some((entry) => entry.device.resourceId === smartLockResourceId))
}

/**
 * The personal codes of a reservation, one per lock, in the order of the unit's check-in steps.
 * The codes are secrets: resolve them at the moment of delivery and never store or log them.
 * The pack only holds codes for stays that end on or after 25 November 2026 in units with smart locks.
 */
export function accessCodesOfReservation(pack: ArbioPack, reservationResourceId: string): ReservationAccessCode[] {
  const index = indexOf(pack)
  const reservation = index.reservationsById.get(reservationResourceId)
  if (reservation === undefined) return []
  const steps = resolveUnit(pack, reservation.reservation.unitResourceId).checkInSteps
  const position = (code: ReservationAccessCode): number => {
    const at = code.step === undefined ? -1 : steps.indexOf(code.step)
    return at === -1 ? steps.length : at
  }
  const codes: ReservationAccessCode[] = []
  for (const accessCode of index.accessCodesByReservation.get(reservationResourceId) ?? []) {
    const device = index.devicesById.get(accessCode.smartLockResourceId)
    if (device === undefined) continue
    const step = steps.find((candidate) => candidate.value.lock.smartLockResourceId === device.resourceId)
    const entry: ReservationAccessCode = { accessCode, device, validFrom: toIsoTime(accessCode.validFrom), validUntil: toIsoTime(accessCode.validUntil) }
    if (step !== undefined) entry.step = step
    codes.push(entry)
  }
  return codes.sort((left, right) => position(left) - position(right))
}

// ---------------------------------------------------------------------------------------------------
// The cleaning and repair plan
// ---------------------------------------------------------------------------------------------------

function matches(entry: ResolvedJob, filter: JobFilter): boolean {
  if (filter.state === 'open' && !entry.open) return false
  if (filter.state === 'finished' && entry.open) return false
  return filter.department === undefined || entry.job.department === filter.department
}

/** The jobs of a unit, earliest first; jobs without a date come last. */
export function jobsOfUnit(pack: ArbioPack, unitResourceId: string, filter: JobFilter = {}): ResolvedJob[] {
  return (indexOf(pack).jobsByUnit.get(unitResourceId) ?? []).filter((entry) => matches(entry, filter))
}

/** The jobs that carry the reservation's id: its departure cleaning and what was opened during the stay. */
export function jobsOfReservation(pack: ArbioPack, reservationResourceId: string, filter: JobFilter = {}): ResolvedJob[] {
  return (indexOf(pack).jobsByReservation.get(reservationResourceId) ?? []).filter((entry) => matches(entry, filter))
}

/**
 * The departure cleaning of a reservation: the housekeeping job that carries its id and is planned for its
 * departure date. Other housekeeping jobs of the stay ("Extra cleaning", "Cleaner back") are on other days.
 * Cancelled reservations and three old stays of the pack have none.
 */
export function departureCleaningOf(pack: ArbioPack, reservationResourceId: string): ResolvedJob | undefined {
  const reservation = getReservation(pack, reservationResourceId)
  if (reservation === undefined) return undefined
  return jobsOfReservation(pack, reservationResourceId, { department: 'housekeeping' }).find((entry) => entry.job.scheduledDate === reservation.reservation.departureDate)
}

/** Every job of the plan, in file order. */
export function allJobs(pack: ArbioPack, filter: JobFilter = {}): ResolvedJob[] {
  const index = indexOf(pack)
  const byId = new Map<number, ResolvedJob>()
  for (const list of index.jobsByUnit.values()) for (const entry of list) byId.set(entry.job.jobId, entry)
  return pack.jobs.flatMap((job) => byId.get(job.jobId) ?? []).filter((entry) => matches(entry, filter))
}

// ---------------------------------------------------------------------------------------------------
// Knowledge
// ---------------------------------------------------------------------------------------------------

const KNOWLEDGE_SPECIFICITY = { unit: 0, property: 1, city: 2 } as const

/**
 * The knowledge entries that apply to a unit through a link to the unit, to its property or to its city.
 *
 * linkMode: every link of the pack says "include" and the pack does not document other modes. The rule
 * used here: the most specific link that matches the unit decides, and the entry applies only if that link
 * says "include". A link with any other mode on the unit therefore switches off an entry that is included
 * for the whole property. That reading of non-include modes is an assumption.
 *
 * Sorted most specific first (unit, property, city), then newest revision first. Entries without links
 * (see unlinkedKnowledge) belong to no unit and are not returned.
 */
export function knowledgeForUnit(pack: ArbioPack, unitResourceId: string, filter: KnowledgeFilter = {}): ApplicableKnowledge[] {
  const { unit, property, city } = resolveUnit(pack, unitResourceId)
  const chain: ReadonlySet<string> = new Set([unit.resourceId, property.resourceId, city.resourceId])
  const applicable: ApplicableKnowledge[] = []
  for (const entry of pack.knowledge) {
    if (filter.includeUnpublished !== true && entry.status !== 'published') continue
    if (filter.aiEligibleOnly === true && !entry.aiEligible) continue
    const matching = entry.links
      .filter((link) => chain.has(link.resourceId))
      // Most specific first; at the same level a link that does not include wins over one that does.
      .sort((left, right) => KNOWLEDGE_SPECIFICITY[left.resourceType] - KNOWLEDGE_SPECIFICITY[right.resourceType] || Number(left.linkMode === 'include') - Number(right.linkMode === 'include'))
    const decisive = matching[0]
    if (decisive === undefined || decisive.linkMode !== 'include') continue
    applicable.push({ entry, via: { layer: decisive.resourceType, resourceId: decisive.resourceId, linkMode: decisive.linkMode } })
  }
  return applicable.sort(
    (left, right) =>
      KNOWLEDGE_SPECIFICITY[left.via.layer] - KNOWLEDGE_SPECIFICITY[right.via.layer] ||
      toEpochMs(right.entry.latestRevision.createdAt) - toEpochMs(left.entry.latestRevision.createdAt),
  )
}

/** Entries that are linked to nothing: internal notes that apply to no unit in particular. */
export function unlinkedKnowledge(pack: ArbioPack): RawKnowledgeEntry[] {
  return pack.knowledge.filter((entry) => entry.links.length === 0)
}

// ---------------------------------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------------------------------

/** The conversations of a reservation, the one with the latest activity first. The pack has at most one. */
export function conversationsOfReservation(pack: ArbioPack, reservationResourceId: string): RawConversation[] {
  return [...(indexOf(pack).conversationsByReservation.get(reservationResourceId) ?? [])]
}

/** The conversation of a reservation (the one with the latest activity, should there ever be several). */
export function conversationOfReservation(pack: ArbioPack, reservationResourceId: string): RawConversation | undefined {
  return indexOf(pack).conversationsByReservation.get(reservationResourceId)?.[0]
}

/**
 * Who wrote a message: the guest, one of the two automatic senders, or a colleague.
 * sentBy was added to the pack for convenience and does not exist in Arbio's own schema; an outgoing
 * message without it is told apart by isAutomation alone.
 */
export function messageAuthor(pack: ArbioPack, message: Pick<RawMessage, 'sentBy' | 'isIncoming' | 'isAutomation'>): MessageAuthor {
  if (message.isIncoming) return { kind: 'guest' }
  if (message.sentBy === null) return { kind: message.isAutomation ? 'automatic_message' : 'colleague' }
  const person = indexOf(pack).peopleByName.get(normalizeName(message.sentBy))
  const kind: MessageAuthorKind = message.sentBy === SENT_BY_AUTO_REPLY ? 'auto_reply' : message.sentBy === SENT_BY_AUTOMATIC_MESSAGE ? 'automatic_message' : 'colleague'
  return person === undefined ? { kind, name: message.sentBy } : { kind, name: message.sentBy, person }
}

// ---------------------------------------------------------------------------------------------------
// People and teams
// ---------------------------------------------------------------------------------------------------

export function personById(pack: ArbioPack, id: string): RawPerson | undefined {
  return indexOf(pack).peopleById.get(id)
}

/** Looks a person, company or team up by name, ignoring case and accents ("Dario Lukic" finds "Dario Lukić"). */
export function personByName(pack: ArbioPack, name: string): RawPerson | undefined {
  return indexOf(pack).peopleByName.get(normalizeName(name))
}

export function peopleByType(pack: ArbioPack, type: PersonType): RawPerson[] {
  return pack.people.filter((person) => person.type === type)
}

/**
 * The teams with their availability text and their members: the six internal teams (employees point to
 * them through parent) and the two cleaning partners (cleaners point to them).
 */
export function teams(pack: ArbioPack): ArbioTeam[] {
  return peopleByType(pack, 'Team').map((team) => {
    const members = pack.people.filter((person) => person.parent === team._id)
    const entry: ArbioTeam = { team, kind: members.some((member) => member.type === 'Cleaner') ? 'cleaning_partner' : 'internal', members }
    if (team.attributes.availability !== undefined) entry.availability = team.attributes.availability
    if (team.attributes.city !== undefined) entry.city = team.attributes.city
    return entry
  })
}

/** The team of an employee or the cleaning partner of a cleaner. */
export function teamOf(pack: ArbioPack, person: Pick<RawPerson, 'parent'>): RawPerson | undefined {
  return person.parent === null ? undefined : indexOf(pack).peopleById.get(person.parent)
}

/**
 * Everybody the pack knows under an e-mail address: people.json contacts and the points of contact of
 * properties and units. E-mails are not linked to anything by id; the sender's address is the one
 * structured way to tell which owner, building management or technician a mail comes from.
 */
export function whoHasEmailAddress(pack: ArbioPack, address: string): AddressOwner {
  const wanted = address.trim().toLowerCase()
  const people = pack.people.filter((person) => person.contacts.some((contact) => contact.type === 'email' && contact.value.toLowerCase() === wanted))
  const contacts: Sourced<RawPointOfContact>[] = []
  for (const node of [...pack.properties, ...pack.units]) {
    for (const contact of node.pointOfContacts) {
      if (contact.email.toLowerCase() === wanted) contacts.push({ layer: node.layer, resourceId: node.resourceId, value: contact })
    }
  }
  return { people, contacts }
}

// ---------------------------------------------------------------------------------------------------
// Situations
// ---------------------------------------------------------------------------------------------------

export function findSituation(pack: ArbioPack, situationId: string): RawSituation | undefined {
  return pack.situations.find((situation) => situation.id === situationId)
}

/**
 * The "what can still happen" events in the order in which they happen, of one situation or of all.
 * Events at the same time keep the order of the file.
 */
export function situationEvents(pack: ArbioPack, situationId?: string): SituationEvent[] {
  const events: SituationEvent[] = []
  for (const situation of pack.situations) {
    if (situationId !== undefined && situation.id !== situationId) continue
    for (const event of situation.whatCanStillHappen) {
      events.push({ situationId: situation.id, at: toIsoTime(event.at), conditional: /^if\b/i.test(event.text.trim()), event })
    }
  }
  return events.sort((left, right) => (left.at === right.at ? 0 : left.at < right.at ? -1 : 1))
}
