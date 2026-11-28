import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type * as z from 'zod'
import type { IsoTime } from '@core/contracts'
import {
  PACK_FILE_NAMES,
  PACK_FILE_SCHEMAS,
  type PackFileName,
  type RawAccessCode,
  type RawBuilding,
  type RawCheckInStep,
  type RawCity,
  type RawConversation,
  type RawEmail,
  type RawJob,
  type RawKnowledgeEntry,
  type RawLockDevice,
  type RawMeta,
  type RawPerson,
  type RawProperty,
  type RawReservation,
  type RawSituation,
  type RawUnit,
} from './schema'
import { toIsoTime } from './time'
import { deepFreeze } from './util'

/**
 * Arbio's data pack, validated and held in memory. The arrays are the files as they are; nothing is
 * renamed, merged or dropped (unknown fields are kept). The object is frozen: to simulate a change, build
 * a new object ({ ...pack, reservations: [...] }), because the lookups in indexes.ts are cached per pack
 * object.
 *
 * The pack contains secrets (door codes, wifi passwords) and personal data (guest names, phones, e-mails).
 * Never log it and never hand it to a model, a search provider or the analytics store unredacted.
 */
export interface ArbioPack {
  /** Directory the files were read from. Empty when the pack was built from values in memory. */
  dir: string
  meta: RawMeta
  /** The snapshot time of _meta.json as a UTC instant: 2026-11-28T09:00:00.000Z. */
  snapshotAt: IsoTime
  /** IANA zone the snapshot time is written in: Europe/Berlin. */
  snapshotTimezone: string
  /** properties.json, split by layer. */
  cities: RawCity[]
  properties: RawProperty[]
  buildings: RawBuilding[]
  units: RawUnit[]
  reservations: RawReservation[]
  conversations: RawConversation[]
  knowledge: RawKnowledgeEntry[]
  people: RawPerson[]
  /** cleaning_and_repairs.json: the plan cleaners and technicians work from. */
  jobs: RawJob[]
  /** smart_locks.json devices. */
  lockDevices: RawLockDevice[]
  /** smart_locks.json accessCodes. Each code is a secret. */
  accessCodes: RawAccessCode[]
  emails: RawEmail[]
  situations: RawSituation[]
}

/** One thing that is wrong with the pack: which file, where in it, and what. Never contains field values. */
export interface PackIssue {
  file: PackFileName
  /** Path inside the file, e.g. "[12].guest.composition.adults". */
  path: string
  message: string
}

const MAX_LISTED_ISSUES = 25

export class ArbioPackError extends Error {
  readonly issues: PackIssue[]

  constructor(dir: string, issues: PackIssue[]) {
    const listed = issues.slice(0, MAX_LISTED_ISSUES).map((issue) => `  ${issue.file} at ${issue.path}: ${issue.message}`)
    const more = issues.length > MAX_LISTED_ISSUES ? [`  ... and ${issues.length - MAX_LISTED_ISSUES} more`] : []
    super([`the Arbio pack${dir === '' ? '' : ` in ${dir}`} is not valid:`, ...listed, ...more].join('\n'))
    this.name = 'ArbioPackError'
    this.issues = issues
  }
}

/** data/arbio-pack/data, located relative to this file so that it does not depend on the working directory. */
export const DEFAULT_PACK_DIR = fileURLToPath(new URL('../arbio-pack/data', import.meta.url))

type PackFiles = { [Name in PackFileName]: z.output<(typeof PACK_FILE_SCHEMAS)[Name]> }

function formatPath(path: readonly PropertyKey[]): string {
  let out = ''
  for (const key of path) {
    if (typeof key === 'number') out += `[${key}]`
    else if (/^[A-Za-z_$][\w$]*$/.test(String(key))) out += out === '' ? String(key) : `.${String(key)}`
    else out += `[${JSON.stringify(String(key))}]`
  }
  return out === '' ? '(root)' : out
}

