import {
  asId,
  type ContractorId,
  type HistoryMessage,
  type KnowledgeArticle,
  type LockDevice,
  type Party,
  type PartyRole,
  type PlannedJob,
  type ReferenceSnapshot,
  type ReservationId,
  type SecretName,
  type StaffId,
  type Team,
  type UnitId,
} from '@core/contracts'
import { allJobs, allReservations, messageAuthor, teamOf, unitsOfLockDevice, type ResolvedJob } from './indexes'
import { DEFAULT_PACK_DIR, loadArbioPack, type ArbioPack } from './load'
import { resolveAllUnits } from './resolve'
import type { RawLockDevice, RawPerson, RawPointOfContact } from './schema'
import { createScrubber, packSecrets } from './secrets'
import { toIsoTime, toEpochMs } from './time'
import { contractorProfiles, teamOfArbioTeam, toBuilding, toE164, toGuest, toReservation, toUnit, type SeedReferenceOptions } from './to-reference'
import { normalizeName, slugify } from './util'

/**
 * Arbio's pack as our ReferenceSnapshot: everything the company knows at 28 November 2026, 10:00, mapped
 * into the contract's reference model. Secret values exist only in `secrets`; every free text that is
 * mapped (notes, check-in steps, attributes, knowledge, history, job notes, party descriptions) has them
 * replaced by placeholders such as "[DOOR_CODE]".
 *
 * City level scopes and links use the city's name as the pack writes it ("Berlin", "Wien"), the same value
 * as Building.city, because the contract's Building carries no city id.
 */

type Scrub = (text: string) => string

// ---------------------------------------------------------------------------------------------------
// Parties
// ---------------------------------------------------------------------------------------------------

function roleOf(pack: ArbioPack, person: RawPerson): PartyRole {
  switch (person.type) {
    case 'Team':
      return pack.people.some((member) => member.parent === person._id && member.type === 'Cleaner') ? 'cleaning_partner' : 'team'
    case 'Employee':
      return 'staff'
    case 'Technician':
      return 'technician'
    case 'Cleaner':
      return 'cleaner'
    case 'Owner':
      return 'owner'
    case 'Tool':
    case 'System':
      return 'system'
  }
}

function teamOfPerson(pack: ArbioPack, person: RawPerson): Team | undefined {
  if (person.type === 'Team') return teamOfArbioTeam(pack, person)
  if (person.type === 'Employee') {
    const team = teamOf(pack, person)
    return team === undefined ? undefined : teamOfArbioTeam(pack, team)
  }
  return undefined
}

function contactName(contact: RawPointOfContact): string {
  return `${contact.firstName} ${contact.lastName}`.trim()
}

/** The name an address writes under in the shared mailbox, e.g. "Kanalbogen Hausverwaltung". */
function senderNameOf(pack: ArbioPack, email: string): string | undefined {
  const wanted = email.trim().toLowerCase()
  return pack.emails.find((mail) => mail.from.email.toLowerCase() === wanted)?.from.name
}

type Scope = NonNullable<Party['scope']>[number]

interface ContactSighting {
  contact: RawPointOfContact
  scope: Scope
  propertyName: string
}

/** Every point of contact of a property or unit, with where it applies. */
function contactSightings(pack: ArbioPack): ContactSighting[] {
  const out: ContactSighting[] = []
  for (const property of pack.properties) {
    for (const contact of property.pointOfContacts) out.push({ contact, scope: { level: 'property', id: property.resourceId }, propertyName: property.profile.name })
  }
  for (const resolved of resolveAllUnits(pack)) {
    for (const contact of resolved.unit.pointOfContacts) {
      out.push({ contact, scope: { level: 'unit', id: resolved.unit.resourceId }, propertyName: resolved.property.profile.name })
    }
  }
  return out
}

function addScope(party: Party, scope: Scope): void {
  const scopes = party.scope ?? []
  if (!scopes.some((existing) => existing.level === scope.level && existing.id === scope.id)) scopes.push(scope)
  party.scope = scopes
}

/** The people.json entry a point of contact stands for: same e-mail, or the same name. */
function personOfContact(pack: ArbioPack, contact: RawPointOfContact): RawPerson | undefined {
  const email = contact.email.toLowerCase()
  const byEmail = pack.people.find((person) => person.contacts.some((entry) => entry.type === 'email' && entry.value.toLowerCase() === email))
  if (byEmail !== undefined) return byEmail
  const names = new Set([normalizeName(contactName(contact)), normalizeName(contact.lastName)])
  return pack.people.find((person) => names.has(normalizeName(person.name)))
}

/**
 * The colleague who holds the night phone ("Night phone 23:00 to 07:00"), with that number. The contract's
 * Party has no contact field, so the number rides along as an extra property; the decision module reads it
 * (src/core/decision/night-phone.ts) for the one text that needs it: a locked-out guest at night. Like every
 * number of the pack it is invented.
 */
