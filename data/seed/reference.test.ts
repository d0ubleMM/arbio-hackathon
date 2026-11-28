import { describe, expect, it } from 'vitest'
import type { Contractor, Reservation, SeedReference, Unit } from '@core/contracts'
import { createDirectory, findReferenceIssues } from '@server/directory'
import { buildSeedReference, SEED_ANCHORS, SEED_PHONE_PREFIX, seedReference } from './reference'

// ---------------------------------------------------------------------------------------------------
// Helpers. Local times are computed here independently of the seed's own time arithmetic.
// ---------------------------------------------------------------------------------------------------

const SNAPSHOT = new Date('2026-11-28T09:00:00.000Z') // Saturday, 10:00 in Berlin
const HOUR = 3_600_000
const DAY = 24 * HOUR

const berlin = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Berlin',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
})

/** "2026-11-29" and "11:00" as the clocks in Berlin show them. */
function local(instant: string | Date): { date: string; time: string } {
  const [date = '', time = ''] = berlin.format(new Date(instant)).split(' ')
  return { date, time }
}

function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * DAY).toISOString().slice(0, 10)
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / DAY)
}

/**
 * Instants at which the seed has to hold: every time of day across two years (the step is not a multiple
 * of a day), plus the moments where date arithmetic usually breaks.
 */
function sampleInstants(): Date[] {
  const edges = [
    '2026-11-28T09:00:00.000Z', // the snapshot
    '2026-11-27T23:00:00.000Z', // midnight in Berlin
    '2026-11-27T22:59:59.999Z',
    '2026-11-28T10:00:00.000Z', // check-out time
    '2026-11-28T13:59:59.999Z', // one millisecond before check-in time
    '2026-11-28T14:00:00.000Z', // check-in time
    '2026-11-28T12:30:00.000Z', // cleaning finished
    '2026-11-29T22:59:00.000Z', // Sunday night
    '2026-03-28T12:00:00.000Z', // the day before the clocks go forward
    '2026-03-29T00:59:59.999Z', // the last moment of winter time
    '2026-03-29T01:00:00.000Z', // 03:00 summer time
    '2026-03-29T21:59:59.000Z',
    '2026-10-24T12:00:00.000Z', // the day before the clocks go back
    '2026-10-25T00:30:00.000Z', // 02:30 for the first time
    '2026-10-25T01:30:00.000Z', // 02:30 for the second time
    '2026-10-25T22:59:59.000Z',
    '2026-12-31T22:59:59.999Z', // New Year's Eve
    '2026-12-31T23:00:00.000Z', // New Year in Berlin
    '2028-02-28T12:00:00.000Z', // leap year
    '2028-02-29T12:00:00.000Z',
    '2028-03-01T00:30:00.000Z',
  ].map((iso) => new Date(iso))
  const sweep: Date[] = []
  const step = 37 * HOUR + 11 * 60_000 + 13_000
  for (let time = Date.UTC(2026, 0, 1); time < Date.UTC(2028, 0, 1); time += step) sweep.push(new Date(time))
  return [...edges, ...sweep]
}

const INSTANTS = sampleInstants()

/** One seed per instant, built once and only read by the tests that use forEveryNow. */
const SEEDS = INSTANTS.map((now) => ({ now, reference: buildSeedReference(now), label: `now = ${now.toISOString()}` }))

function forEveryNow(check: (reference: SeedReference, now: Date, label: string) => void): void {
  for (const { reference, now, label } of SEEDS) check(reference, now, label)
}

function unitOf(reference: SeedReference, unitId: string): Unit {
  const unit = reference.units.find((candidate) => candidate.id === unitId)
  if (!unit) throw new Error(`the seed has no unit ${unitId}`)
  return unit
}

function stayOf(reference: SeedReference, reservationId: string): Reservation {
  const stay = reference.reservations.find((candidate) => candidate.id === reservationId)
  if (!stay) throw new Error(`the seed has no reservation ${reservationId}`)
  return stay
}

function unitsWithout(reference: SeedReference, attributeKey: string): string[] {
  return reference.units.filter((unit) => !Object.hasOwn(unit.attributes, attributeKey)).map((unit) => unit.id)
}

function hasDuplicates(values: string[]): boolean {
  return new Set(values).size !== values.length
}

const seed = buildSeedReference(SNAPSHOT)

// ---------------------------------------------------------------------------------------------------

