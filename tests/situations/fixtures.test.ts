/**
 * Checks the situation fixtures in this directory (S01.json ... S14.json) against the agreed fixture format
 * and against Arbio's data pack in data/arbio-pack.
 *
 * The fixtures are written by several authors at different times. Every check therefore runs over whatever
 * .json files exist right now and never expects a particular number of them.
 *
 * Two levels:
 * - every fixture: exact keys, ids in refs exist in the pack, every evidence file exists and names an id
 *   that occurs in it, the timeline is in time order and covers the follow-up events of the situation;
 * - fixtures listed in RESOLVABLE_EVIDENCE: every evidence entry is resolved in the pack (record by id,
 *   then the field path) and the cited value must be what the pack really holds.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const FIXTURE_DIR = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(FIXTURE_DIR, '..', '..')
const PACK_DIR = join(REPO_ROOT, 'data', 'arbio-pack')
const PACK_DATA_DIR = join(PACK_DIR, 'data')

// ---------------------------------------------------------------------------------------------------
// The format
// ---------------------------------------------------------------------------------------------------

const KEYS = {
  fixture: [
    'id',
    'title',
    'snapshot',
    'refs',
    'people',
    'stateAt10',
    'hiddenLinks',
    'process',
    'timeline',
    'expected',
    'openQuestionsForMentors',
  ],
  refs: ['unitResourceIds', 'reservationResourceIds', 'buildingResourceId', 'propertyResourceId', 'city'],
  people: ['guest', 'teams', 'externals'],
  guest: ['name', 'language', 'party'],
  hiddenLink: ['kind', 'what', 'evidence', 'whyItMatters', 'inference'],
  evidence: ['file', 'id', 'field', 'value'],
  process: ['templates', 'rulesThatApply'],
  timelineEntry: ['at', 'kind', 'by', 'text', 'conditional', 'condition'],
  expected: ['work', 'guestMustBeTold', 'guestMustNotBeTold', 'proactive', 'humanDecisions', 'changesOnEvents', 'doneWhen'],
  work: ['what', 'team', 'scope', 'priority', 'dueBy', 'why'],
  humanDecision: ['who', 'question', 'why'],
  changeOnEvent: ['afterEventAt', 'change'],
} as const

const HIDDEN_LINK_KINDS = [
  'same_unit_history',
  'same_building',
  'next_arrival',
  'double_booking',
  'stale_knowledge',
  'contradiction',
  'equipment_status',
  'lock_device',
  'open_job',
  'email',
  'availability',
  'money',
  'other',
]
const SCOPES = ['reservation', 'unit', 'building']
/** Arbio's scale: urgent at once, high within 2 hours, medium the same working day, low within 24 hours. */
const PRIORITIES = ['urgent', 'high', 'medium', 'low']

/**
 * Fixtures whose evidence follows the resolvable convention: `id` is the id of the cited record
 * (resourceId, id, _id or jobId), `field` is a path inside that record (dots, [n] for an index, [*] for
 * every element) and `value` is the value found there. A value may be cut with "..." at the start or the
 * end. Add an id here to opt a fixture in.
 */
const RESOLVABLE_EVIDENCE = ['S01', 'S02', 'S03', 'S04', 'S05', 'S06', 'S07', 'S08', 'S09', 'S10', 'S11', 'S12', 'S13', 'S14']

interface Evidence {
  file: string
  id: string | number
  field: string
  value: string | number | boolean | null
}

interface HiddenLink {
  kind: string
  what: string
  evidence: Evidence[]
  whyItMatters: string
  inference: boolean
}

interface TimelineEntry {
  at: string
  kind: string
  by: string
  text: string
  conditional: boolean
  condition: string
}

interface Fixture {
  id: string
  title: string
  snapshot: string
  refs: {
    unitResourceIds: string[]
    reservationResourceIds: string[]
    buildingResourceId: string
    propertyResourceId: string
    city: string
  }
  people: { guest: { name: string; language: string; party: string }; teams: unknown[]; externals: unknown[] }
  stateAt10: string[]
  hiddenLinks: HiddenLink[]
  process: { templates: string[]; rulesThatApply: string[] }
  timeline: TimelineEntry[]
  expected: {
    work: { what: string; team: string; scope: string; priority: string; dueBy: string; why: string }[]
    guestMustBeTold: unknown[]
    guestMustNotBeTold: unknown[]
    proactive: unknown[]
    humanDecisions: { who: string; question: string; why: string }[]
    changesOnEvents: { afterEventAt: string; change: string }[]
    doneWhen: string
  }
  openQuestionsForMentors: unknown[]
}