/** One issue per file and path: the first thing wrong with a value is the one worth reading. */
function validateFile<Name extends PackFileName>(file: Name, raw: unknown, issues: PackIssue[]): PackFiles[Name] | undefined {
  const result = PACK_FILE_SCHEMAS[file].safeParse(raw)
  if (result.success) return result.data as PackFiles[Name]
  const seen = new Set<string>()
  for (const issue of result.error.issues) {
    const path = formatPath(issue.path)
    if (seen.has(path)) continue
    seen.add(path)
    issues.push({ file, path, message: issue.message })
  }
  return undefined
}

/**
 * Validates the parsed content of the pack's files and assembles the pack. Takes the files as values so
 * that a test can change one field and see which error comes out.
 * Every file is validated before anything is thrown, so one ArbioPackError names the problems of all files
 * at once (one per file and path): whoever edits the pack fixes everything in one round.
 */
export function parseArbioPack(raw: Readonly<Record<PackFileName, unknown>>, dir = ''): ArbioPack {
  const issues: PackIssue[] = []
  const meta = validateFile('_meta.json', raw['_meta.json'], issues)
  const hierarchy = validateFile('properties.json', raw['properties.json'], issues)
  const units = validateFile('units.json', raw['units.json'], issues)
  const reservations = validateFile('reservations.json', raw['reservations.json'], issues)
  const conversations = validateFile('conversations.json', raw['conversations.json'], issues)
  const knowledge = validateFile('knowledge.json', raw['knowledge.json'], issues)
  const people = validateFile('people.json', raw['people.json'], issues)
  const jobs = validateFile('cleaning_and_repairs.json', raw['cleaning_and_repairs.json'], issues)
  const smartLocks = validateFile('smart_locks.json', raw['smart_locks.json'], issues)
  const emails = validateFile('emails.json', raw['emails.json'], issues)
  const situations = validateFile('situations.json', raw['situations.json'], issues)
  if (
    meta === undefined ||
    hierarchy === undefined ||
    units === undefined ||
    reservations === undefined ||
    conversations === undefined ||
    knowledge === undefined ||
    people === undefined ||
    jobs === undefined ||
    smartLocks === undefined ||
    emails === undefined ||
    situations === undefined
  ) {
    throw new ArbioPackError(dir, issues)
  }

  const cities: RawCity[] = []
  const properties: RawProperty[] = []
  const buildings: RawBuilding[] = []
  for (const node of hierarchy) {
    if (node.layer === 'city') cities.push(node)
    else if (node.layer === 'property') properties.push(node)
    else buildings.push(node)
  }

  const pack: ArbioPack = {
    dir,
    meta,
    snapshotAt: toIsoTime(meta.snapshotAt),
    snapshotTimezone: meta.timezone,
    cities,
    properties,
    buildings,
    units,
    reservations,
    conversations,
    knowledge,
    people,
    jobs,
    lockDevices: smartLocks.devices,
    accessCodes: smartLocks.accessCodes,
    emails,
    situations,
  }
  const referenceIssues = findPackIssues(pack, hierarchy.map((node) => node.layer))
  if (referenceIssues.length > 0) throw new ArbioPackError(dir, referenceIssues)
  return deepFreeze(pack)
}

function readJson(dir: string, file: PackFileName): unknown {
  const path = join(dir, file)
  let content: string
  try {
    content = readFileSync(path, 'utf8')
  } catch {
    throw new ArbioPackError(dir, [{ file, path: '(file)', message: 'the file cannot be read' }])
  }
  try {
    return JSON.parse(content) as unknown
  } catch {
    throw new ArbioPackError(dir, [{ file, path: '(file)', message: 'the file is not valid JSON' }])
  }
}

/**
 * Reads and validates every file of the pack (synchronously) and returns it as one object.
 *
 * dir defaults to data/arbio-pack/data of this repository. A relative dir is resolved against the working
 * directory, as usual. Throws an ArbioPackError naming file and path when a file is missing, is not JSON,
 * does not match its schema, or points to something that does not exist (a reservation in an unknown
 * unit, an access code for an unknown lock, a count in _meta.json that does not match, ...).
 */