describe('buildings and units', () => {
  it('has two buildings in Berlin that operate in German', () => {
    expect(seed.buildings).toHaveLength(2)
    for (const building of seed.buildings) {
      expect(building.address.city).toBe('Berlin')
      expect(building.address.postalCode).toMatch(/^1\d{4}$/)
      expect(building.address.country).toBe('DE')
      expect(building.timezone).toBe('Europe/Berlin')
      expect(building.operatingLanguage).toBe('de')
      expect(building.name.length).toBeGreaterThan(0)
      expect(building.address.street).toMatch(/\d/)
    }
  })

  it('has one building with six units and one with three', () => {
    const counts = seed.buildings.map((building) => seed.units.filter((unit) => unit.buildingId === building.id).length)
    expect(counts.sort()).toEqual([3, 6])
    expect(seed.units).toHaveLength(9)
  })

  it('gives every unit its own label and a floor', () => {
    expect(hasDuplicates(seed.units.map((unit) => unit.label))).toBe(false)
    for (const unit of seed.units) {
      expect(unit.label.length).toBeGreaterThan(3)
      expect(unit.floor).toMatch(/^(EG|\d\. OG)/)
    }
  })
})

describe('referential integrity', () => {
  it('has no inconsistency at any point in time', () => {
    forEveryNow((reference, _now, label) => {
      expect(findReferenceIssues(reference), label).toEqual([])
    })
  })

  it('resolves every id', () => {
    const buildingIds = new Set<string>(seed.buildings.map((building) => building.id))
    const unitIds = new Set<string>(seed.units.map((unit) => unit.id))
    const guestIds = new Set<string>(seed.guests.map((guest) => guest.id))
    for (const unit of seed.units) expect(buildingIds.has(unit.buildingId), unit.id).toBe(true)
    for (const stay of seed.reservations) {
      expect(unitIds.has(stay.unitId), stay.id).toBe(true)
      expect(guestIds.has(stay.guestId), stay.id).toBe(true)
    }
    for (const secret of seed.secrets) expect(unitIds.has(secret.unitId)).toBe(true)
    for (const contractor of seed.contractors) {
      if (contractor.serviceBuildingIds === 'all') continue
      expect(contractor.serviceBuildingIds.length).toBeGreaterThan(0)
      for (const buildingId of contractor.serviceBuildingIds) expect(buildingIds.has(buildingId), contractor.id).toBe(true)
    }
  })

  it('uses every id once', () => {
    const collections = [seed.buildings, seed.units, seed.guests, seed.reservations, seed.contractors, seed.staff]
    for (const collection of collections) expect(hasDuplicates(collection.map((entry) => entry.id))).toBe(false)
    expect(hasDuplicates(collections.flatMap((collection) => collection.map((entry) => entry.id)))).toBe(false)
  })

  it('has no guest without a reservation and no building without units', () => {
    for (const guest of seed.guests) expect(seed.reservations.some((stay) => stay.guestId === guest.id), guest.id).toBe(true)
    for (const building of seed.buildings) expect(seed.units.some((unit) => unit.buildingId === building.id)).toBe(true)
  })

  it('names situations in SEED_ANCHORS that exist', () => {
    const directory = createDirectory(seed)
    expect(directory.getBuilding(SEED_ANCHORS.centralSupplyBuildingId)).toBeDefined()
    expect(directory.getBuilding(SEED_ANCHORS.ownBoilerBuildingId)).toBeDefined()
    expect(directory.getUnit(SEED_ANCHORS.backToBack.unitId)).toBeDefined()
    expect(directory.getUnit(SEED_ANCHORS.vacantUnit.unitId)).toBeDefined()
    const reservationIds = [
      SEED_ANCHORS.backToBack.departingReservationId,
      SEED_ANCHORS.backToBack.arrivingReservationId,
      SEED_ANCHORS.freshArrivalReservationId,
      SEED_ANCHORS.unknownTapReservationId,
      SEED_ANCHORS.unknownBoilerReservationId,
      SEED_ANCHORS.vacantUnit.pastReservationId,
      SEED_ANCHORS.vacantUnit.cancelledReservationId,
      SEED_ANCHORS.vacantUnit.upcomingReservationId,
    ]
    for (const id of reservationIds) expect(directory.getReservation(id), id).toBeDefined()
  })
})