export interface NightPhoneParty extends Party {
  nightPhoneE164: string
}

const HOLDS_NIGHT_PHONE = /\bnight phone\b/i

function nightPhoneOf(person: RawPerson): string | undefined {
  if (person.type !== 'Employee' || !HOLDS_NIGHT_PHONE.test(person.attributes.availability ?? '')) return undefined
  return person.contacts.filter((contact) => contact.type === 'phone').map((contact) => toE164(contact.value)).find((phone) => phone !== undefined)
}

function personParty(pack: ArbioPack, person: RawPerson, contractorIds: ReadonlySet<string>, scrub: Scrub): Party {
  const nightPhoneE164 = nightPhoneOf(person)
  const base: Party = { id: person._id, name: person.name, role: roleOf(pack, person), languages: [...(person.attributes.languages ?? [])] }
  const withPhone: NightPhoneParty | undefined = nightPhoneE164 === undefined ? undefined : { ...base, nightPhoneE164 }
  const party: Party = withPhone ?? base
  const team = teamOfPerson(pack, person)
  if (team !== undefined) party.team = team
  if (person.description !== null && person.description.trim() !== '') party.description = scrub(person.description)
  if (person.attributes.city !== undefined) party.city = person.attributes.city
  if (person.attributes.availability !== undefined) party.availabilityText = scrub(person.attributes.availability)
  if (person.attributes.city !== undefined && party.role !== 'staff') addScope(party, { level: 'city', id: person.attributes.city })
  if (contractorIds.has(person._id)) party.contractorId = asId<ContractorId>(person._id)
  return party
}

/** A building management or owner that only exists as a point of contact. */
function contactParty(pack: ArbioPack, sighting: ContactSighting): Party {
  const { contact } = sighting
  const person = contactName(contact)
  const name = senderNameOf(pack, contact.email) ?? person
  const role: PartyRole = contact.type === 'owner' ? 'owner' : contact.type === 'property_manager_external' ? 'building_management' : 'staff'
  const what = role === 'building_management' ? 'Building management (Hausverwaltung)' : role === 'owner' ? 'Owner' : 'Arbio property manager'
  const description = name === person ? `${what} of ${sighting.propertyName}.` : `${what} of ${sighting.propertyName}. Contact person: ${person}.`
  return { id: `poc-${slugify(name)}`, name, role, description, languages: [] }
}

/**
 * Every people.json entry, plus owners and building management found only in the points of contact of
 * properties and units. A point of contact that is a people.json entry (an owner, Arbio's property manager)
 * adds its scope to that entry instead of creating a second party.
 */
export function partiesOf(pack: ArbioPack, contractorIds: ReadonlySet<string>, scrub: Scrub): Party[] {
  const parties = pack.people.map((person) => personParty(pack, person, contractorIds, scrub))
  const byId = new Map(parties.map((party) => [party.id, party]))
  for (const sighting of contactSightings(pack)) {
    const person = personOfContact(pack, sighting.contact)
    const existing = person === undefined ? undefined : byId.get(person._id)
    if (existing !== undefined) {
      addScope(existing, sighting.scope)
      continue
    }
    const party = contactParty(pack, sighting)
    const known = byId.get(party.id)
    if (known !== undefined) {
      addScope(known, sighting.scope)
      continue
    }
    addScope(party, sighting.scope)
    parties.push(party)
    byId.set(party.id, party)
  }
  return parties
}

// ---------------------------------------------------------------------------------------------------
// Knowledge, history, jobs, locks
// ---------------------------------------------------------------------------------------------------

/** City links point to the city's name (see the note at the top of this file). */
export function articlesOf(pack: ArbioPack, scrub: Scrub): KnowledgeArticle[] {
  const cityName = new Map(pack.cities.map((city) => [city.resourceId, city.city]))
  return pack.knowledge.map((entry) => {
    const revision = entry.latestRevision
    const article: KnowledgeArticle = {
      id: entry.resourceId,
      title: scrub(revision.title),
      bodyMarkdown: scrub(revision.bodyMarkdown),
      tags: [...revision.tags],
      status: entry.status,
      aiEligible: entry.aiEligible,
      updatedAt: toIsoTime(revision.createdAt),
      authorPartyId: revision.createdBy,
      links: entry.links.map((link) => ({
        level: link.resourceType,
        id: link.resourceType === 'city' ? (cityName.get(link.resourceId) ?? link.resourceId) : link.resourceId,
        mode: link.linkMode === 'include' ? 'include' : 'exclude',
      })),
    }
    return article
  })
}

function historyFrom(pack: ArbioPack, message: Parameters<typeof messageAuthor>[1]): HistoryMessage['from'] {
  const author = messageAuthor(pack, message)
  if (author.kind === 'guest') return 'guest'
  return author.kind === 'colleague' ? 'staff' : 'automation'
}

