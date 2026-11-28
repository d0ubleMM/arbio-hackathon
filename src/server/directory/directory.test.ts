import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { BuildingId, ContractorId, EventEnvelope, EventId, EventPayload, GuestId, IsoTime, PlannedJob, Reservation, UnitId } from '@core/contracts'
import { createDirectory, FALLBACK_SNAPSHOT_AT } from './index'
import { at, buildTinyReference, ids, res } from './test-support'

const idsOf = (items: { id: string }[]): string[] => items.map((item) => item.id)

describe('lookups by id', () => {
  const directory = createDirectory(buildTinyReference())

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
  const directory = createDirectory(buildTinyReference())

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
  const directory = createDirectory(buildTinyReference())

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
  const directory = createDirectory(buildTinyReference())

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
  const directory = createDirectory(buildTinyReference())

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
  const directory = createDirectory(buildTinyReference())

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
    const reference = buildTinyReference()
    const [plumber, electrician] = reference.contractors
    if (!plumber || !electrician) throw new Error('fixture has no contractors')
    electrician.contact.addressE164 = plumber.contact.addressE164
    expect(createDirectory(reference).findContractorByAddress('+491555550151')?.id).toBe(ids.plumber)
  })

  it('finds a contractor whose address is stored in a loose form', () => {
    const reference = buildTinyReference()
    const plumber = reference.contractors[0]
    if (!plumber) throw new Error('fixture has no contractors')
    plumber.contact.addressE164 = '0049 155 5550 151'
    expect(createDirectory(reference).findContractorByAddress('+491555550151')?.id).toBe(ids.plumber)
  })
})