describe('unit attributes', () => {
  const TASK_KEYS = [
    'lock.type',
    'heating.type',
    'boiler.location',
    'boiler.model',
    'router.location',
    'router.model',
    'fusebox.location',
    'water.main_valve_location',
    'bathroom.tap.model',
    'kitchen.tap.model',
    'shower.fitting.model',
    'washing_machine.model',
    'hot_water.supply',
    'wifi.ssid',
  ]

  it('uses dotted lower-case keys', () => {
    for (const unit of seed.units) {
      for (const key of Object.keys(unit.attributes)) expect(key, unit.id).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/)
    }
  })

  it('holds filled strings, finite numbers and booleans, and all three kinds occur', () => {
    const kinds = new Set<string>()
    for (const unit of seed.units) {
      for (const [key, value] of Object.entries(unit.attributes)) {
        kinds.add(typeof value)
        if (typeof value === 'string') expect(value.trim(), `${unit.id} ${key}`).toBe(value)
        if (typeof value === 'string') expect(value.length, `${unit.id} ${key}`).toBeGreaterThan(0)
        if (typeof value === 'number') expect(Number.isFinite(value), `${unit.id} ${key}`).toBe(true)
      }
    }
    expect([...kinds].sort()).toEqual(['boolean', 'number', 'string'])
  })

  it('knows the basics of every unit', () => {
    const basics = ['lock.type', 'heating.type', 'hot_water.supply', 'boiler.location', 'router.model', 'wifi.ssid', 'fusebox.location', 'kitchen.tap.model', 'shower.fitting.model', 'washing_machine.model', 'capacity.max_guests']
    for (const key of basics) expect(unitsWithout(seed, key), key).toEqual([])
  })

  it('knows everything about the back-to-back unit', () => {
    const unit = unitOf(seed, SEED_ANCHORS.backToBack.unitId)
    for (const key of TASK_KEYS) expect(Object.hasOwn(unit.attributes, key), key).toBe(true)
    expect(unit.attributes['bathroom.tap.model']).toContain('Grohe')
  })

  it('leaves exactly the documented gaps', () => {
    expect(unitsWithout(seed, 'water.main_valve_location')).toEqual(['unit_amsel_12', 'unit_amsel_31', 'unit_weide_3'])
    expect(unitsWithout(seed, 'bathroom.tap.model')).toEqual(['unit_amsel_21'])
    expect(unitsWithout(seed, 'boiler.model')).toEqual(['unit_weide_2'])
    expect(unitsWithout(seed, 'router.location')).toEqual(['unit_amsel_31'])
    expect(unitsWithout(seed, 'lock.backup.location')).toEqual(['unit_weide_2'])
  })

  it('has gaps where a guest is in house, so that they matter', () => {
    const inHouseUnits = new Set<string>(seed.reservations.filter((stay) => stay.status === 'in_house').map((stay) => stay.unitId))
    expect(unitsWithout(seed, 'water.main_valve_location').filter((unitId) => inHouseUnits.has(unitId)).length).toBeGreaterThanOrEqual(2)
    expect(inHouseUnits.has('unit_amsel_21')).toBe(true)
    expect(inHouseUnits.has('unit_weide_2')).toBe(true)
    expect(stayOf(seed, SEED_ANCHORS.unknownTapReservationId).unitId).toBe('unit_amsel_21')
    expect(stayOf(seed, SEED_ANCHORS.unknownBoilerReservationId).unitId).toBe('unit_weide_2')
  })

  it('supplies hot water centrally in one building and by a boiler per unit in the other', () => {
    const supplyIn = (buildingId: string): string[] => [
      ...new Set(seed.units.filter((unit) => unit.buildingId === buildingId).map((unit) => String(unit.attributes['hot_water.supply']))),
    ]
    expect(supplyIn(SEED_ANCHORS.centralSupplyBuildingId)).toEqual(['central'])
    expect(supplyIn(SEED_ANCHORS.ownBoilerBuildingId)).toEqual(['boiler'])
    expect(seed.units.filter((unit) => unit.buildingId === SEED_ANCHORS.centralSupplyBuildingId)).toHaveLength(6)
  })

  it('gives every unit its own wifi network name', () => {
    expect(hasDuplicates(seed.units.map((unit) => String(unit.attributes['wifi.ssid'])))).toBe(false)
  })
})

describe('secrets', () => {
  it('has a door code and a wifi password for every unit', () => {
    for (const unit of seed.units) {
      expect(unit.secrets, unit.id).toContain('door_code')
      expect(unit.secrets, unit.id).toContain('wifi_password')
    }
  })

  it('lists on each unit exactly the secrets that are supplied for it', () => {
    for (const unit of seed.units) {
      const supplied = seed.secrets.filter((secret) => secret.unitId === unit.id).map((secret) => secret.name)
      expect([...unit.secrets].sort(), unit.id).toEqual([...supplied].sort())
      expect(hasDuplicates(supplied), unit.id).toBe(false)
    }
  })

  it('has a key box code exactly where a backup key exists', () => {
    for (const unit of seed.units) {
      expect(unit.secrets.includes('lockbox_code'), unit.id).toBe(unit.attributes['lock.backup.type'] === 'key_box')
    }
    expect(seed.units.filter((unit) => unit.attributes['lock.backup.type'] === 'none').map((unit) => unit.id)).toEqual(['unit_weide_2'])
  })

  it('uses obviously fake values that differ from unit to unit', () => {
    for (const secret of seed.secrets) expect(secret.value, `${secret.unitId} ${secret.name}`).toMatch(/^demo-/i)
    expect(hasDuplicates(seed.secrets.map((secret) => secret.value))).toBe(false)
  })

  it('keeps secret values out of everything else', () => {
    const { secrets, ...rest } = seed
    const everythingElse = JSON.stringify(rest)
    for (const secret of secrets) expect(everythingElse).not.toContain(secret.value)
    expect(everythingElse).not.toMatch(/demo-/i)
  })
})

