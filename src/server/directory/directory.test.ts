import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { BuildingId, ContractorId, Directory, GuestId, UnitId } from '@core/contracts'
import { buildSeedReference, SEED_ANCHORS } from '@data/seed/reference'
import { createDirectory, createReloadableDirectory } from './index'
import { at, fixture, ids, nth, res } from './test-fixture'

const idsOf = (items: { id: string }[]): string[] => items.map((item) => item.id)

describe('lookups by id', () => {
  const directory = createDirectory(fixture())

  it('finds every kind of entry by its id', () => {
    expect(directory.getBuilding(ids.north)?.name).toBe('North House')
    expect(directory.getUnit(ids.flatA)?.label).toBe('Flat A')
    expect(directory.getGuest(asId<GuestId>('g_2'))?.displayName).toBe('Guest Two')
    expect(directory.getReservation(res('r_now'))?.unitId).toBe(ids.flatA)
    expect(directory.getContractor(ids.plumber)?.team).toBe('maintenance')
  })

  it('returns undefined for ids that do not exist', () => {
    expect(directory.getBuilding(asId<BuildingId>('nope'))).toBeUndefined()
    expect(directory.getUnit(asId<UnitId>('nope'))).toBeUndefined()
    expect(directory.getGuest(asId<GuestId>('nope'))).toBeUndefined()
    expect(directory.getReservation(res('nope'))).toBeUndefined()
    expect(directory.getContractor(asId<ContractorId>('nope'))).toBeUndefined()
  })

  it('does not treat an id of one kind as an id of another kind', () => {
    expect(directory.getUnit(asId<UnitId>(ids.north))).toBeUndefined()
    expect(directory.getBuilding(asId<BuildingId>(ids.flatA))).toBeUndefined()
  })

  it('hands out the same object on every call', () => {
    expect(directory.getUnit(ids.flatA)).toBe(directory.getUnit(ids.flatA))
    expect(directory.listUnitsInBuilding(ids.north)[0]).toBe(directory.getUnit(ids.flatA))
  })
})

describe('listings', () => {
  const directory = createDirectory(fixture())

  it('lists buildings and reservations in the order of the source data', () => {
    expect(idsOf(directory.listBuildings())).toEqual([ids.north, ids.south])
    expect(idsOf(directory.listReservations())).toEqual(['r_later', 'r_now', 'r_cancelled_next', 'r_next', 'r_cancelled_past', 'r_past', 'r_south'])
  })

  it('lists the units of one building', () => {
    expect(idsOf(directory.listUnitsInBuilding(ids.north))).toEqual([ids.flatA, ids.flatB])
    expect(idsOf(directory.listUnitsInBuilding(ids.south))).toEqual([ids.flatC])
    expect(directory.listUnitsInBuilding(asId<BuildingId>('nope'))).toEqual([])
  })

  it('lists the reservations of one unit by check-in time, cancelled ones included', () => {
    expect(idsOf(directory.listReservationsForUnit(ids.flatA))).toEqual(['r_past', 'r_cancelled_past', 'r_now', 'r_cancelled_next', 'r_next', 'r_later'])
    expect(directory.listReservationsForUnit(ids.flatB)).toEqual([])
    expect(directory.listReservationsForUnit(asId<UnitId>('nope'))).toEqual([])
  })
})