// ---------------------------------------------------------------------------------------------------
// Small helpers for untyped JSON
// ---------------------------------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function recordsOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function isTime(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value))
}

/** A time the replayer can place without guessing the zone: ISO date and time with an explicit offset. */
function isZonedTime(value: unknown): value is string {
  return isTime(value) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
}

// ---------------------------------------------------------------------------------------------------
// Shape: collects every deviation from the format as one readable line
// ---------------------------------------------------------------------------------------------------

type Kind = 'string' | 'boolean' | 'array' | 'strings' | 'scalar' | 'idLike'

function shapeProblems(fixture: unknown): string[] {
  const problems: string[] = []

  const keysOf = (value: unknown, expected: readonly string[], where: string): Record<string, unknown> | undefined => {
    if (!isRecord(value)) {
      problems.push(`${where}: must be an object`)
      return undefined
    }
    const actual = Object.keys(value)
    const missing = expected.filter((key) => !actual.includes(key))
    const extra = actual.filter((key) => !expected.includes(key))
    if (missing.length > 0) problems.push(`${where}: missing key(s) ${missing.join(', ')}`)
    if (extra.length > 0) problems.push(`${where}: unexpected key(s) ${extra.join(', ')}`)
    return value
  }

  const typeOf = (value: unknown, kind: Kind, where: string): void => {
    const ok =
      kind === 'string'
        ? typeof value === 'string'
        : kind === 'boolean'
          ? typeof value === 'boolean'
          : kind === 'array'
            ? Array.isArray(value)
            : kind === 'strings'
              ? Array.isArray(value) && value.every((item) => typeof item === 'string')
              : kind === 'idLike'
                ? typeof value === 'string' || typeof value === 'number'
                : value === null || ['string', 'number', 'boolean'].includes(typeof value)
    if (!ok) problems.push(`${where}: must be ${kind === 'strings' ? 'an array of strings' : kind === 'array' ? 'an array' : `a ${kind}`}`)
  }

  const each = (value: unknown, where: string, check: (item: unknown, where: string) => void): void => {
    if (!Array.isArray(value)) {
      problems.push(`${where}: must be an array`)
      return
    }
    value.forEach((item, index) => check(item, `${where}[${index}]`))
  }

  const top = keysOf(fixture, KEYS.fixture, 'fixture')
  if (top === undefined) return problems
  typeOf(top.id, 'string', 'id')
  typeOf(top.title, 'string', 'title')
  typeOf(top.snapshot, 'string', 'snapshot')
  typeOf(top.stateAt10, 'strings', 'stateAt10')
  typeOf(top.openQuestionsForMentors, 'array', 'openQuestionsForMentors')

  const refs = keysOf(top.refs, KEYS.refs, 'refs')
  if (refs !== undefined) {
    typeOf(refs.unitResourceIds, 'strings', 'refs.unitResourceIds')
    typeOf(refs.reservationResourceIds, 'strings', 'refs.reservationResourceIds')
    typeOf(refs.buildingResourceId, 'string', 'refs.buildingResourceId')
    typeOf(refs.propertyResourceId, 'string', 'refs.propertyResourceId')
    typeOf(refs.city, 'string', 'refs.city')
  }

  const people = keysOf(top.people, KEYS.people, 'people')
  if (people !== undefined) {
    const guest = keysOf(people.guest, KEYS.guest, 'people.guest')
    if (guest !== undefined) for (const key of KEYS.guest) typeOf(guest[key], 'string', `people.guest.${key}`)
    typeOf(people.teams, 'array', 'people.teams')
    typeOf(people.externals, 'array', 'people.externals')
  }

  each(top.hiddenLinks, 'hiddenLinks', (item, where) => {
    const link = keysOf(item, KEYS.hiddenLink, where)
    if (link === undefined) return
    typeOf(link.kind, 'string', `${where}.kind`)
    typeOf(link.what, 'string', `${where}.what`)
    typeOf(link.whyItMatters, 'string', `${where}.whyItMatters`)
    typeOf(link.inference, 'boolean', `${where}.inference`)
    each(link.evidence, `${where}.evidence`, (entry, entryWhere) => {
      const evidence = keysOf(entry, KEYS.evidence, entryWhere)
      if (evidence === undefined) return
      typeOf(evidence.file, 'string', `${entryWhere}.file`)
      typeOf(evidence.id, 'idLike', `${entryWhere}.id`)
      typeOf(evidence.field, 'string', `${entryWhere}.field`)
      typeOf(evidence.value, 'scalar', `${entryWhere}.value`)
    })
  })

  const process = keysOf(top.process, KEYS.process, 'process')
  if (process !== undefined) {
    typeOf(process.templates, 'strings', 'process.templates')
    typeOf(process.rulesThatApply, 'strings', 'process.rulesThatApply')
  }

  each(top.timeline, 'timeline', (item, where) => {
    const entry = keysOf(item, KEYS.timelineEntry, where)
    if (entry === undefined) return
    for (const key of ['at', 'kind', 'by', 'text', 'condition']) typeOf(entry[key], 'string', `${where}.${key}`)
    typeOf(entry.conditional, 'boolean', `${where}.conditional`)
  })

  const expected = keysOf(top.expected, KEYS.expected, 'expected')
  if (expected !== undefined) {
    each(expected.work, 'expected.work', (item, where) => {
      const work = keysOf(item, KEYS.work, where)
      if (work !== undefined) for (const key of KEYS.work) typeOf(work[key], 'string', `${where}.${key}`)
    })
    typeOf(expected.guestMustBeTold, 'array', 'expected.guestMustBeTold')
    typeOf(expected.guestMustNotBeTold, 'array', 'expected.guestMustNotBeTold')
    typeOf(expected.proactive, 'array', 'expected.proactive')
    each(expected.humanDecisions, 'expected.humanDecisions', (item, where) => {
      const decision = keysOf(item, KEYS.humanDecision, where)
      if (decision !== undefined) for (const key of KEYS.humanDecision) typeOf(decision[key], 'string', `${where}.${key}`)
    })
    each(expected.changesOnEvents, 'expected.changesOnEvents', (item, where) => {
      const change = keysOf(item, KEYS.changeOnEvent, where)
      if (change !== undefined) for (const key of KEYS.changeOnEvent) typeOf(change[key], 'string', `${where}.${key}`)
    })
    typeOf(expected.doneWhen, 'string', 'expected.doneWhen')
  }

  return problems
}

