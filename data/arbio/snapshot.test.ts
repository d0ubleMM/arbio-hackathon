import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ArbioPackError, DEFAULT_PACK_DIR, parseArbioPack } from './load'
import { PACK_FILE_NAMES, type PackFileName } from './schema'
import { createScrubber, packSecrets } from './secrets'
import { loadArbioSnapshot, toReferenceSnapshot } from './snapshot'
import { loadArbioPack } from './load'

const pack = loadArbioPack()
const snapshot = toReferenceSnapshot(pack)

function rawFiles(): Record<PackFileName, unknown> {
  const raw = {} as Record<PackFileName, unknown>
  for (const file of PACK_FILE_NAMES) raw[file] = JSON.parse(readFileSync(join(DEFAULT_PACK_DIR, file), 'utf8')) as unknown
  return raw
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function at(value: unknown, ...path: (string | number)[]): Record<string, unknown> {
  let current = value
  for (const key of path) current = Array.isArray(current) ? current[Number(key)] : isRecord(current) ? current[String(key)] : undefined
  if (!isRecord(current)) throw new Error(`nothing at ${path.join('.')}`)
  return current
}

describe('createScrubber', () => {
  const scrub = createScrubber([
    { value: '4471', name: 'building_code' },
    { value: 'Ufer-4410-Loft', name: 'wifi_password' },
    { value: '12', name: 'door_code' },
  ])

  it('replaces whole tokens only, longer values first', () => {
    expect(scrub('Building door code: 4471# then Wifi: Kanalblick-41 / Ufer-4410-Loft.')).toBe('Building door code: [BUILDING_CODE]# then Wifi: Kanalblick-41 / [WIFI_PASSWORD].')
    expect(scrub('Order 144712 and 44710')).toBe('Order 144712 and 44710')
  })

  it('ignores values too short to be a secret', () => {
    expect(scrub('Top 12')).toBe('Top 12')
    expect(createScrubber([])('4471')).toBe('4471')
  })
})

describe('packSecrets', () => {
  const { secrets, scrubValues } = packSecrets(pack)

  it('reads the key box and pickup codes of the check-in messages', () => {
    const lockbox = secrets.filter((secret) => secret.name === 'lockbox_code')
    // Studio 11 (unt-04d1…): the backup key box of the unit notes, see the next test.
    expect(lockbox.filter((secret) => secret.reservationId === undefined).map((secret) => secret.unitId).sort()).toEqual(['unt-01c572fed84c', 'unt-04d1cfc2733a', 'unt-467bd4d4d64f'])
    const pickups = lockbox.filter((secret) => secret.reservationId !== undefined)
    expect(pickups.length).toBeGreaterThan(0)
    for (const pickup of pickups) {
      expect(pickup.unitId).toBe('unt-cab3955b7c25')
      expect(pickup.validUntil).toBe(snapshot.reservations.find((reservation) => reservation.id === pickup.reservationId)?.checkOut)
    }
  })

  it('S02: the backup key box code of Studio 11 is a code the verified guest may receive, not a team-only one', () => {
    const studio = secrets.filter((secret) => secret.unitId === 'unt-04d1cfc2733a' && (secret.name === 'lockbox_code' || secret.name === 'backup_code'))
    expect(studio.map((secret) => secret.name)).toEqual(['lockbox_code'])
    expect(studio[0]?.reservationId).toBeUndefined()
    expect(secrets.some((secret) => secret.name === 'backup_code')).toBe(false)
  })

  it('scrubs outdated values too, such as the old wifi password in a knowledge entry', () => {
    const outdated = scrubValues.filter((entry) => !secrets.some((secret) => secret.value === entry.value))
    expect(outdated.length).toBeGreaterThan(0)
    const article = snapshot.articles.find((entry) => entry.id === 'kne-4ce8284acf81')
    expect(article?.bodyMarkdown).toContain('[WIFI_PASSWORD]')
    expect(article?.bodyMarkdown).toContain('Kanalblick-12')
  })
})

describe('the snapshot', () => {
  it('is the same through loadArbioSnapshot', () => {
    expect(loadArbioSnapshot()).toEqual(snapshot)
  })

  it('takes building management from the points of contact, named as their e-mails sign', () => {
    const managers = snapshot.parties.filter((party) => party.role === 'building_management')
    expect(managers.map((party) => party.name)).toEqual(['Petra Brandl', 'Kanalbogen Hausverwaltung', 'Hausverwaltung Pichler & Söhne'])
    expect(managers[1]?.description).toContain('Dirk Sommer')
    const owner = snapshot.parties.find((party) => party.name === 'Herbert Lechner')
    expect(owner?.scope).toEqual([
      { level: 'property', id: 'prp-6ba760f356ae' },
      { level: 'unit', id: 'unt-cab3955b7c25' },
    ])
  })

  it('links articles to cities by the city name of the buildings', () => {
    const cityLinks = snapshot.articles.flatMap((article) => article.links.filter((link) => link.level === 'city').map((link) => link.id))
    expect(new Set(cityLinks)).toEqual(new Set(['Berlin', 'Wien']))
    expect(new Set(snapshot.buildings.map((building) => building.city))).toEqual(new Set(['Berlin', 'Wien']))
  })

  it('maps guest, automation and staff messages', () => {
    const froms = new Set(Object.values(snapshot.history).flatMap((messages) => (messages ?? []).map((message) => message.from)))
    expect(froms).toEqual(new Set(['guest', 'automation', 'staff']))
    for (const messages of Object.values(snapshot.history)) {
      for (const message of messages ?? []) {
        if (message.from === 'guest') expect(message.sentBy).toBeUndefined()
        if (message.sentBy === 'Auto-reply' || message.sentBy === 'Arbio (automatic message)') expect(message.from).toBe('automation')
      }
    }
  })

  it('names no secret value in a validation error', () => {
    const raw = rawFiles()
    const wifi = at(raw['units.json'], 0, 'profile', 'wifiDetails')
    const password = String(wifi.password)
    wifi.password = 12345
    const code = at(raw['smart_locks.json'], 'accessCodes', 0)
    const doorCode = String(code.code)
    code.smartLockResourceId = 'not-a-lock'
    let message = ''
    try {
      parseArbioPack(raw)
    } catch (error) {
      expect(error).toBeInstanceOf(ArbioPackError)
      message = error instanceof Error ? error.message : ''
    }
    expect(message).toContain('units.json')
    expect(message).toContain('smart_locks.json')
    for (const value of [password, doorCode, '12345']) expect(message).not.toContain(value)
  })
})