describe('nextCheckIn', () => {
  const directory = createDirectory(fixture())

  it('returns the first reservation that checks in after the given time and skips cancelled ones', () => {
    expect(directory.nextCheckIn(ids.flatA, at('2026-11-29T10:00:00.000Z'))?.id).toBe('r_next')
    expect(directory.nextCheckIn(ids.flatA, at('2026-11-10T00:00:00.000Z'))?.id).toBe('r_past')
    // Without skipping, the cancelled booking of the 24th would come first.
    expect(directory.nextCheckIn(ids.flatA, at('2026-11-20T14:00:00.000Z'))?.id).toBe('r_now')
  })

  it('means strictly after: a check-in at exactly the given time does not count', () => {
    expect(directory.nextCheckIn(ids.flatA, at('2026-11-29T13:59:59.999Z'))?.id).toBe('r_next')
    expect(directory.nextCheckIn(ids.flatA, at('2026-11-29T14:00:00.000Z'))?.id).toBe('r_later')
  })

  it('returns undefined when nothing follows, for a unit without reservations and for an unknown unit', () => {
    expect(directory.nextCheckIn(ids.flatA, at('2026-12-05T14:00:00.000Z'))).toBeUndefined()
    expect(directory.nextCheckIn(ids.flatB, at('2026-01-01T00:00:00.000Z'))).toBeUndefined()
    expect(directory.nextCheckIn(asId<UnitId>('nope'), at('2026-01-01T00:00:00.000Z'))).toBeUndefined()
  })

  it('compares instants, so a time written with an offset works, and a value that is no time finds nothing', () => {
    expect(directory.nextCheckIn(ids.flatA, at('2026-11-29T11:00:00+01:00'))?.id).toBe('r_next')
    expect(directory.nextCheckIn(ids.flatA, at('2026-11-29T15:00:00+01:00'))?.id).toBe('r_later')
    expect(directory.nextCheckIn(ids.flatA, at('tomorrow'))).toBeUndefined()
  })
})

describe('previousCheckOut', () => {
  const directory = createDirectory(fixture())

  it('returns the last reservation that checked out at or before the given time and skips cancelled ones', () => {
    // Without skipping, the cancelled booking that ended on the 26th would be the last one.
    expect(directory.previousCheckOut(ids.flatA, at('2026-11-26T14:00:00.000Z'))?.id).toBe('r_past')
    expect(directory.previousCheckOut(ids.flatA, at('2026-11-29T14:00:00.000Z'))?.id).toBe('r_now')
    expect(directory.previousCheckOut(ids.flatA, at('2027-01-01T00:00:00.000Z'))?.id).toBe('r_later')
  })

  it('means at or before: a check-out at exactly the given time counts', () => {
    expect(directory.previousCheckOut(ids.flatA, at('2026-11-24T10:00:00.000Z'))?.id).toBe('r_past')
    expect(directory.previousCheckOut(ids.flatA, at('2026-11-24T09:59:59.999Z'))).toBeUndefined()
  })

  it('returns undefined for a unit without reservations, an unknown unit and a value that is no time', () => {
    expect(directory.previousCheckOut(ids.flatB, at('2027-01-01T00:00:00.000Z'))).toBeUndefined()
    expect(directory.previousCheckOut(asId<UnitId>('nope'), at('2027-01-01T00:00:00.000Z'))).toBeUndefined()
    expect(directory.previousCheckOut(ids.flatA, at(''))).toBeUndefined()
  })

  it('together with nextCheckIn gives the gaps around a stay', () => {
    const stay = directory.getReservation(res('r_next'))
    expect(stay).toBeDefined()
    if (!stay) return
    expect(directory.previousCheckOut(ids.flatA, stay.checkIn)?.id).toBe('r_now')
    expect(directory.nextCheckIn(ids.flatA, stay.checkOut)?.id).toBe('r_later')
  })
})