describe('the directory is a read-only snapshot', () => {
  it('does not change when the reference data it was built from changes afterwards', () => {
    const reference = buildTinyReference()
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
    const reference = buildTinyReference()
    createDirectory(reference)
    expect(reference).toEqual(buildTinyReference())
    expect(Object.isFrozen(reference.units[0])).toBe(false)
  })

  it('returns lists that callers may sort or change without affecting the directory', () => {
    const directory = createDirectory(buildTinyReference())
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
    const directory = createDirectory(buildTinyReference())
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
    const reference = buildTinyReference()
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
    const reference = buildTinyReference()
    const [first] = reference.units
    if (!first) throw new Error('fixture has no units')
    reference.units.push({ ...first, label: 'Duplicate' })
    const directory = createDirectory(reference)
    expect(directory.getUnit(ids.flatA)?.label).toBe('Flat A')
    expect(idsOf(directory.listUnitsInBuilding(ids.north))).toEqual([ids.flatA, ids.flatB])
  })

  it('lists a reservation with an unreadable time last and never returns it from the time lookups', () => {
    const reference = buildTinyReference()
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

describe('the snapshot lookups over a plain SeedReference', () => {
  const directory = createDirectory(buildTinyReference())

  it('are empty', () => {
    expect(directory.listParties()).toEqual([])
    expect(directory.findPartyByName('Contractor c_plumber')).toBeUndefined()
    expect(directory.partiesForUnit(ids.flatA)).toEqual([])
    expect(directory.listArticles(ids.flatA)).toEqual([])
    expect(directory.conversationHistory(res('r_now'))).toEqual([])
    expect(directory.listJobs({})).toEqual([])
    expect(directory.getJob('1')).toBeUndefined()
    expect(directory.listLockDevices(ids.flatA)).toEqual([])
    expect(directory.getLockDevice('sml-1')).toBeUndefined()
  })

  it('take the earliest check-in as the snapshot time, or a fixed instant without reservations', () => {
    expect(directory.snapshotAt()).toBe('2026-11-20T14:00:00.000Z')
    expect(createDirectory({ buildings: [], units: [], guests: [], reservations: [], contractors: [], secrets: [], staff: [] }).snapshotAt()).toBe(FALLBACK_SNAPSHOT_AT)
  })
})

let seq = 0
function envelope(payload: EventPayload, atTime = '2026-11-28T12:00:00.000Z'): EventEnvelope {
  seq += 1
  return { id: asId<EventId>(`evt_${seq}`), seq, at: atTime as IsoTime, actor: { kind: 'system', component: 'test' }, payload }
}

function newReservation(id: string, unitId: UnitId, checkIn: string, checkOut: string): Reservation {
  return {
    id: res(id),
    unitId,
    guestId: asId<GuestId>(`g_${id}`),
    checkIn: at(checkIn),
    checkOut: at(checkOut),
    channel: 'airbnb',
    status: 'upcoming',
    guestCount: 2,
    nights: 3,
    totalPrice: { amountMinor: 45_000, currency: 'EUR' },
    lifecycleState: 'confirmed',
  }
}

describe('applyEvent and reset', () => {
  it('inserts a new reservation with a guest stub and finds it as the next check-in', () => {
    const directory = createDirectory(buildTinyReference())
    const booking = newReservation('r_new', ids.flatB, '2026-11-29T14:00:00.000Z', '2026-12-02T10:00:00.000Z')
    directory.applyEvent(envelope({ type: 'reservation.upserted', reservation: booking, guest: { id: booking.guestId, displayName: 'New Guest', language: 'en' }, source: 'sim' }))
    expect(directory.getReservation(res('r_new'))).toEqual(booking)
    expect(directory.getGuest(booking.guestId)).toEqual({ id: booking.guestId, displayName: 'New Guest', language: 'en' })
    expect(directory.nextCheckIn(ids.flatB, at('2026-11-28T12:00:00.000Z'))?.id).toBe('r_new')
    expect(directory.listReservations().at(-1)?.id).toBe('r_new')
  })

  it('replaces an existing reservation in place and keeps contact data of a known guest', () => {
    const directory = createDirectory(buildTinyReference())
    const before = directory.getReservation(res('r_next'))
    if (before === undefined) throw new Error('fixture has no r_next')
    const moved: Reservation = { ...before, checkIn: at('2026-11-30T14:00:00.000Z') }
    directory.applyEvent(envelope({ type: 'reservation.upserted', reservation: moved, guest: { id: before.guestId, displayName: 'Guest Two, renamed', language: 'en' }, source: 'channel_manager' }))
    expect(directory.getReservation(res('r_next'))?.checkIn).toBe('2026-11-30T14:00:00.000Z')
    expect(directory.listReservations().map((reservation) => reservation.id).indexOf(res('r_next'))).toBe(3)
    expect(directory.getGuest(before.guestId)).toMatchObject({ displayName: 'Guest Two, renamed', phoneE164: '+491555550102', email: 'two@guest.example' })
    // What was handed out before the event keeps its old values.
    expect(before.checkIn).toBe('2026-11-29T14:00:00.000Z')
  })

  it('applies stay changes to status, times and nights', () => {
    const directory = createDirectory(buildTinyReference())
    directory.applyEvent(envelope({ type: 'stay.changed', reservationId: res('r_now'), change: 'extended', checkOut: at('2026-12-01T10:00:00.000Z') }))
    expect(directory.getReservation(res('r_now'))).toMatchObject({ checkOut: '2026-12-01T10:00:00.000Z', nights: 5, status: 'in_house' })
    directory.applyEvent(envelope({ type: 'stay.changed', reservationId: res('r_now'), change: 'departed' }))
    expect(directory.getReservation(res('r_now'))?.status).toBe('checked_out')
    directory.applyEvent(envelope({ type: 'stay.changed', reservationId: res('r_next'), change: 'no_show' }))
    expect(directory.getReservation(res('r_next'))?.status).toBe('cancelled')
    expect(directory.nextCheckIn(ids.flatA, at('2026-11-29T10:00:00.000Z'))?.id).toBe('r_later')
    directory.applyEvent(envelope({ type: 'stay.changed', reservationId: res('nope'), change: 'arrived' }))
    expect(directory.getReservation(res('nope'))).toBeUndefined()
  })

  it('inserts and replaces jobs', () => {
    const directory = createDirectory(buildTinyReference())
    const job: PlannedJob = { id: 'j1', unitId: ids.flatA, department: 'housekeeping', name: 'Departure clean', status: 'not_started', scheduledAt: at('2026-11-29T10:30:00.000Z'), assignees: ['Cleaner'] }
    directory.applyEvent(envelope({ type: 'job.updated', job, change: 'created', by: 'system' }))
    expect(directory.listJobs({ unitId: ids.flatA })).toEqual([job])
    directory.applyEvent(envelope({ type: 'job.updated', job: { ...job, status: 'finished', finishedAt: at('2026-11-29T12:00:00.000Z') }, change: 'finished', by: 'Cleaner' }))
    expect(directory.getJob('j1')?.status).toBe('finished')
    expect(directory.listJobs({ status: 'not_started' })).toEqual([])
  })

  it('ignores every other event and does not keep a reference to the event payload', () => {
    const directory = createDirectory(buildTinyReference())
    const before = JSON.stringify(directory.listReservations())
    directory.applyEvent(envelope({ type: 'device.event_received', deviceId: 'unknown', kind: 'battery_low', batteryLevel: 3, text: 'low' }))
    expect(JSON.stringify(directory.listReservations())).toBe(before)
    const booking = newReservation('r_alias', ids.flatB, '2026-12-10T14:00:00.000Z', '2026-12-12T10:00:00.000Z')
    directory.applyEvent(envelope({ type: 'reservation.upserted', reservation: booking, source: 'agent' }))
    booking.status = 'cancelled'
    expect(directory.getReservation(res('r_alias'))?.status).toBe('upcoming')
    expect(Object.isFrozen(directory.getReservation(res('r_alias')))).toBe(true)
  })

  it('returns to the snapshot on reset', () => {
    const directory = createDirectory(buildTinyReference())
    const initial = JSON.stringify([directory.listReservations(), directory.listJobs({})])
    directory.applyEvent(envelope({ type: 'reservation.upserted', reservation: newReservation('r_x', ids.flatB, '2026-12-10T14:00:00.000Z', '2026-12-12T10:00:00.000Z'), source: 'sim' }))
    directory.applyEvent(envelope({ type: 'stay.changed', reservationId: res('r_now'), change: 'departed' }))
    directory.reset()
    expect(JSON.stringify([directory.listReservations(), directory.listJobs({})])).toBe(initial)
    expect(directory.getReservation(res('r_x'))).toBeUndefined()
    expect(directory.nextCheckIn(ids.flatB, at('2026-11-28T00:00:00.000Z'))).toBeUndefined()
  })
})