describe('reference pictures', () => {
  it('has one picture per room for every unit, taken by the cleaning crew', () => {
    for (const unit of seed.units) {
      expect(unit.referenceMedia.map((media) => media.room), unit.id).toEqual(['bathroom', 'kitchen', 'living', 'bedroom'])
      for (const media of unit.referenceMedia) expect(media.source).toBe('cleaning')
    }
  })

  it('uses ids that are unique and safe as file names', () => {
    const mediaIds = seed.units.flatMap((unit) => unit.referenceMedia.map((media) => media.mediaId))
    expect(mediaIds).toHaveLength(36)
    expect(hasDuplicates(mediaIds)).toBe(false)
    for (const mediaId of mediaIds) expect(mediaId).toMatch(/^ref_[a-z0-9_]+$/)
    expect(mediaIds).toContain('ref_amsel_11_bathroom')
  })

  it('dates the pictures to the last cleaning: in the past, and before the guest who is in house arrived', () => {
    forEveryNow((reference, now, label) => {
      for (const unit of reference.units) {
        const takenAt = new Set(unit.referenceMedia.map((media) => media.takenAt))
        expect(takenAt.size, `${label} ${unit.id}`).toBe(1)
        const [taken = ''] = takenAt
        expect(Date.parse(taken), `${label} ${unit.id}`).toBeLessThanOrEqual(now.getTime())
        expect(local(taken).time, `${label} ${unit.id}`).toBe('13:30')
        const current = reference.reservations.find((stay) => stay.unitId === unit.id && stay.status === 'in_house')
        if (current) expect(local(taken).date, `${label} ${unit.id}`).toBe(local(current.checkIn).date)
        const departed = reference.reservations.filter((stay) => stay.unitId === unit.id && stay.status === 'checked_out')
        for (const stay of departed) expect(Date.parse(taken), `${label} ${unit.id}`).toBeGreaterThan(Date.parse(stay.checkOut))
      }
    })
  })
})

describe('guests', () => {
  it('speaks German and English', () => {
    expect([...new Set(seed.guests.map((guest) => guest.language))].sort()).toEqual(['de', 'en'])
    const inHouse = new Set<string>(seed.reservations.filter((stay) => stay.status === 'in_house').map((stay) => stay.guestId))
    const languagesInHouse = new Set(seed.guests.filter((guest) => inHouse.has(guest.id)).map((guest) => guest.language))
    expect([...languagesInHouse].sort()).toEqual(['de', 'en'])
  })

  it('has distinct names', () => {
    expect(hasDuplicates(seed.guests.map((guest) => guest.displayName))).toBe(false)
    for (const guest of seed.guests) expect(guest.displayName).toMatch(/\S+ \S+/)
  })

  it('uses only phone numbers from the fictional range, each once', () => {
    const phones = seed.guests.flatMap((guest) => (guest.phoneE164 === undefined ? [] : [guest.phoneE164]))
    expect(phones.length).toBeGreaterThanOrEqual(seed.guests.length - 1)
    for (const phone of phones) expect(phone).toMatch(/^\+4915555501\d{2}$/)
    for (const phone of phones) expect(phone.startsWith(SEED_PHONE_PREFIX)).toBe(true)
    expect(hasDuplicates(phones)).toBe(false)
  })

  it('gives every guest who is in house a phone, for one-time codes', () => {
    forEveryNow((reference, _now, label) => {
      const inHouse = new Set<string>(reference.reservations.filter((stay) => stay.status === 'in_house').map((stay) => stay.guestId))
      for (const guest of reference.guests) {
        if (inHouse.has(guest.id)) expect(guest.phoneE164, `${label} ${guest.id}`).toBeDefined()
      }
    })
  })

  it('uses only e-mail addresses on a reserved example domain', () => {
    const emails = seed.guests.flatMap((guest) => (guest.email === undefined ? [] : [guest.email]))
    expect(emails.length).toBeGreaterThan(0)
    for (const email of emails) expect(email).toMatch(/^[a-z.]+@guest\.example$/)
    expect(hasDuplicates(emails)).toBe(false)
  })
})