// ---------------------------------------------------------------------------------------------------
// The pack
// ---------------------------------------------------------------------------------------------------

function readPackJson(name: string): unknown {
  const parsed: unknown = JSON.parse(readFileSync(join(PACK_DATA_DIR, name), 'utf8'))
  return parsed
}

interface Place {
  resourceId: string
  layer: string
  pmsId: string
  parent: string | undefined
  city: string | undefined
  idReference: string | undefined
}

function toPlace(record: Record<string, unknown>): Place | undefined {
  const resourceId = textOf(record.resourceId)
  const layer = textOf(record.layer)
  const pmsId = textOf(record.pmsId)
  if (resourceId === undefined || layer === undefined || pmsId === undefined) return undefined
  return { resourceId, layer, pmsId, parent: textOf(record.parent), city: textOf(record.city), idReference: textOf(record.idReference) }
}

interface SituationEvent {
  at: string
  kind: string
  text: string
}

interface Situation {
  unitResourceIds: string[]
  reservationResourceIds: string[]
  events: SituationEvent[]
}

function loadPack() {
  const places = new Map<string, Place>()
  for (const record of [...recordsOf(readPackJson('properties.json')), ...recordsOf(readPackJson('units.json'))]) {
    const place = toPlace(record)
    if (place !== undefined) places.set(place.resourceId, place)
  }

  const reservations = new Set<string>()
  for (const record of recordsOf(readPackJson('reservations.json'))) {
    const id = textOf(record.resourceId)
    if (id !== undefined) reservations.add(id)
  }

  const situations = new Map<string, Situation>()
  const eventKinds = new Set<string>()
  for (const record of recordsOf(readPackJson('situations.json'))) {
    const id = textOf(record.id)
    if (id === undefined) continue
    const refs = isRecord(record.refs) ? record.refs : {}
    const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
    const events: SituationEvent[] = []
    for (const event of recordsOf(record.whatCanStillHappen)) {
      const at = textOf(event.at)
      const kind = textOf(event.kind)
      if (at === undefined || kind === undefined) continue
      events.push({ at, kind, text: textOf(event.text) ?? '' })
      eventKinds.add(kind)
    }
    situations.set(id, { unitResourceIds: strings(refs.unitResourceIds), reservationResourceIds: strings(refs.reservationResourceIds), events })
  }

  const meta = readPackJson('_meta.json')
  const snapshotAt = isRecord(meta) ? textOf(meta.snapshotAt) : undefined

  // people.json: team ids (README "Who is who") and every name, for the team fields of the fixtures.
  const teamNames = new Set<string>()
  const personNames = new Set<string>()
  for (const record of recordsOf(readPackJson('people.json'))) {
    const name = textOf(record.name)
    if (name === undefined) continue
    personNames.add(name)
    if (record.type === 'Team') teamNames.add(name)
  }

  return { places, reservations, situations, eventKinds, snapshotAt, teamNames, personNames }
}