/** Guest conversations by reservation, every conversation of a reservation together, oldest message first. */
export function historyOf(pack: ArbioPack, scrub: Scrub): ReferenceSnapshot['history'] {
  const history: ReferenceSnapshot['history'] = {}
  for (const conversation of pack.conversations) {
    const reservationId = asId<ReservationId>(conversation.reservationResourceId)
    const messages = history[reservationId] ?? []
    for (const message of conversation.messages) {
      const entry: HistoryMessage = {
        at: toIsoTime(message.date),
        from: historyFrom(pack, message),
        text: scrub(message.body),
        channel: conversation.type,
        attachments: message.attachments.map((attachment) => scrub(`${attachment.type}: ${attachment.description}`)),
      }
      if (message.sentBy !== null) entry.sentBy = message.sentBy
      messages.push(entry)
    }
    history[reservationId] = messages
  }
  for (const messages of Object.values(history)) messages?.sort((left, right) => toEpochMs(left.at) - toEpochMs(right.at))
  return history
}

/** The job's jobId as a string is its id. */
export function toPlannedJob(entry: ResolvedJob, scrub: Scrub): PlannedJob {
  const { job } = entry
  const planned: PlannedJob = {
    id: String(job.jobId),
    unitId: asId<UnitId>(job.unitResourceId),
    department: job.department,
    name: scrub(job.name),
    status: job.status,
    assignees: [...job.assignees],
  }
  if (job.reservationResourceId !== null) planned.reservationId = asId<ReservationId>(job.reservationResourceId)
  if (entry.scheduledAt !== undefined) planned.scheduledAt = entry.scheduledAt
  if (entry.finishedAt !== undefined) planned.finishedAt = entry.finishedAt
  if (job.notes !== null && job.notes.trim() !== '') planned.notes = scrub(job.notes)
  return planned
}

export function toLockDevice(pack: ArbioPack, device: RawLockDevice): LockDevice {
  const mapped: LockDevice = {
    id: device.resourceId,
    name: device.name,
    provider: device.provider,
    kind: device.type,
    unitIds: unitsOfLockDevice(pack, device.resourceId).map((unit) => asId<UnitId>(unit.resourceId)),
    status: device.status,
    lastSeenAt: toIsoTime(device.lastSeenAt),
  }
  if (device.batteryLevel !== null) mapped.batteryLevel = device.batteryLevel
  return mapped
}

// ---------------------------------------------------------------------------------------------------
// The snapshot
// ---------------------------------------------------------------------------------------------------

/** Maps an already loaded pack. Pure apart from what the pack holds. */
export function toReferenceSnapshot(pack: ArbioPack, options: SeedReferenceOptions = {}): ReferenceSnapshot {
  const { secrets, scrubValues } = packSecrets(pack)
  const scrub = createScrubber(scrubValues)
  const secretNamesByUnit = new Map<string, SecretName[]>()
  for (const entry of secrets) secretNamesByUnit.set(entry.unitId, [...(secretNamesByUnit.get(entry.unitId) ?? []), entry.name])

  const profiles = contractorProfiles(pack, options)
  const contractorIds = new Set<string>(profiles.map((profile) => profile.contractor.id))
  const stays = allReservations(pack)

  return {
    snapshotAt: pack.snapshotAt,
    buildings: pack.buildings.map((building) => toBuilding(pack, building, scrub)),
    units: resolveAllUnits(pack).map((resolved) => toUnit(resolved, secretNamesByUnit.get(resolved.unit.resourceId) ?? [], scrub)),
    guests: stays.map(toGuest),
    reservations: stays.map(toReservation),
    contractors: profiles.map((profile) => profile.contractor),
    secrets,
    staff: pack.people.filter((person) => person.type === 'Employee').map((person) => ({ id: asId<StaffId>(person._id), name: person.name })),
    parties: partiesOf(pack, contractorIds, scrub),
    articles: articlesOf(pack, scrub),
    history: historyOf(pack, scrub),
    jobs: allJobs(pack).map((entry) => toPlannedJob(entry, scrub)),
    lockDevices: pack.lockDevices.map((device) => toLockDevice(pack, device)),
  }
}

/**
 * Loads, validates and maps Arbio's data pack (manifest '@data/arbio'). dir defaults to
 * data/arbio-pack/data of this repository; a relative dir is resolved against the working directory.
 * Throws an ArbioPackError naming file and path (never a value) when the pack is not valid.
 */
export function loadArbioSnapshot(dir: string = DEFAULT_PACK_DIR, options: SeedReferenceOptions = {}): ReferenceSnapshot {
  return toReferenceSnapshot(loadArbioPack(dir), options)
}