describe('listContractors', () => {
  const directory = createDirectory(fixture())

  it('lists everyone without a filter, in the order of the source data', () => {
    const everyone = [ids.plumber, ids.electrician, ids.cleanersNorth, ids.cleanersSouth, ids.emergency]
    expect(idsOf(directory.listContractors())).toEqual(everyone)
    expect(idsOf(directory.listContractors({}))).toEqual(everyone)
  })

  it('filters by team', () => {
    expect(idsOf(directory.listContractors({ team: 'cleaning' }))).toEqual([ids.cleanersNorth, ids.cleanersSouth])
    expect(directory.listContractors({ team: 'finance' })).toEqual([])
  })

  it('filters by building: contractors for all buildings and those that list the building', () => {
    expect(idsOf(directory.listContractors({ buildingId: ids.south }))).toEqual([ids.plumber, ids.cleanersSouth, ids.emergency])
    expect(idsOf(directory.listContractors({ buildingId: ids.north }))).toEqual([ids.plumber, ids.electrician, ids.cleanersNorth, ids.cleanersSouth, ids.emergency])
  })

  it('filters by skill, regardless of case and word separators', () => {
    expect(idsOf(directory.listContractors({ skill: 'electrical' }))).toEqual([ids.electrician, ids.emergency])
    expect(idsOf(directory.listContractors({ skill: ' Plumbing ' }))).toEqual([ids.plumber, ids.emergency])
    expect(idsOf(directory.listContractors({ skill: 'drain_cleaning' }))).toEqual([ids.plumber])
    expect(idsOf(directory.listContractors({ skill: 'deep cleaning' }))).toEqual([ids.cleanersSouth])
    expect(directory.listContractors({ skill: 'roofing' })).toEqual([])
  })

  it('does not match a skill that is only part of another', () => {
    expect(directory.listContractors({ skill: 'clean' })).toEqual([])
    expect(directory.listContractors({ skill: 'drain' })).toEqual([])
  })

  it('combines the filters', () => {
    expect(idsOf(directory.listContractors({ team: 'maintenance', buildingId: ids.south, skill: 'electrical' }))).toEqual([ids.emergency])
    expect(idsOf(directory.listContractors({ team: 'cleaning', buildingId: ids.south }))).toEqual([ids.cleanersSouth])
    expect(directory.listContractors({ team: 'cleaning', skill: 'plumbing' })).toEqual([])
  })

  it('treats a blank skill like no skill', () => {
    expect(idsOf(directory.listContractors({ team: 'cleaning', skill: '  ' }))).toEqual([ids.cleanersNorth, ids.cleanersSouth])
  })
})

describe('findContractorByAddress', () => {
  const directory = createDirectory(fixture())

  it('finds the contractor for an address in canonical form', () => {
    expect(directory.findContractorByAddress('+491555550151')?.id).toBe(ids.plumber)
    expect(directory.findContractorByAddress('+491555550155')?.id).toBe(ids.emergency)
  })

  it('normalises spaces, separators and a leading 00', () => {
    expect(directory.findContractorByAddress('+49 155 5550 152')?.id).toBe(ids.electrician)
    expect(directory.findContractorByAddress('0049 155 5550 152')?.id).toBe(ids.electrician)
    expect(directory.findContractorByAddress('00491555550152')?.id).toBe(ids.electrician)
    expect(directory.findContractorByAddress(' +49 (155) 5550-152 ')?.id).toBe(ids.electrician)
  })

  it('accepts the bare country code form that messaging providers deliver', () => {
    expect(directory.findContractorByAddress('491555550153')?.id).toBe(ids.cleanersNorth)
  })

  it('returns undefined for unknown senders and for anything that is not a full international number', () => {
    expect(directory.findContractorByAddress('+491555550199')).toBeUndefined()
    expect(directory.findContractorByAddress('+491555550101')).toBeUndefined()
    expect(directory.findContractorByAddress('01555550151')).toBeUndefined()
    expect(directory.findContractorByAddress('1555550151')).toBeUndefined()
    expect(directory.findContractorByAddress('')).toBeUndefined()
    expect(directory.findContractorByAddress('+')).toBeUndefined()
    expect(directory.findContractorByAddress('plumber')).toBeUndefined()
    expect(directory.findContractorByAddress('+491555550151; drop table')).toBeUndefined()
  })

  it('returns the first contractor when an address is registered twice', () => {
    const reference = fixture()
    const [plumber, electrician] = reference.contractors
    if (!plumber || !electrician) throw new Error('fixture has no contractors')
    electrician.contact.addressE164 = plumber.contact.addressE164
    expect(createDirectory(reference).findContractorByAddress('+491555550151')?.id).toBe(ids.plumber)
  })

  it('finds a contractor whose address is stored in a loose form', () => {
    const reference = fixture()
    const plumber = reference.contractors[0]
    if (!plumber) throw new Error('fixture has no contractors')
    plumber.contact.addressE164 = '0049 155 5550 151'
    expect(createDirectory(reference).findContractorByAddress('+491555550151')?.id).toBe(ids.plumber)
  })
})