const pack = loadPack()

const packTexts = new Map<string, string | undefined>()

/** Raw text of a file inside data/arbio-pack, addressed relative to the repository root. */
function packText(relativePath: string): string | undefined {
  const absolute = resolve(REPO_ROOT, relativePath)
  if (!absolute.startsWith(PACK_DIR + sep)) return undefined
  if (!packTexts.has(absolute)) {
    let content: string | undefined
    try {
      content = readFileSync(absolute, 'utf8')
    } catch {
      content = undefined
    }
    packTexts.set(absolute, content)
  }
  return packTexts.get(absolute)
}

const packTrees = new Map<string, unknown>()

function packTree(relativePath: string): unknown {
  if (!packTrees.has(relativePath)) {
    const content = packText(relativePath)
    const parsed: unknown = content === undefined ? undefined : JSON.parse(content)
    packTrees.set(relativePath, parsed)
  }
  return packTrees.get(relativePath)
}

// ---------------------------------------------------------------------------------------------------
// Resolving evidence (only for fixtures in RESOLVABLE_EVIDENCE)
// ---------------------------------------------------------------------------------------------------

const ID_KEYS = ['resourceId', 'id', '_id', 'jobId']

/** First object in the tree whose own id equals the given id. Depth first, parents before children. */
function findRecord(node: unknown, id: string): Record<string, unknown> | undefined {
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findRecord(item, id)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  if (!isRecord(node)) return undefined
  for (const key of ID_KEYS) {
    const own = node[key]
    if ((typeof own === 'string' || typeof own === 'number') && String(own) === id) return node
  }
  for (const child of Object.values(node)) {
    const hit = findRecord(child, id)
    if (hit !== undefined) return hit
  }
  return undefined
}

/** Follows "a.b[0].c" or "list[*].name" from a record. With [*] the result is the list of all hits. */
function followPath(record: unknown, path: string): unknown {
  const tokens = path.match(/\[\*\]|\[\d+\]|[^.[\]]+/g) ?? []
  let current: unknown[] = [record]
  let fanned = false
  for (const token of tokens) {
    if (token === '[*]') {
      current = current.flatMap((value) => (Array.isArray(value) ? value : [undefined]))
      fanned = true
      continue
    }
    const index = /^\[(\d+)\]$/.exec(token)
    current = current.map((value) => {
      if (index !== null) return Array.isArray(value) ? value[Number(index[1])] : undefined
      return isRecord(value) ? value[token] : undefined
    })
  }
  return fanned ? current : current[0]
}

function render(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value) && value.every((item) => item === null || ['string', 'number', 'boolean'].includes(typeof item))) {
    return value.map(String).join(', ')
  }
  return JSON.stringify(value)
}

const CUT = /^(?:\.\.\.|…)|(?:\.\.\.|…)$/g
const squeeze = (text: string) => text.replace(/\s+/g, ' ').trim()