describe('reservations, whenever the system starts', () => {
  it('gives every reservation the status that its times imply', () => {
    forEveryNow((reference, now, label) => {
      for (const stay of reference.reservations) {
        const checkIn = Date.parse(stay.checkIn)
        const checkOut = Date.parse(stay.checkOut)
        const context = `${label} ${stay.id}`
        expect(checkIn, context).toBeLessThan(checkOut)
        if (stay.status === 'upcoming') expect(checkIn, context).toBeGreaterThan(now.getTime())
        if (stay.status === 'checked_out') expect(checkOut, context).toBeLessThanOrEqual(now.getTime())
        if (stay.status === 'in_house') {
          expect(checkIn, context).toBeLessThanOrEqual(now.getTime())
          expect(checkOut, context).toBeGreaterThan(now.getTime())
        }
      }
    })
  })

  it('writes times as UTC with milliseconds, check-in at 15:00 and check-out at 11:00 local time', () => {
    forEveryNow((reference, _now, label) => {
      for (const stay of reference.reservations) {
        expect(stay.checkIn, label).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/)
        expect(stay.checkOut, label).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/)
        expect(local(stay.checkIn).time, `${label} ${stay.id}`).toBe('15:00')
        expect(local(stay.checkOut).time, `${label} ${stay.id}`).toBe('11:00')
      }
    })
  })

  it('has a unit whose guest leaves tomorrow morning and whose next guest arrives tomorrow afternoon', () => {
    forEveryNow((reference, now, label) => {
      const tomorrow = shiftDate(local(now).date, 1)
      const departing = stayOf(reference, SEED_ANCHORS.backToBack.departingReservationId)
      const arriving = stayOf(reference, SEED_ANCHORS.backToBack.arrivingReservationId)

      expect(departing.status, label).toBe('in_house')
      expect(arriving.status, label).toBe('upcoming')
      expect(departing.unitId, label).toBe(SEED_ANCHORS.backToBack.unitId)
      expect(arriving.unitId, label).toBe(SEED_ANCHORS.backToBack.unitId)
      expect(arriving.guestId, label).not.toBe(departing.guestId)
      expect(local(departing.checkOut), label).toEqual({ date: tomorrow, time: '11:00' })
      expect(local(arriving.checkIn), label).toEqual({ date: tomorrow, time: '15:00' })

      // The gap between the two is the only time in which the apartment is empty.
      const directory = createDirectory(reference)
      expect(directory.nextCheckIn(departing.unitId, departing.checkOut)?.id, label).toBe(arriving.id)
      expect(directory.previousCheckOut(arriving.unitId, arriving.checkIn)?.id, label).toBe(departing.id)
    })
  })

  it('has several guests in house in the building with central supply, and guests in house in the other', () => {
    forEveryNow((reference, _now, label) => {
      const inHouseIn = (buildingId: string): number =>
        reference.reservations.filter((stay) => stay.status === 'in_house' && unitOf(reference, stay.unitId).buildingId === buildingId).length
      expect(inHouseIn(SEED_ANCHORS.centralSupplyBuildingId), label).toBe(5)
      expect(inHouseIn(SEED_ANCHORS.ownBoilerBuildingId), label).toBe(2)
    })
  })

  it('has upcoming, checked-out and cancelled reservations besides the guests in house', () => {
    forEveryNow((reference, _now, label) => {
      const count = (status: Reservation['status']): number => reference.reservations.filter((stay) => stay.status === status).length
      expect({ in_house: count('in_house'), upcoming: count('upcoming'), checked_out: count('checked_out'), cancelled: count('cancelled') }, label).toEqual({
        in_house: 7,
        upcoming: 3,
        checked_out: 2,
        cancelled: 1,
      })
    })
  })

  it('keeps every guest who is in house at least until tomorrow, so the picture is stable for the day', () => {
    forEveryNow((reference, now, label) => {
      const today = local(now).date
      for (const stay of reference.reservations) {
        if (stay.status === 'in_house') expect(daysBetween(today, local(stay.checkOut).date), `${label} ${stay.id}`).toBeGreaterThanOrEqual(1)
        if (stay.status === 'upcoming') expect(daysBetween(today, local(stay.checkIn).date), `${label} ${stay.id}`).toBeGreaterThanOrEqual(1)
        if (stay.status === 'checked_out') expect(daysBetween(local(stay.checkOut).date, today), `${label} ${stay.id}`).toBeGreaterThanOrEqual(1)
      }
    })
  })

  it('has a guest who checked in at the most recent check-in time, at most a day ago', () => {
    forEveryNow((reference, now, label) => {
      const fresh = stayOf(reference, SEED_ANCHORS.freshArrivalReservationId)
      const sinceCheckIn = now.getTime() - Date.parse(fresh.checkIn)
      expect(fresh.status, label).toBe('in_house')
      expect(sinceCheckIn, label).toBeGreaterThanOrEqual(0)
      // A day has 25 hours when the clocks go back.
      expect(sinceCheckIn, label).toBeLessThan(25 * HOUR)
      expect(daysBetween(local(fresh.checkIn).date, local(now).date), label).toBeLessThanOrEqual(1)
      // No later check-in time has passed: the one of today is still ahead, or it is the one that was used.
      const checkInToday = local(now).time >= '15:00'
      expect(local(fresh.checkIn).date, label).toBe(checkInToday ? local(now).date : shiftDate(local(now).date, -1))
    })
  })

  it('has a vacant unit with a past stay, a cancelled booking that would cover today, and an upcoming stay', () => {
    forEveryNow((reference, now, label) => {
      const { unitId, pastReservationId, cancelledReservationId, upcomingReservationId } = SEED_ANCHORS.vacantUnit
      const cancelled = stayOf(reference, cancelledReservationId)
      expect(stayOf(reference, pastReservationId).status, label).toBe('checked_out')
      expect(stayOf(reference, upcomingReservationId).status, label).toBe('upcoming')
      expect(cancelled.status, label).toBe('cancelled')
      expect(Date.parse(cancelled.checkIn), label).toBeLessThan(now.getTime())
      expect(Date.parse(cancelled.checkOut), label).toBeGreaterThan(now.getTime())
      expect(reference.reservations.filter((stay) => stay.unitId === unitId && stay.status === 'in_house'), label).toEqual([])
    })
  })

  it('counts nights as calendar nights and prices them at a whole-euro nightly rate', () => {
    forEveryNow((reference, _now, label) => {
      for (const stay of reference.reservations) {
        const context = `${label} ${stay.id}`
        expect(stay.nights, context).toBe(daysBetween(local(stay.checkIn).date, local(stay.checkOut).date))
        expect(stay.nights, context).toBeGreaterThanOrEqual(1)
        expect(stay.totalPrice.currency, context).toBe('EUR')
        const nightlyRate = stay.totalPrice.amountMinor / stay.nights
        expect(nightlyRate % 100, context).toBe(0)
        expect(nightlyRate, context).toBeGreaterThanOrEqual(60_00)
        expect(nightlyRate, context).toBeLessThanOrEqual(250_00)
      }
    })
  })

  it('charges the same nightly rate for the same unit unless the stay is long', () => {
    const rates = new Map<string, Set<number>>()
    for (const stay of seed.reservations) {
      if (stay.nights >= 14) continue
      const ratesOfUnit = rates.get(stay.unitId) ?? new Set<number>()
      rates.set(stay.unitId, ratesOfUnit.add(stay.totalPrice.amountMinor / stay.nights))
    }
    for (const [unitId, ratesOfUnit] of rates) expect(ratesOfUnit.size, unitId).toBe(1)
  })

  it('never puts more guests into a unit than it sleeps', () => {
    for (const stay of seed.reservations) {
      expect(stay.guestCount, stay.id).toBeGreaterThanOrEqual(1)
      expect(stay.guestCount, stay.id).toBeLessThanOrEqual(Number(unitOf(seed, stay.unitId).attributes['capacity.max_guests']))
    }
  })

  it('lists the back-to-back guest first, where a demo that takes the first reservation finds it', () => {
    expect(seed.reservations[0]?.id).toBe(SEED_ANCHORS.backToBack.departingReservationId)
    expect(createDirectory(seed).listReservations()[0]?.id).toBe(SEED_ANCHORS.backToBack.departingReservationId)
  })

  it('books through several channels', () => {
    expect(new Set(seed.reservations.map((stay) => stay.channel)).size).toBeGreaterThanOrEqual(3)
  })
})