describe('the directory is a read-only snapshot', () => {
  it('does not change when the reference data it was built from changes afterwards', () => {
    const reference = fixture()
    const directory = createDirectory(reference)
    const unit = reference.units[0]
    if (!unit) throw new Error('fixture has no units')
    unit.label = 'Renamed'
    unit.attributes['router.location'] = 'somewhere else'
    reference.reservations.length = 0
    reference.contractors.pop()

    expect(directory.getUnit(ids.flatA)?.label).toBe('Flat A')
    expect(directory.getUnit(ids.flatA)?.attributes['router.location']).toBe('in the hallway')
    expect(directory.listReservations()).toHaveLength(7)
    expect(directory.getContractor(ids.emergency)).toBeDefined()
  })

  it('does not modify the reference data it is built from', () => {
    const reference = fixture()
    createDirectory(reference)
    expect(reference).toEqual(fixture())
    expect(Object.isFrozen(reference.units[0])).toBe(false)
  })

  it('returns lists that callers may sort or change without affecting the directory', () => {
    const directory = createDirectory(fixture())
    const lists = [
      directory.listBuildings(),
      directory.listUnitsInBuilding(ids.north),
      directory.listReservations(),
      directory.listReservationsForUnit(ids.flatA),
      directory.listContractors(),
      directory.listContractors({ team: 'cleaning' }),
    ]
    for (const list of lists) {
      list.reverse()
      list.length = 0
    }
    expect(directory.listBuildings()).toHaveLength(2)
    expect(idsOf(directory.listUnitsInBuilding(ids.north))).toEqual([ids.flatA, ids.flatB])
    expect(directory.listReservations()).toHaveLength(7)
    expect(idsOf(directory.listReservationsForUnit(ids.flatA))[0]).toBe('r_past')
    expect(directory.listContractors()).toHaveLength(5)
    expect(directory.listContractors({ team: 'cleaning' })).toHaveLength(2)
  })

  it('refuses changes to the entries it hands out', () => {
    const directory = createDirectory(fixture())
    const unit = directory.getUnit(ids.flatA)
    const stay = directory.getReservation(res('r_now'))
    const plumber = directory.getContractor(ids.plumber)
    if (!unit || !stay || !plumber) throw new Error('fixture entries are missing')

    expect(() => { unit.label = 'Changed' }).toThrow(TypeError)
    expect(() => { unit.attributes['boiler.model'] = 'Changed' }).toThrow(TypeError)
    expect(() => { unit.secrets.push('lockbox_code') }).toThrow(TypeError)
    expect(() => { stay.status = 'cancelled' }).toThrow(TypeError)
    expect(() => { stay.totalPrice.amountMinor = 0 }).toThrow(TypeError)
    expect(() => { plumber.contact.addressE164 = '+491555550199' }).toThrow(TypeError)
    expect(() => { plumber.skills.sort() }).toThrow(TypeError)
    expect(directory.getUnit(ids.flatA)?.label).toBe('Flat A')
  })

  it('knows which secrets a unit has but holds no secret value', () => {
    const reference = fixture()
    const directory = createDirectory(reference)
    expect(directory.getUnit(ids.flatA)?.secrets).toEqual(['door_code', 'wifi_password'])
    const everything = JSON.stringify([
      directory.listBuildings(),
      directory.listUnitsInBuilding(ids.north),
      directory.listUnitsInBuilding(ids.south),
      directory.listReservations(),
      directory.listContractors(),
    ])
    for (const secret of reference.secrets) expect(everything).not.toContain(secret.value)
    expect(Object.keys(directory)).not.toContain('secrets')
  })
})