/** True if the cited value is what the pack holds. "..." at the start or the end marks a cut. */
function citesFaithfully(actual: string, cited: string): boolean {
  const trimmed = cited.trim()
  const cutAtStart = /^(?:\.\.\.|…)/.test(trimmed)
  const cutAtEnd = /(?:\.\.\.|…)$/.test(trimmed)
  const core = squeeze(trimmed.replace(CUT, ''))
  const whole = squeeze(actual)
  if (core === '') return !cutAtStart && !cutAtEnd && whole === ''
  if (cutAtStart && cutAtEnd) return whole.includes(core)
  if (cutAtStart) return whole.endsWith(core)
  if (cutAtEnd) return whole.startsWith(core)
  return whole === core
}

function evidenceProblem(evidence: Evidence, where: string): string | undefined {
  const cited = String(evidence.value)
  if (!evidence.file.endsWith('.json')) {
    const content = packText(evidence.file)
    if (content === undefined) return `${where}: ${evidence.file} not found in the pack`
    const core = squeeze(cited.trim().replace(CUT, ''))
    return squeeze(content).includes(core) ? undefined : `${where}: value is not a quote from ${evidence.file}`
  }
  const record = findRecord(packTree(evidence.file), String(evidence.id))
  if (record === undefined) return `${where}: no record with id ${evidence.id} in ${evidence.file}`
  const actual = followPath(record, evidence.field)
  if (actual === undefined) return `${where}: field ${evidence.field} not found in ${evidence.id}`
  if (Array.isArray(actual) && actual.includes(undefined)) return `${where}: field ${evidence.field} is missing on some elements of ${evidence.id}`
  return citesFaithfully(render(actual), cited)
    ? undefined
    : `${where}: ${evidence.id} ${evidence.field} holds ${JSON.stringify(render(actual).slice(0, 200))}, the fixture cites ${JSON.stringify(cited.slice(0, 200))}`
}

// ---------------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------------

interface LoadedFixture {
  file: string
  raw: unknown
  parseError: string | undefined
}

const loaded: LoadedFixture[] = readdirSync(FIXTURE_DIR)
  .filter((name) => name.endsWith('.json'))
  .sort()
  .map((file) => {
    try {
      const raw: unknown = JSON.parse(readFileSync(join(FIXTURE_DIR, file), 'utf8'))
      return { file, raw, parseError: undefined }
    } catch (error) {
      return { file, raw: undefined, parseError: error instanceof Error ? error.message : String(error) }
    }
  })

