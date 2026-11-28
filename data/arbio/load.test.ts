import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ArbioPackError, DEFAULT_PACK_DIR, loadArbioPack, parseArbioPack } from './load'
import { PACK_FILE_NAMES, PACK_FILE_SCHEMAS, RESOURCE_PREFIXES, isResourceId, type PackFileName } from './schema'

function readRaw(): Record<PackFileName, unknown> {
  const raw = {} as Record<PackFileName, unknown>
  for (const file of PACK_FILE_NAMES) raw[file] = JSON.parse(readFileSync(join(DEFAULT_PACK_DIR, file), 'utf8')) as unknown
  return raw
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The object at a path inside a parsed file (array indexes as numbers). Throws if there is none. */
function node(value: unknown, ...path: (string | number)[]): Record<string, unknown> {
  let current = value
  for (const key of path) current = Array.isArray(current) ? current[Number(key)] : isRecord(current) ? current[String(key)] : undefined
  if (!isRecord(current)) throw new Error(`nothing at ${path.join('.')}`)
  return current
}

/** A deep copy of the raw files in which one file can be changed. */
function rawWith(change: (raw: Record<PackFileName, unknown>) => void): Record<PackFileName, unknown> {
  const raw = structuredClone(readRaw())
  change(raw)
  return raw
}

function issuesOf(raw: Record<PackFileName, unknown>): { file: string; path: string; message: string }[] {
  try {
    parseArbioPack(raw)
  } catch (error) {
    if (error instanceof ArbioPackError) return error.issues
    throw error
  }
  return []
}

describe('schemas', () => {
  it.each(PACK_FILE_NAMES)('%s validates against its schema', (file) => {
    const result = PACK_FILE_SCHEMAS[file].safeParse(readRaw()[file])
    expect(result.success ? [] : result.error.issues).toEqual([])
  })

  it('covers every file of the data directory', () => {
    expect([...PACK_FILE_NAMES].sort()).toEqual(
      [
        '_meta.json',
        'cleaning_and_repairs.json',
        'conversations.json',
        'emails.json',
        'knowledge.json',
        'people.json',
        'properties.json',
        'reservations.json',
        'situations.json',
        'smart_locks.json',
        'units.json',
      ].sort(),
    )
  })

  it('keeps fields it does not know', () => {
    const pack = parseArbioPack(rawWith((raw) => (node(raw['units.json'], 0).somethingNew = { nested: true })))
    expect((pack.units[0] as Record<string, unknown>).somethingNew).toEqual({ nested: true })
    // A field of the real pack that no schema declares.
    expect((pack.reservations[0] as Record<string, unknown>).sourceConnectionId).toBe('cm-main')
  })

  it('knows the documented id prefixes', () => {
    expect(RESOURCE_PREFIXES).toEqual(['cty', 'prp', 'bld', 'unt', 'rsv', 'sml', 'slc', 'cis', 'acm', 'ame', 'kne'])
    expect(isResourceId('unt', 'unt-a80ad179fd0b')).toBe(true)
    expect(isResourceId('unt', 'rsv-3eeb36b503f1')).toBe(false)
    expect(isResourceId('unt', 'unt-A80AD179FD0B')).toBe(false)
    expect(isResourceId('unt', 'unt-a80ad179fd0')).toBe(false)
  })
})

describe('loadArbioPack', () => {
  const pack = loadArbioPack()

  it('reads the snapshot time from _meta.json', () => {
    expect(pack.meta.snapshotAt).toBe('2026-11-28T10:00:00+01:00')
    expect(pack.snapshotAt).toBe('2026-11-28T09:00:00.000Z')
    expect(pack.snapshotTimezone).toBe('Europe/Berlin')
  })

  it('has as many entries per file as _meta.json states', () => {
    const counts = pack.meta.counts
    expect(pack.cities.length + pack.properties.length + pack.buildings.length).toBe(counts['properties.json'])
    expect(pack.units.length).toBe(counts['units.json'])
    expect(pack.reservations.length).toBe(counts['reservations.json'])
    expect(pack.conversations.length).toBe(counts['conversations.json'])
    expect(pack.knowledge.length).toBe(counts['knowledge.json'])
    expect(pack.people.length).toBe(counts['people.json'])
    expect(pack.lockDevices.length).toBe(counts['smart_locks.json'].devices)
    expect(pack.accessCodes.length).toBe(counts['smart_locks.json'].accessCodes)
    expect(pack.jobs.length).toBe(counts['cleaning_and_repairs.json'])
    expect(pack.emails.length).toBe(counts['emails.json'])
    expect(pack.situations.length).toBe(counts['situations.json'])
  })

  it('has the counts we expect from the pack of 27 November 2026', () => {
    expect({
      cities: pack.cities.length,
      properties: pack.properties.length,
      buildings: pack.buildings.length,
      units: pack.units.length,
      reservations: pack.reservations.length,
      conversations: pack.conversations.length,
      messages: pack.conversations.reduce((sum, conversation) => sum + conversation.messages.length, 0),
      knowledge: pack.knowledge.length,
      people: pack.people.length,
      jobs: pack.jobs.length,
      lockDevices: pack.lockDevices.length,
      accessCodes: pack.accessCodes.length,
      emails: pack.emails.length,
      situations: pack.situations.length,
    }).toEqual({
      cities: 2,
      properties: 4,
      buildings: 5,
      units: 10,
      reservations: 95,
      conversations: 39,
      messages: 155,
      knowledge: 18,
      people: 33,
      jobs: 99,
      lockDevices: 11,
      accessCodes: 70,
      emails: 5,
      situations: 14,
    })
  })

  it('is frozen', () => {
    expect(Object.isFrozen(pack)).toBe(true)
    expect(Object.isFrozen(pack.units)).toBe(true)
    expect(Object.isFrozen(pack.units[0]?.profile.wifiDetails)).toBe(true)
    expect(() => (pack.reservations as unknown[]).push({})).toThrow(TypeError)
  })

  it('resolves a relative directory against the working directory and names a missing file', () => {
    let caught: unknown
    try {
      loadArbioPack('data/arbio-pack/no-such-directory')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ArbioPackError)
    const error = caught as ArbioPackError
    expect(error.issues).toEqual([{ file: '_meta.json', path: '(file)', message: 'the file cannot be read' }])
    expect(error.message).toContain('data/arbio-pack/no-such-directory')
    expect(error.message).toContain('_meta.json')
  })
})

describe('validation errors name the file and the path', () => {
  it('a wrong type deep inside a file', () => {
    const issues = issuesOf(rawWith((raw) => (node(raw['units.json'], 2, 'profile', 'wifiDetails').ssid = 5)))
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ file: 'units.json', path: '[2].profile.wifiDetails.ssid' })
  })

  it('an id with the wrong prefix', () => {
    const issues = issuesOf(rawWith((raw) => (node(raw['reservations.json'], 3).unitResourceId = 'bld-c4dd6b9eba2c')))
    expect(issues).toEqual([{ file: 'reservations.json', path: '[3].unitResourceId', message: 'expected a unt resource id ("unt-" plus 12 hex characters)' }])
  })

  it('a value outside a documented list', () => {
    const issues = issuesOf(rawWith((raw) => (node(raw['reservations.json'], 0).lifecycleState = 'checked_in')))
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ file: 'reservations.json', path: '[0].lifecycleState' })
  })

  it('a date that is not a date and a time that is not a time', () => {
    const issues = issuesOf(
      rawWith((raw) => {
        node(raw['reservations.json'], 1).arrivalDate = '2026-02-30'
        node(raw['reservations.json'], 1).checkInTime = '3pm'
      }),
    )
    expect(issues.map((issue) => `${issue.file} ${issue.path}`)).toEqual(['reservations.json [1].arrivalDate', 'reservations.json [1].checkInTime'])
  })

  it('a missing field in a nested list of another file', () => {
    const issues = issuesOf(rawWith((raw) => delete node(raw['smart_locks.json'], 'accessCodes', 5).code))
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ file: 'smart_locks.json', path: 'accessCodes[5].code' })
  })

  it('problems in several files at once', () => {
    const issues = issuesOf(
      rawWith((raw) => {
        node(raw['people.json'], 0)._id = 'not-an-object-id'
        node(raw['_meta.json']).snapshotAt = 'yesterday'
      }),
    )
    expect(issues.map((issue) => `${issue.file} ${issue.path}`).sort()).toEqual(['_meta.json snapshotAt', 'people.json [0]._id'])
  })

  it('a reservation in a unit that does not exist', () => {
    const issues = issuesOf(rawWith((raw) => (node(raw['reservations.json'], 7).unitResourceId = 'unt-000000000000')))
    expect(issues).toEqual([{ file: 'reservations.json', path: '[7].unitResourceId', message: 'unit unt-000000000000 does not exist' }])
  })

  it('an access code for a lock that does not exist', () => {
    const issues = issuesOf(rawWith((raw) => (node(raw['smart_locks.json'], 'accessCodes', 0).smartLockResourceId = 'sml-000000000000')))
    expect(issues).toEqual([{ file: 'smart_locks.json', path: 'accessCodes[0].smartLockResourceId', message: 'lock device sml-000000000000 does not exist' }])
  })

  it('a check-in step that points to an unknown lock device', () => {
    const issues = issuesOf(rawWith((raw) => (node(raw['units.json'], 0, 'accessInfo', 'checkInSteps', 0, 'lock').smartLockResourceId = 'sml-ffffffffffff')))
    expect(issues).toEqual([
      { file: 'units.json', path: '[0].accessInfo.checkInSteps[0].lock.smartLockResourceId', message: 'lock device sml-ffffffffffff does not exist in smart_locks.json' },
    ])
  })

  it('a unit whose parent is not a building', () => {
    const issues = issuesOf(rawWith((raw) => (node(raw['units.json'], 4).parent = '7001.7102')))
    expect(issues).toEqual([{ file: 'units.json', path: '[4].parent', message: 'parent 7001.7102 is a property, expected a building' }])
  })

  it('a building whose parent is unknown, at its index in properties.json', () => {
    // Index 6 is the first building: two cities and four properties come before it.
    const issues = issuesOf(rawWith((raw) => (node(raw['properties.json'], 6).parent = '7001.9999')))
    expect(issues).toContainEqual({ file: 'properties.json', path: '[6].parent', message: 'parent 7001.9999 is unknown, expected a property' })
  })

  it('a count in _meta.json that does not match', () => {
    const issues = issuesOf(rawWith((raw) => (Array.isArray(raw['emails.json']) ? raw['emails.json'].pop() : undefined)))
    expect(issues).toEqual([{ file: '_meta.json', path: 'counts["emails.json"]', message: 'states 5 entries, the file has 4' }])
  })

  it('an id that is used twice', () => {
    const issues = issuesOf(
      rawWith((raw) => {
        node(raw['knowledge.json'], 1).resourceId = node(raw['knowledge.json'], 0).resourceId
      }),
    )
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ file: 'knowledge.json', path: '[1].resourceId' })
  })

  it('puts file and path into the message and no field values', () => {
    let message = ''
    try {
      parseArbioPack(rawWith((raw) => (node(raw['units.json'], 0, 'profile', 'wifiDetails').password = 12345)), 'some/dir')
    } catch (error) {
      message = error instanceof Error ? error.message : ''
    }
    expect(message).toContain('the Arbio pack in some/dir is not valid')
    expect(message).toContain('units.json at [0].profile.wifiDetails.password')
    expect(message).not.toContain('12345')
  })
})