describe('tolerance for imperfect source data', () => {
  it('keeps the first entry when an id is used twice', () => {
    const reference = fixture()
    const [first] = reference.units
    if (!first) throw new Error('fixture has no units')
    reference.units.push({ ...first, label: 'Duplicate' })
    const directory = createDirectory(reference)
    expect(directory.getUnit(ids.flatA)?.label).toBe('Flat A')
    expect(idsOf(directory.listUnitsInBuilding(ids.north))).toEqual([ids.flatA, ids.flatB])
  })

  it('lists a reservation with an unreadable time last and never returns it from the time lookups', () => {
    const reference = fixture()
    const broken = reference.reservations.find((reservation) => reservation.id === 'r_now')
    if (!broken) throw new Error('fixture has no r_now')
    broken.checkIn = at('not a time')
    broken.checkOut = at('not a time')
    const directory = createDirectory(reference)
    expect(idsOf(directory.listReservationsForUnit(ids.flatA)).at(-1)).toBe('r_now')
    expect(directory.nextCheckIn(ids.flatA, at('2026-11-25T00:00:00.000Z'))?.id).toBe('r_next')
    expect(directory.previousCheckOut(ids.flatA, at('2026-11-29T14:00:00.000Z'))?.id).toBe('r_past')
  })

  it('works on empty reference data', () => {
    const directory = createDirectory({ buildings: [], units: [], guests: [], reservations: [], contractors: [], secrets: [], staff: [] })
    expect(directory.listBuildings()).toEqual([])
    expect(directory.listReservations()).toEqual([])
    expect(directory.listContractors({ team: 'maintenance' })).toEqual([])
    expect(directory.findContractorByAddress('+491555550151')).toBeUndefined()
  })
})

describe('createReloadableDirectory', () => {
  it('answers like a plain directory until it is reloaded', () => {
    const plain = createDirectory(fixture())
    const reloadable = createReloadableDirectory(fixture())
    const answers = (directory: Directory): unknown[] => [
      directory.getReservation(res('r_now')),
      directory.getGuest(asId<GuestId>('g_2')),
      directory.getUnit(ids.flatA),
      directory.getBuilding(ids.south),
      directory.getContractor(ids.plumber),
      directory.listBuildings(),
      directory.listUnitsInBuilding(ids.north),
      directory.listReservations(),
      directory.listReservationsForUnit(ids.flatA),
      directory.nextCheckIn(ids.flatA, at('2026-11-29T10:00:00.000Z')),
      directory.previousCheckOut(ids.flatA, at('2026-11-26T14:00:00.000Z')),
      directory.listContractors(),
      directory.listContractors({ team: 'cleaning', buildingId: ids.south }),
      directory.findContractorByAddress('0049 155 5550 152'),
      directory.findContractorByAddress('+491555550199'),
    ]
    expect(answers(reloadable)).toEqual(answers(plain))
    expect(answers(reloadable).filter((answer) => answer === undefined)).toHaveLength(1)
  })

  it('answers from the new reference data after a reload', () => {
    const directory = createReloadableDirectory(fixture())
    const before = directory.getReservation(res('r_next'))

    const changed = fixture()
    changed.reservations = changed.reservations.filter((reservation) => reservation.id !== 'r_next')
    nth(changed.contractors, 0).contact.addressE164 = '+491555550160'
    nth(changed.units, 0).label = 'Flat A, renovated'
    directory.reload(changed)

    expect(directory.getReservation(res('r_next'))).toBeUndefined()
    expect(directory.nextCheckIn(ids.flatA, at('2026-11-29T10:00:00.000Z'))?.id).toBe('r_later')
    expect(directory.findContractorByAddress('+491555550160')?.id).toBe(ids.plumber)
    expect(directory.findContractorByAddress('+491555550151')).toBeUndefined()
    expect(directory.getUnit(ids.flatA)?.label).toBe('Flat A, renovated')
    // What was handed out earlier is a snapshot of its time.
    expect(before?.id).toBe('r_next')
    expect(before?.status).toBe('upcoming')
  })

  it('keeps answering from the old data when a reload fails', () => {
    const directory = createReloadableDirectory(fixture())
    const broken = fixture()
    nth(broken.buildings, 0).notes = (() => 'not data') as unknown as string
    expect(() => directory.reload(broken)).toThrow()
    expect(directory.listReservations()).toHaveLength(7)
    expect(directory.getBuilding(ids.north)?.name).toBe('North House')
  })
})