describe('situation fixtures', () => {
  it('finds the data pack next to the fixtures', () => {
    expect(pack.places.size).toBeGreaterThan(0)
    expect(pack.reservations.size).toBeGreaterThan(0)
    expect(pack.situations.size).toBeGreaterThan(0)
    expect(pack.snapshotAt).toBeDefined()
  })

  for (const { file, raw, parseError } of loaded) {
    describe(file, () => {
      const problems = parseError === undefined ? shapeProblems(raw) : [`not valid JSON: ${parseError}`]
      // Only a fixture with the right shape is looked at further; shape problems are reported once, below.
      const fixture = problems.length === 0 ? (raw as Fixture) : undefined

      it('has exactly the keys of the format', () => {
        expect(problems).toEqual([])
      })

      it('names its situation, the snapshot and only values the format allows', () => {
        if (fixture === undefined) return
        const found: string[] = []
        if (`${fixture.id}.json` !== file) found.push(`id ${fixture.id} does not match the file name ${file}`)
        if (!pack.situations.has(fixture.id)) found.push(`id ${fixture.id} is not a situation of the pack`)
        if (fixture.title.trim() === '') found.push('title is empty')
        if (!isTime(fixture.snapshot) || (pack.snapshotAt !== undefined && Date.parse(fixture.snapshot) !== Date.parse(pack.snapshotAt))) {
          found.push(`snapshot ${fixture.snapshot} is not the snapshot of the pack (${pack.snapshotAt})`)
        }
        fixture.hiddenLinks.forEach((link, index) => {
          if (!HIDDEN_LINK_KINDS.includes(link.kind)) found.push(`hiddenLinks[${index}].kind ${link.kind} is not a kind of the format`)
        })
        fixture.expected.work.forEach((work, index) => {
          if (!SCOPES.includes(work.scope)) found.push(`expected.work[${index}].scope ${work.scope} is not reservation, unit or building`)
          if (!PRIORITIES.includes(work.priority)) found.push(`expected.work[${index}].priority ${work.priority} is not urgent, high, medium or low`)
          if (work.dueBy !== '' && !isTime(work.dueBy)) found.push(`expected.work[${index}].dueBy ${work.dueBy} is neither a time nor empty`)
        })
        fixture.expected.changesOnEvents.forEach((change, index) => {
          if (!isTime(change.afterEventAt)) found.push(`expected.changesOnEvents[${index}].afterEventAt ${change.afterEventAt} is not a time`)
        })
        expect(found).toEqual([])
      })

      it('refers only to ids that exist in the pack', () => {
        if (fixture === undefined) return
        const { refs } = fixture
        const found: string[] = []
        const situation = pack.situations.get(fixture.id)

        if (refs.unitResourceIds.length === 0) found.push('refs.unitResourceIds is empty')
        for (const id of refs.unitResourceIds) {
          if (pack.places.get(id)?.layer !== 'unit') found.push(`unit ${id} is not in units.json`)
        }
        for (const id of refs.reservationResourceIds) {
          if (!pack.reservations.has(id)) found.push(`reservation ${id} is not in reservations.json`)
        }
        for (const id of situation?.unitResourceIds ?? []) {
          if (!refs.unitResourceIds.includes(id)) found.push(`refs.unitResourceIds lacks ${id}, the unit the situation starts with`)
        }
        for (const id of situation?.reservationResourceIds ?? []) {
          if (!refs.reservationResourceIds.includes(id)) found.push(`refs.reservationResourceIds lacks ${id}, a reservation the situation starts with`)
        }

        const building = pack.places.get(refs.buildingResourceId)
        const property = pack.places.get(refs.propertyResourceId)
        if (building?.layer !== 'building') found.push(`building ${refs.buildingResourceId} is not a building in properties.json`)
        if (property?.layer !== 'property') found.push(`property ${refs.propertyResourceId} is not a property in properties.json`)
        if (building?.layer === 'building' && property?.layer === 'property') {
          // README: city - property - building - unit are linked by pmsId / parent.
          if (!refs.unitResourceIds.some((id) => pack.places.get(id)?.parent === building.pmsId)) {
            found.push(`building ${building.resourceId} is not the building of any unit in refs`)
          }
          if (building.parent !== property.pmsId) found.push(`property ${property.resourceId} is not the property of building ${building.resourceId}`)
          const city = [...pack.places.values()].find((place) => place.layer === 'city' && place.pmsId === property.parent)
          const names = [city?.city, city?.resourceId, city?.idReference].filter((name): name is string => name !== undefined)
          // The pack calls the Austrian capital "Wien" in the data and "Vienna" in its README.
          if (city?.city === 'Wien') names.push('Vienna')
          if (!names.some((name) => name.toLowerCase() === refs.city.trim().toLowerCase())) {
            found.push(`city ${JSON.stringify(refs.city)} is not the city of the property (${names.join(' / ')})`)
          }
        }
        expect(found).toEqual([])
      })

      it('backs every hidden link with evidence that exists in the pack', () => {
        if (fixture === undefined) return
        const found: string[] = []
        fixture.hiddenLinks.forEach((link, linkIndex) => {
          if (link.evidence.length === 0) found.push(`hiddenLinks[${linkIndex}] has no evidence`)
          link.evidence.forEach((evidence, evidenceIndex) => {
            const where = `hiddenLinks[${linkIndex}].evidence[${evidenceIndex}]`
            const content = packText(evidence.file)
            if (content === undefined) {
              found.push(`${where}: file ${evidence.file} does not exist in data/arbio-pack`)
              return
            }
            const id = String(evidence.id)
            if (id === '' || !content.includes(id)) found.push(`${where}: id ${JSON.stringify(id)} does not occur in ${evidence.file}`)
          })
        })
        expect(found).toEqual([])
      })

      it('keeps the timeline in time order and covers the follow-up events of the situation', () => {
        if (fixture === undefined) return
        const found: string[] = []
        fixture.timeline.forEach((entry, index) => {
          if (!isTime(entry.at)) {
            found.push(`timeline[${index}].at ${entry.at} is not a time`)
            return
          }
          if (!pack.eventKinds.has(entry.kind)) found.push(`timeline[${index}].kind ${entry.kind} is not a kind used in situations.json`)
          const previous = fixture.timeline[index - 1]
          if (previous !== undefined && isTime(previous.at) && Date.parse(previous.at) > Date.parse(entry.at)) {
            found.push(`timeline[${index}] (${entry.at}) comes before timeline[${index - 1}] (${previous.at})`)
          }
          // "Lines that start with If only happen if someone acts, or does not."
          const startsWithIf = /^If\b/.test(entry.text.trim())
          if (entry.conditional !== startsWithIf) found.push(`timeline[${index}].conditional is ${entry.conditional} but the text ${startsWithIf ? 'starts' : 'does not start'} with "If"`)
          if ((entry.condition.trim() !== '') !== entry.conditional) found.push(`timeline[${index}].condition must be filled exactly for conditional entries`)
        })
        for (const event of pack.situations.get(fixture.id)?.events ?? []) {
          const covered = fixture.timeline.some((entry) => isTime(entry.at) && Date.parse(entry.at) === Date.parse(event.at) && entry.kind === event.kind)
          if (!covered) found.push(`timeline lacks the ${event.kind} event of ${event.at} from situations.json`)
        }
        expect(found).toEqual([])
      })

      it('quotes each follow-up event of situations.json word for word and keys changes to those events', () => {
        if (fixture === undefined) return
        const found: string[] = []
        const events = pack.situations.get(fixture.id)?.events ?? []
        fixture.timeline.forEach((entry, index) => {
          if (!isZonedTime(entry.at)) found.push(`timeline[${index}].at ${entry.at} has no explicit offset`)
          const event = events.find((candidate) => isTime(entry.at) && Date.parse(candidate.at) === Date.parse(entry.at) && candidate.kind === entry.kind)
          // The replayer plays the pack's text; a paraphrase would test the system against an event that never happens.
          if (event !== undefined && squeeze(event.text) !== squeeze(entry.text)) {
            found.push(`timeline[${index}].text differs from situations.json: ${JSON.stringify(event.text.slice(0, 120))}`)
          }
        })
        fixture.expected.changesOnEvents.forEach((change, index) => {
          if (!isZonedTime(change.afterEventAt)) found.push(`expected.changesOnEvents[${index}].afterEventAt ${change.afterEventAt} has no explicit offset`)
          else if (events.length > 0 && !events.some((event) => Date.parse(event.at) === Date.parse(change.afterEventAt))) {
            found.push(`expected.changesOnEvents[${index}].afterEventAt ${change.afterEventAt} is not the time of a follow-up event`)
          }
        })
        fixture.expected.work.forEach((work, index) => {
          if (work.dueBy !== '' && !isZonedTime(work.dueBy)) found.push(`expected.work[${index}].dueBy ${work.dueBy} has no explicit offset`)
        })
        expect(found).toEqual([])
      })

      it('names teams by their people.json ids and work owners by people.json names', () => {
        if (fixture === undefined) return
        const found: string[] = []
        fixture.people.teams.forEach((team, index) => {
          if (typeof team !== 'string' || !pack.teamNames.has(team)) found.push(`people.teams[${index}] ${JSON.stringify(team)} is not a team of people.json`)
        })
        fixture.expected.work.forEach((work, index) => {
          if (!pack.personNames.has(work.team)) found.push(`expected.work[${index}].team ${JSON.stringify(work.team)} is not a team, person or company of people.json`)
        })
        expect(found).toEqual([])
      })

      it('cites values the pack really holds (fixtures that opted in)', () => {
        if (fixture === undefined || !RESOLVABLE_EVIDENCE.includes(fixture.id)) return
        const found: string[] = []
        fixture.hiddenLinks.forEach((link, linkIndex) => {
          link.evidence.forEach((evidence, evidenceIndex) => {
            const problem = evidenceProblem(evidence, `hiddenLinks[${linkIndex}].evidence[${evidenceIndex}]`)
            if (problem !== undefined) found.push(problem)
          })
        })
        expect(found).toEqual([])
      })
    })
  }
})