describe('contractors', () => {
  const regular = seed.contractors.filter((contractor) => !contractor.external)
  const external = seed.contractors.filter((contractor) => contractor.external)
  const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const

  /** Whether the contractor works at this local time ("HH:mm") on this weekday (0 = Sunday). */
  function works(contractor: Contractor, weekday: (typeof WEEKDAYS)[number], time: string): boolean {
    return (contractor.workingHours[weekday] ?? []).some((slot) => slot.from <= time && time < slot.to)
  }

  it('has the cast: three trades, two cleaning crews, local operations and one external emergency service', () => {
    const byId = new Map<string, Contractor>(seed.contractors.map((contractor) => [contractor.id, contractor]))
    expect([...byId.keys()]).toEqual(['ctr_plumber', 'ctr_heating_electric', 'ctr_handyman', 'ctr_cleaning_1', 'ctr_cleaning_2', 'ctr_local_ops', 'ctr_emergency'])
    expect(byId.get('ctr_plumber')).toMatchObject({ team: 'maintenance', external: false })
    expect(byId.get('ctr_plumber')?.skills).toContain('plumbing')
    expect(byId.get('ctr_heating_electric')?.skills).toEqual(expect.arrayContaining(['heating', 'electrical']))
    expect(byId.get('ctr_handyman')?.skills).toContain('general')
    expect(seed.contractors.filter((contractor) => contractor.team === 'cleaning')).toHaveLength(2)
    expect(seed.contractors.filter((contractor) => contractor.team === 'local_ops')).toHaveLength(1)
    expect(external.map((contractor) => contractor.id)).toEqual(['ctr_emergency'])
    expect(external[0]).toMatchObject({ team: 'maintenance', serviceBuildingIds: 'all' })
  })

  it('lists the external firm last, so that a regular partner is found first', () => {
    expect(seed.contractors.at(-1)?.external).toBe(true)
  })

  it('reaches everyone on a verified WhatsApp address from the fictional range', () => {
    for (const contractor of seed.contractors) {
      expect(contractor.contact.channel).toBe('whatsapp')
      expect(contractor.contact.verified).toBe(true)
      expect(contractor.contact.addressE164, contractor.id).toMatch(/^\+4915555501\d{2}$/)
    }
    const addresses = seed.contractors.map((contractor) => contractor.contact.addressE164)
    const guestPhones = seed.guests.map((guest) => guest.phoneE164)
    expect(hasDuplicates(addresses)).toBe(false)
    for (const address of addresses) expect(guestPhones).not.toContain(address)
  })

  it('gives everyone skills, a name of their own, and lower-case skill names', () => {
    expect(hasDuplicates(seed.contractors.map((contractor) => contractor.name))).toBe(false)
    for (const contractor of seed.contractors) {
      expect(contractor.skills.length, contractor.id).toBeGreaterThan(0)
      for (const skill of contractor.skills) expect(skill, contractor.id).toMatch(/^[a-z][a-z_]*$/)
    }
  })

  it('writes working hours as ordered "HH:mm" slots that do not overlap', () => {
    for (const contractor of seed.contractors) {
      for (const weekday of WEEKDAYS) {
        const slots = contractor.workingHours[weekday] ?? []
        slots.forEach((slot, index) => {
          expect(slot.from, contractor.id).toMatch(/^([01]\d|2[0-3]):[0-5]\d$/)
          expect(slot.to, contractor.id).toMatch(/^([01]\d|2[0-3]):[0-5]\d$/)
          expect(slot.from < slot.to, contractor.id).toBe(true)
          const previous = slots[index - 1]
          if (previous) expect(previous.to <= slot.from, contractor.id).toBe(true)
        })
      }
    }
  })

  it('has nobody but the external firm on Sundays', () => {
    for (const contractor of regular) expect(contractor.workingHours[0] ?? [], contractor.id).toEqual([])
    for (const time of ['00:00', '03:30', '09:00', '12:00', '18:00', '23:30']) {
      expect(seed.contractors.filter((contractor) => works(contractor, 0, time)).map((contractor) => contractor.id), time).toEqual(['ctr_emergency'])
    }
  })

  it('has nobody but the external firm in the evening and at night', () => {
    for (const weekday of WEEKDAYS) {
      for (const time of ['00:30', '05:00', '06:59', '18:00', '20:15', '22:00', '23:45']) {
        expect(seed.contractors.filter((contractor) => works(contractor, weekday, time)).map((contractor) => contractor.id), `${weekday} ${time}`).toEqual(['ctr_emergency'])
      }
    }
  })

  it('has every regular partner at work on a Tuesday morning, and gaps during the week', () => {
    expect(regular.filter((contractor) => works(contractor, 2, '10:30'))).toHaveLength(regular.length)
    const at = (weekday: (typeof WEEKDAYS)[number], time: string): string[] =>
      regular.filter((contractor) => works(contractor, weekday, time)).map((contractor) => contractor.id)
    expect(at(2, '12:30')).not.toContain('ctr_plumber') // lunch break
    expect(at(5, '15:00')).not.toContain('ctr_heating_electric') // short Friday
    expect(at(6, '10:30')).not.toContain('ctr_heating_electric') // no Saturday
    expect(at(6, '10:30')).toContain('ctr_plumber')
    expect(at(6, '15:00')).toEqual(['ctr_cleaning_1', 'ctr_cleaning_2', 'ctr_local_ops'])
  })

  it('covers both buildings with cleaning, with a stand-in only for the larger one', () => {
    const cleaningFor = (buildingId: string): string[] =>
      seed.contractors
        .filter((contractor) => contractor.team === 'cleaning' && (contractor.serviceBuildingIds === 'all' || contractor.serviceBuildingIds.some((id) => id === buildingId)))
        .map((contractor) => contractor.id)
    expect(cleaningFor(SEED_ANCHORS.centralSupplyBuildingId)).toEqual(['ctr_cleaning_1', 'ctr_cleaning_2'])
    expect(cleaningFor(SEED_ANCHORS.ownBoilerBuildingId)).toEqual(['ctr_cleaning_2'])
  })
})