export function loadArbioPack(dir: string = DEFAULT_PACK_DIR): ArbioPack {
  const raw = {} as Record<PackFileName, unknown>
  for (const file of PACK_FILE_NAMES) raw[file] = readJson(dir, file)
  return parseArbioPack(raw, dir)
}

// ---------------------------------------------------------------------------------------------------
// References between the files
// ---------------------------------------------------------------------------------------------------

function duplicates<T>(file: PackFileName, items: readonly T[], idOf: (item: T) => string, pathOf: (index: number) => string, issues: PackIssue[]): void {
  const seen = new Set<string>()
  items.forEach((item, index) => {
    const id = idOf(item)
    if (seen.has(id)) issues.push({ file, path: pathOf(index), message: `id ${id} is used more than once` })
    seen.add(id)
  })
}

const PARENT_LAYER = { property: 'city', building: 'property', unit: 'building' } as const

/**
 * Checks everything the files say about each other: unique ids, the hierarchy (every parent pmsId exists
 * and is one layer up), and every id that points into another file. hierarchyOrder is the layer of each
 * entry of properties.json in file order, so that paths point at the right index.
 */
function findPackIssues(pack: ArbioPack, hierarchyOrder: readonly ('city' | 'property' | 'building')[]): PackIssue[] {
  const issues: PackIssue[] = []
  const unitIds = new Set<string>(pack.units.map((unit) => unit.resourceId))
  const reservationIds = new Set<string>(pack.reservations.map((reservation) => reservation.resourceId))
  const deviceIds = new Set<string>(pack.lockDevices.map((device) => device.resourceId))
  const personIds = new Set<string>(pack.people.map((person) => person._id))
  const layerIds = new Set<string>([...pack.cities, ...pack.properties, ...pack.buildings].map((node) => node.resourceId))

  // properties.json: position of every node in the file, for paths.
  const counters = { city: 0, property: 0, building: 0 }
  const hierarchyIndex = new Map<string, number>()
  hierarchyOrder.forEach((layer, index) => {
    const node = layer === 'city' ? pack.cities[counters.city++] : layer === 'property' ? pack.properties[counters.property++] : pack.buildings[counters.building++]
    if (node !== undefined) hierarchyIndex.set(node.resourceId, index)
  })
  const hierarchyPath = (resourceId: string, field: string): string => `[${hierarchyIndex.get(resourceId) ?? '?'}].${field}`

  const hierarchy = [...pack.cities, ...pack.properties, ...pack.buildings]
  duplicates('properties.json', hierarchy, (node) => node.resourceId, (index) => `[${index}].resourceId`, issues)
  duplicates('units.json', pack.units, (unit) => unit.resourceId, (index) => `[${index}].resourceId`, issues)
  duplicates('reservations.json', pack.reservations, (reservation) => reservation.resourceId, (index) => `[${index}].resourceId`, issues)
  duplicates('conversations.json', pack.conversations, (conversation) => conversation.id, (index) => `[${index}].id`, issues)
  duplicates('knowledge.json', pack.knowledge, (entry) => entry.resourceId, (index) => `[${index}].resourceId`, issues)
  duplicates('people.json', pack.people, (person) => person._id, (index) => `[${index}]._id`, issues)
  duplicates('cleaning_and_repairs.json', pack.jobs, (job) => String(job.jobId), (index) => `[${index}].jobId`, issues)
  duplicates('smart_locks.json', pack.lockDevices, (device) => device.resourceId, (index) => `devices[${index}].resourceId`, issues)
  duplicates('smart_locks.json', pack.accessCodes, (code) => code.resourceId, (index) => `accessCodes[${index}].resourceId`, issues)
  duplicates('emails.json', pack.emails, (email) => email.id, (index) => `[${index}].id`, issues)
  duplicates('situations.json', pack.situations, (situation) => situation.id, (index) => `[${index}].id`, issues)

  // Hierarchy: parents are found through the dotted pmsId path.
  const layerByPmsId = new Map<string, string>()
  for (const node of hierarchy) {
    if (layerByPmsId.has(node.pmsId)) issues.push({ file: 'properties.json', path: hierarchyPath(node.resourceId, 'pmsId'), message: `pmsId ${node.pmsId} is used more than once` })
    layerByPmsId.set(node.pmsId, node.layer)
  }
  for (const node of [...pack.properties, ...pack.buildings]) {
    const parentLayer = layerByPmsId.get(node.parent)
    const expected = PARENT_LAYER[node.layer]
    if (parentLayer !== expected) {
      issues.push({ file: 'properties.json', path: hierarchyPath(node.resourceId, 'parent'), message: `parent ${node.parent} is ${parentLayer === undefined ? 'unknown' : `a ${parentLayer}`}, expected a ${expected}` })
    }
  }
  pack.units.forEach((unit, index) => {
    const parentLayer = layerByPmsId.get(unit.parent)
    if (parentLayer !== 'building') {
      issues.push({ file: 'units.json', path: `[${index}].parent`, message: `parent ${unit.parent} is ${parentLayer === undefined ? 'unknown' : `a ${parentLayer}`}, expected a building` })
    }
  })

  // Check-in steps point to lock devices.
  const stepIssues = (file: PackFileName, basePath: string, steps: readonly RawCheckInStep[]): void => {
    steps.forEach((step, stepIndex) => {
      const deviceId = step.lock.smartLockResourceId
      if (deviceId !== null && !deviceIds.has(deviceId)) {
        issues.push({ file, path: `${basePath}.accessInfo.checkInSteps[${stepIndex}].lock.smartLockResourceId`, message: `lock device ${deviceId} does not exist in smart_locks.json` })
      }
    })
  }
  for (const node of [...pack.properties, ...pack.buildings]) stepIssues('properties.json', `[${hierarchyIndex.get(node.resourceId) ?? '?'}]`, node.accessInfo.checkInSteps)
  pack.units.forEach((unit, index) => stepIssues('units.json', `[${index}]`, unit.accessInfo.checkInSteps))

  pack.reservations.forEach((reservation, index) => {
    if (!unitIds.has(reservation.unitResourceId)) issues.push({ file: 'reservations.json', path: `[${index}].unitResourceId`, message: `unit ${reservation.unitResourceId} does not exist` })
  })

  pack.conversations.forEach((conversation, index) => {
    if (!reservationIds.has(conversation.reservationResourceId)) {
      issues.push({ file: 'conversations.json', path: `[${index}].reservationResourceId`, message: `reservation ${conversation.reservationResourceId} does not exist` })
    }
    conversation.messages.forEach((message, messageIndex) => {
      if (message.conversationId !== conversation.id) {
        issues.push({ file: 'conversations.json', path: `[${index}].messages[${messageIndex}].conversationId`, message: 'the message belongs to another conversation' })
      }
    })
  })

  pack.knowledge.forEach((entry, index) => {
    if (!personIds.has(entry.latestRevision.createdBy)) {
      issues.push({ file: 'knowledge.json', path: `[${index}].latestRevision.createdBy`, message: `person ${entry.latestRevision.createdBy} does not exist in people.json` })
    }
    entry.links.forEach((link, linkIndex) => {
      const exists = link.resourceType === 'unit' ? unitIds.has(link.resourceId) : layerIds.has(link.resourceId)
      if (!exists) issues.push({ file: 'knowledge.json', path: `[${index}].links[${linkIndex}].resourceId`, message: `${link.resourceType} ${link.resourceId} does not exist` })
    })
  })

  pack.people.forEach((person, index) => {
    if (person.parent !== null && !personIds.has(person.parent)) issues.push({ file: 'people.json', path: `[${index}].parent`, message: `parent ${person.parent} does not exist` })
  })

  pack.jobs.forEach((job, index) => {
    if (!unitIds.has(job.unitResourceId)) issues.push({ file: 'cleaning_and_repairs.json', path: `[${index}].unitResourceId`, message: `unit ${job.unitResourceId} does not exist` })
    if (job.reservationResourceId !== null && !reservationIds.has(job.reservationResourceId)) {
      issues.push({ file: 'cleaning_and_repairs.json', path: `[${index}].reservationResourceId`, message: `reservation ${job.reservationResourceId} does not exist` })
    }
  })

  pack.accessCodes.forEach((code, index) => {
    if (!deviceIds.has(code.smartLockResourceId)) issues.push({ file: 'smart_locks.json', path: `accessCodes[${index}].smartLockResourceId`, message: `lock device ${code.smartLockResourceId} does not exist` })
    if (!reservationIds.has(code.reservationResourceId)) issues.push({ file: 'smart_locks.json', path: `accessCodes[${index}].reservationResourceId`, message: `reservation ${code.reservationResourceId} does not exist` })
  })

  pack.situations.forEach((situation, index) => {
    situation.refs.unitResourceIds.forEach((id, refIndex) => {
      if (!unitIds.has(id)) issues.push({ file: 'situations.json', path: `[${index}].refs.unitResourceIds[${refIndex}]`, message: `unit ${id} does not exist` })
    })
    situation.refs.reservationResourceIds.forEach((id, refIndex) => {
      if (!reservationIds.has(id)) issues.push({ file: 'situations.json', path: `[${index}].refs.reservationResourceIds[${refIndex}]`, message: `reservation ${id} does not exist` })
    })
    situation.whatCanStillHappen.forEach((event, eventIndex) => {
      const base = `[${index}].whatCanStillHappen[${eventIndex}].refs`
      const { reservationResourceId, smartLockResourceId, unitResourceId } = event.refs
      if (reservationResourceId !== undefined && !reservationIds.has(reservationResourceId)) issues.push({ file: 'situations.json', path: `${base}.reservationResourceId`, message: `reservation ${reservationResourceId} does not exist` })
      if (smartLockResourceId !== undefined && !deviceIds.has(smartLockResourceId)) issues.push({ file: 'situations.json', path: `${base}.smartLockResourceId`, message: `lock device ${smartLockResourceId} does not exist` })
      if (unitResourceId !== undefined && !unitIds.has(unitResourceId)) issues.push({ file: 'situations.json', path: `${base}.unitResourceId`, message: `unit ${unitResourceId} does not exist` })
    })
  })

  // _meta.json states how many entries each file has.
  const counts = pack.meta.counts
  const countIssue = (key: string, stated: number, actual: number): void => {
    if (stated !== actual) issues.push({ file: '_meta.json', path: `counts${key}`, message: `states ${stated} entries, the file has ${actual}` })
  }
  countIssue('["properties.json"]', counts['properties.json'], hierarchy.length)
  countIssue('["units.json"]', counts['units.json'], pack.units.length)
  countIssue('["reservations.json"]', counts['reservations.json'], pack.reservations.length)
  countIssue('["conversations.json"]', counts['conversations.json'], pack.conversations.length)
  countIssue('["knowledge.json"]', counts['knowledge.json'], pack.knowledge.length)
  countIssue('["people.json"]', counts['people.json'], pack.people.length)
  countIssue('["smart_locks.json"].devices', counts['smart_locks.json'].devices, pack.lockDevices.length)
  countIssue('["smart_locks.json"].accessCodes', counts['smart_locks.json'].accessCodes, pack.accessCodes.length)
  countIssue('["cleaning_and_repairs.json"]', counts['cleaning_and_repairs.json'], pack.jobs.length)
  countIssue('["emails.json"]', counts['emails.json'], pack.emails.length)
  countIssue('["situations.json"]', counts['situations.json'], pack.situations.length)

  return issues
}