describe('the directory over the seed', () => {
  const now = new Date('2026-11-28T09:00:00.000Z')
  const reference = buildSeedReference(now)
  const directory = createDirectory(reference)

  it('resolves every reservation to its guest, unit and building', () => {
    for (const reservation of directory.listReservations()) {
      const unit = directory.getUnit(reservation.unitId)
      expect(directory.getGuest(reservation.guestId)).toBeDefined()
      expect(unit).toBeDefined()
      expect(unit && directory.getBuilding(unit.buildingId)).toBeDefined()
    }
  })

  it('finds the arrival that follows the back-to-back departure, four hours later', () => {
    const { unitId, departingReservationId, arrivingReservationId } = SEED_ANCHORS.backToBack
    const departing = directory.getReservation(departingReservationId)
    if (!departing) throw new Error('seed has no back-to-back departure')
    const next = directory.nextCheckIn(unitId, departing.checkOut)
    expect(next?.id).toBe(arrivingReservationId)
    expect(next && Date.parse(next.checkIn) - Date.parse(departing.checkOut)).toBe(4 * 3_600_000)
    expect(next && directory.previousCheckOut(unitId, next.checkIn)?.id).toBe(departingReservationId)
  })

  it('ignores the cancelled booking in the vacant unit in both directions', () => {
    const { unitId, pastReservationId, cancelledReservationId, upcomingReservationId } = SEED_ANCHORS.vacantUnit
    const past = directory.getReservation(pastReservationId)
    const upcoming = directory.getReservation(upcomingReservationId)
    if (!past || !upcoming) throw new Error('seed has no vacant unit')
    expect(idsOf(directory.listReservationsForUnit(unitId))).toEqual([pastReservationId, cancelledReservationId, upcomingReservationId])
    expect(directory.nextCheckIn(unitId, past.checkOut)?.id).toBe(upcomingReservationId)
    expect(directory.previousCheckOut(unitId, upcoming.checkIn)?.id).toBe(pastReservationId)
  })

  it('offers a contractor for every trade in both buildings and maps each address back', () => {
    for (const building of directory.listBuildings()) {
      expect(directory.listContractors({ team: 'cleaning', buildingId: building.id }).length).toBeGreaterThan(0)
      expect(directory.listContractors({ team: 'local_ops', buildingId: building.id }).length).toBeGreaterThan(0)
      for (const skill of ['plumbing', 'heating', 'electrical', 'general']) {
        const regular = directory.listContractors({ team: 'maintenance', buildingId: building.id, skill }).filter((contractor) => !contractor.external)
        expect(regular.length, `${skill} in ${building.id}`).toBeGreaterThan(0)
      }
    }
    for (const contractor of directory.listContractors()) {
      expect(directory.findContractorByAddress(contractor.contact.addressE164)?.id).toBe(contractor.id)
    }
  })

  it('does not map a guest phone to a contractor', () => {
    for (const guest of reference.guests) {
      if (guest.phoneE164 !== undefined) expect(directory.findContractorByAddress(guest.phoneE164)).toBeUndefined()
    }
  })
})