describe('staff', () => {
  it('has two members', () => {
    expect(seed.staff).toHaveLength(2)
    expect(hasDuplicates(seed.staff.map((member) => member.name))).toBe(false)
    for (const member of seed.staff) expect(member.name).toMatch(/\S+ \S+/)
  })
})

describe('buildSeedReference is a pure function of now', () => {
  it('returns the same data for the same now', () => {
    for (const now of INSTANTS.slice(0, 40)) {
      const first = buildSeedReference(now)
      const second = buildSeedReference(new Date(now.getTime()))
      expect(second).toEqual(first)
      expect(JSON.stringify(second)).toBe(JSON.stringify(first))
    }
  })

  it('returns new objects on every call', () => {
    const first = buildSeedReference(SNAPSHOT)
    const second = buildSeedReference(SNAPSHOT)
    expect(first).not.toBe(second)
    expect(first.units[0]).not.toBe(second.units[0])
    expect(first.units[0]?.attributes).not.toBe(second.units[0]?.attributes)
    expect(first.contractors[0]?.workingHours[1]).not.toBe(second.contractors[0]?.workingHours[1])
    expect(first.contractors[3]?.serviceBuildingIds).not.toBe(second.contractors[3]?.serviceBuildingIds)

    // Wrecking one result must not show in the next one.
    for (const unit of first.units) {
      unit.attributes['wifi.ssid'] = 'changed'
      unit.secrets.length = 0
      unit.referenceMedia.length = 0
    }
    for (const contractor of first.contractors) {
      contractor.skills.length = 0
      contractor.contact.addressE164 = 'changed'
      contractor.workingHours = {}
    }
    first.reservations.length = 0
    first.guests.length = 0
    first.secrets.length = 0
    expect(buildSeedReference(SNAPSHOT)).toEqual(second)
  })

  it('does not change the date it is given', () => {
    const now = new Date(SNAPSHOT.getTime())
    buildSeedReference(now)
    expect(now.getTime()).toBe(SNAPSHOT.getTime())
  })

  it('moves the reservations with now and keeps everything else', () => {
    const later = buildSeedReference(new Date(SNAPSHOT.getTime() + 3 * DAY))
    expect(later.reservations.map((stay) => stay.id)).toEqual(seed.reservations.map((stay) => stay.id))
    expect(later.reservations.map((stay) => stay.status)).toEqual(seed.reservations.map((stay) => stay.status))
    for (const stay of later.reservations) {
      const before = stayOf(seed, stay.id)
      expect(Date.parse(stay.checkIn) - Date.parse(before.checkIn), stay.id).toBe(3 * DAY)
      expect(stay.nights).toBe(before.nights)
      expect(stay.totalPrice).toEqual(before.totalPrice)
    }
    expect({ ...later, reservations: [], units: later.units.map((unit) => ({ ...unit, referenceMedia: [] })) }).toEqual({
      ...seed,
      reservations: [],
      units: seed.units.map((unit) => ({ ...unit, referenceMedia: [] })),
    })
  })

  it('lays the reservations out by the calendar in Berlin, not by the UTC date', () => {
    // 23:30 UTC on the 28th is already the 29th in Berlin: "tomorrow" is the 30th.
    const lateEvening = buildSeedReference(new Date('2026-11-28T23:30:00.000Z'))
    expect(stayOf(lateEvening, SEED_ANCHORS.backToBack.departingReservationId).checkOut).toBe('2026-11-30T10:00:00.000Z')
    // In summer the same wall-clock times are one hour earlier in UTC.
    const summer = buildSeedReference(new Date('2026-07-15T08:00:00.000Z'))
    expect(stayOf(summer, SEED_ANCHORS.backToBack.departingReservationId).checkOut).toBe('2026-07-16T09:00:00.000Z')
    expect(stayOf(summer, SEED_ANCHORS.backToBack.arrivingReservationId).checkIn).toBe('2026-07-16T13:00:00.000Z')
  })

  it('rejects a date that is not a date', () => {
    expect(() => buildSeedReference(new Date('not a date'))).toThrow('not a valid date')
  })
})

describe('seedReference', () => {
  it('is the seed as of process start', () => {
    const fresh = buildSeedReference(new Date())
    expect(seedReference.units).toHaveLength(9)
    expect(seedReference.reservations.map((stay) => stay.id)).toEqual(fresh.reservations.map((stay) => stay.id))
    expect(seedReference.contractors).toEqual(fresh.contractors)
    expect(findReferenceIssues(seedReference)).toEqual([])
    const departing = stayOf(seedReference, SEED_ANCHORS.backToBack.departingReservationId)
    expect(Date.parse(departing.checkOut)).toBeGreaterThan(Date.now() - DAY)
  })
})
