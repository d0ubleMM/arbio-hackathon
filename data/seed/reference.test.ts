import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { EventEnvelope, EventId, EventPayload, IsoTime, PlannedJob, Reservation, ReservationId, UnitId } from '@core/contracts'
import { loadArbioPack } from '@data/arbio'
import { createDirectory } from '@server/directory'
import { seedReference, SNAPSHOT_AT } from './reference'

const unit = (id: string): UnitId => asId<UnitId>(id)
const rsv = (id: string): ReservationId => asId<ReservationId>(id)

const LOFT_31 = unit('unt-a80ad179fd0b')
const STUDIO_11 = unit('unt-04d1cfc2733a')
const KANALBLICK_LOFT = unit('unt-01c572fed84c')
const KANALBLICK_12 = unit('unt-467bd4d4d64f')
const HOFGARTEN_TOP_7 = unit('unt-7c8c5824772c')
const HOFGARTEN_PENTHOUSE = unit('unt-f7264edf7620')

const pack = loadArbioPack()

let seq = 0
function envelope(payload: EventPayload, at: string): EventEnvelope {
  seq += 1
  return { id: asId<EventId>(`evt_${seq}`), seq, at: at as IsoTime, actor: { kind: 'system', component: 'test' }, payload }
}

describe('the seed is Arbio\'s pack', () => {
  it('was taken on Saturday 28 November 2026 at 10:00 Berlin time', () => {
    expect(SNAPSHOT_AT).toBe('2026-11-28T09:00:00.000Z')
    expect(createDirectory(seedReference).snapshotAt()).toBe(SNAPSHOT_AT)
  })

  it('has every building, unit, reservation and lock device of the pack', () => {
    expect(seedReference.buildings).toHaveLength(5)
    expect(seedReference.units).toHaveLength(10)
    expect(seedReference.reservations).toHaveLength(95)
    expect(seedReference.guests).toHaveLength(95)
    expect(seedReference.lockDevices).toHaveLength(11)
    expect(seedReference.jobs).toHaveLength(99)
    expect(seedReference.articles).toHaveLength(18)
  })
})

describe('the directory over the pack', () => {
  const directory = createDirectory(seedReference)

  it('resolves the refs of every situation and of every one of its events', () => {
    for (const situation of pack.situations) {
      for (const id of situation.refs.unitResourceIds) expect(directory.getUnit(unit(id)), `${situation.id} ${id}`).toBeDefined()
      for (const id of situation.refs.reservationResourceIds) {
        const reservation = directory.getReservation(rsv(id))
        expect(reservation, `${situation.id} ${id}`).toBeDefined()
        expect(reservation && directory.getGuest(reservation.guestId), `${situation.id} guest of ${id}`).toBeDefined()
        expect(reservation && directory.getUnit(reservation.unitId), `${situation.id} unit of ${id}`).toBeDefined()
      }
      for (const event of situation.whatCanStillHappen) {
        const { reservationResourceId, smartLockResourceId, unitResourceId } = event.refs
        if (reservationResourceId !== undefined) expect(directory.getReservation(rsv(reservationResourceId))).toBeDefined()
        if (smartLockResourceId !== undefined) expect(directory.getLockDevice(smartLockResourceId)).toBeDefined()
        if (unitResourceId !== undefined) expect(directory.getUnit(unit(unitResourceId))).toBeDefined()
      }
    }
  })

  it('resolves every unit to its building with property, city and time zone', () => {
    for (const building of directory.listBuildings()) {
      expect(building.propertyId).toMatch(/^prp-/)
      expect(building.operatingLanguage).toBe('de')
      expect(building.timezone).toBe(building.city === 'Wien' ? 'Europe/Vienna' : 'Europe/Berlin')
      for (const flat of directory.listUnitsInBuilding(building.id)) expect(flat.buildingId).toBe(building.id)
    }
    expect(directory.getBuilding(directory.getUnit(LOFT_31)?.buildingId ?? asId(''))).toMatchObject({ propertyName: 'Lindenhof', city: 'Berlin', timezone: 'Europe/Berlin' })
  })

  it('has the history of S01: Guest Communication wrote at 09:04 and Anna answered', () => {
    const history = directory.conversationHistory(rsv('rsv-3eeb36b503f1'))
    const lena = history.find((message) => message.at === '2026-11-28T08:04:00.000Z')
    expect(lena).toMatchObject({ from: 'staff', sentBy: 'Lena Hartmann' })
    expect(lena?.text).toContain('We are organising a technician')
    expect(history.map((message) => message.at)).toEqual([...history.map((message) => message.at)].sort())
    expect(history.at(-1)).toMatchObject({ from: 'guest', at: '2026-11-28T08:11:00.000Z' })
    expect(history.filter((message) => message.from === 'automation').map((message) => message.sentBy)).toContain('Auto-reply')
    expect(history[0]).toMatchObject({ from: 'automation', sentBy: 'Arbio (automatic message)' })
    expect(directory.conversationHistory(rsv('rsv-000000000000'))).toEqual([])
  })

  it('lists the lock devices of Studio 11 on its way in, the apartment lock with its low battery', () => {
    const devices = directory.listLockDevices(STUDIO_11)
    expect(devices.map((device) => device.name)).toEqual(['Lindenhof gate', 'Lindenhof front building door', 'Lindenhof 11'])
    expect(devices.at(-1)).toMatchObject({ id: 'sml-a8eb8ee4c426', provider: 'vendor_b', kind: 'smart_lock', batteryLevel: 9, status: 'online' })
    expect(devices[0]?.batteryLevel).toBeUndefined()
    expect(directory.getLockDevice('sml-66f47d830895')?.unitIds).toHaveLength(4)
  })

  it('has the departure cleaning of Kanalblick Loft at 11:30 on 28 November', () => {
    const jobs = directory.listJobs({ unitId: KANALBLICK_LOFT })
    const cleaning = jobs.find((job) => job.scheduledAt === '2026-11-28T10:30:00.000Z')
    expect(cleaning).toMatchObject({ department: 'housekeeping', status: 'not_started', reservationId: 'rsv-844fbcc19919', assignees: ['Olena Shevchenko'] })
    expect(directory.listJobs({ reservationId: rsv('rsv-844fbcc19919') }).map((job) => job.id)).toContain(cleaning?.id)
    expect(jobs.map((job) => job.scheduledAt ?? '~')).toEqual([...jobs.map((job) => job.scheduledAt ?? '~')].sort())
  })

  it('finds the Berger family as the next arrival after the Hoffmanns leave Hofgarten Top 7', () => {
    const hoffmann = directory.getReservation(rsv('rsv-20f03ee86992'))
    if (hoffmann === undefined) throw new Error('the pack has no Hoffmann reservation')
    expect(hoffmann).toMatchObject({ status: 'in_house', checkOut: '2026-11-28T09:00:00.000Z' })
    const next = directory.nextCheckIn(HOFGARTEN_TOP_7, hoffmann.checkOut)
    expect(next?.id).toBe('rsv-a461f8854adb')
    expect(next && directory.getGuest(next.guestId)?.displayName).toContain('Berger')
    expect(next).toMatchObject({ status: 'upcoming', checkIn: '2026-11-28T14:00:00.000Z', party: { pets: 1 } })
    expect(next && directory.previousCheckOut(HOFGARTEN_TOP_7, next.checkIn)?.id).toBe('rsv-20f03ee86992')
  })

  it('finds the overlapping paid reservations of the pack: Kanalblick 1.2, Robert Kline and Mei Tanaka on 4 and 5 December', () => {
    const overlaps: string[] = []
    for (const flat of seedReference.units) {
      const stays = directory.listReservationsForUnit(flat.id).filter((stay) => stay.status !== 'cancelled' && stay.paymentState === 'paid')
      stays.forEach((first, index) => {
        for (const second of stays.slice(index + 1)) {
          if (Date.parse(first.checkIn) < Date.parse(second.checkOut) && Date.parse(second.checkIn) < Date.parse(first.checkOut)) overlaps.push(`${flat.id} ${first.id} ${second.id}`)
        }
      })
    }
    expect(overlaps).toEqual([`${KANALBLICK_12} rsv-e4c67947410e rsv-35d51096e409`])
    expect(directory.getReservation(rsv('rsv-e4c67947410e'))).toMatchObject({ channel: 'expedia', lifecycleState: 'confirmed', status: 'upcoming' })
  })

  it('lets knowledge linked to the unit, its property and its city reach the unit, most specific first', () => {
    const ids = directory.listArticles(LOFT_31).map((article) => article.id)
    expect(ids[0]).toBe('kne-0c2424dac83b')
    expect(ids).toContain('kne-c8bca49063ac')
    expect(ids).toContain('kne-354d3eb61abf')
    expect(ids.at(-1)).toBe('kne-940f5a5a1162')
    expect(ids).not.toContain('kne-dc7cbd8025df')
    // The Vienna city entry reaches the Vienna flats, the entry without links reaches none.
    expect(directory.listArticles(HOFGARTEN_PENTHOUSE).map((article) => article.id)).toContain('kne-dc7cbd8025df')
    for (const flat of seedReference.units) expect(directory.listArticles(flat.id).map((article) => article.id)).not.toContain('kne-8cce5f74aeba')
  })

  it('names the owner, the building management and Arbio\'s property manager of a unit', () => {
    const parties = directory.partiesForUnit(LOFT_31)
    expect(parties.map((party) => `${party.role} ${party.name}`).sort()).toEqual(['building_management Petra Brandl', 'owner Lindenhof Grundbesitz GmbH', 'staff Jonas Albrecht'])
    expect(directory.partiesForUnit(unit('unt-cab3955b7c25')).map((party) => party.name)).toContain('Herbert Lechner')
  })

  it('finds parties under the names messages and e-mails use for them', () => {
    expect(directory.findPartyByName('HV Brandl')?.role).toBe('building_management')
    expect(directory.findPartyByName('Kanalbogen Hausverwaltung')?.scope).toEqual([{ level: 'property', id: 'prp-2907a8a99479' }])
    expect(directory.findPartyByName('Lindenhof Grundbesitz GmbH (S. Weiß)')?.role).toBe('owner')
    expect(directory.findPartyByName('dario lukic')?.name).toBe('Dario Lukić')
    expect(directory.findPartyByName('Haustechnik Kowalczyk')).toMatchObject({ role: 'technician', contractorId: 'b70fe5232d0d2703da973a5d' })
    expect(directory.findPartyByName('System')?.role).toBe('system')
    expect(directory.findPartyByName('guest')).toBeUndefined()
    expect(directory.findPartyByName('')).toBeUndefined()
    expect(directory.listParties({ role: 'cleaner', city: 'Wien' }).map((party) => party.name)).toEqual(['Mirela Kovač', 'Dario Lukić'])
  })

  it('finds nobody for a partial name that fits several parties or only a description', () => {
    // Two building managements, two Vienna firms, two Berlin firms: the first one would be a guess.
    for (const name of ['Hausverwaltung', 'Wien', 'Berlin']) expect(directory.findPartyByName(name), name).toBeUndefined()
    // Property names appear in the owners' descriptions; a sender called so is not the owner.
    for (const name of ['Hofgarten', 'Kanalblick', 'Arbio']) expect(directory.findPartyByName(name), name).toBeUndefined()
    expect(directory.findPartyByName('Hausverwaltung Pichler')?.name).toBe('Hausverwaltung Pichler & Söhne')
    expect(directory.listParties({ role: 'team' }).map((party) => party.team)).toEqual(['guest_comms', 'local_ops', 'local_ops', 'guest_experience', 'central_ops', 'finance'])
  })

  it('reads contractors with their hours and the weekend emergency service', () => {
    const kowalczyk = directory.findContractorByAddress('+49 30 23125 986') ?? directory.listContractors({ skill: 'gas_boiler' })[0]
    expect(kowalczyk).toMatchObject({ name: 'Haustechnik Kowalczyk', team: 'maintenance', kind: 'technician', afterHours: { available: true, callOutFee: { amountMinor: 18_000, currency: 'EUR' } } })
    expect(kowalczyk?.workingHours[1]).toEqual([{ from: '07:00', to: '16:00' }])
    expect(kowalczyk?.workingHours[6]).toBeUndefined()
    expect(kowalczyk?.availabilityText).toContain('Weekend emergency service')
    const sophie = directory.listContractors({ team: 'local_ops' }).find((contractor) => contractor.name === 'Sophie Wendt')
    expect(sophie).toMatchObject({ kind: 'staff', afterHours: { available: true } })
    // "Mon to Fri, not reachable on weekends": the days are his, the times those of Property Management Austria.
    const stefan = directory.listContractors({ team: 'local_ops' }).find((contractor) => contractor.name === 'Stefan Huber')
    expect(stefan?.workingHours[1]).toEqual([{ from: '08:00', to: '18:00' }])
    expect(stefan?.workingHours[6]).toBeUndefined()
    expect(stefan?.afterHours).toBeUndefined()
    const berlinBuilding = directory.getUnit(LOFT_31)?.buildingId
    if (berlinBuilding === undefined) throw new Error('Loft 31 has no building')
    expect(directory.listContractors({ team: 'cleaning', buildingId: berlinBuilding }).map((contractor) => contractor.name)).toEqual(['CleanCrew Berlin', 'Olena Shevchenko', 'Ana Popescu'])
  })

  it('maps reservations: states, channels, party and local times as UTC instants', () => {
    const anna = directory.getReservation(rsv('rsv-3eeb36b503f1'))
    expect(anna).toMatchObject({ status: 'in_house', lifecycleState: 'during_stay', checkIn: '2026-11-26T14:00:00.000Z', checkOut: '2026-12-01T10:00:00.000Z', nights: 5, party: { children: 1 } })
    expect(anna?.nightlyRate?.currency).toBe('EUR')
    expect(new Set(seedReference.reservations.map((reservation) => reservation.channel))).toEqual(new Set(['booking', 'airbnb', 'vrbo', 'direct', 'expedia']))
    const arjun = directory.getReservation(rsv('rsv-42e3c5922f83'))
    expect(arjun).toMatchObject({ channel: 'direct', travelPurpose: 'business' })
    expect(directory.getGuest(asId('gst-3eeb36b503f1'))?.displayName).toContain('Anna')
  })

  it('describes units with dotted attributes, the way in without codes and the listing', () => {
    const loft = directory.getUnit(KANALBLICK_LOFT)
    expect(loft?.attributes).toMatchObject({
      'equipment.washing_machine.status': 'out_of_order',
      'equipment.washing_machine.brand': 'Miele',
      'equipment.washing_machine.model': 'WCA 030',
      'equipment.washing_machine.location': 'Bathroom',
      'wifi.ssid': 'Kanalblick-41',
    })
    expect(String(loft?.attributes['equipment.washing_machine.note'])).toContain('spare part ordered')
    expect(loft?.secrets).toEqual(expect.arrayContaining(['wifi_password', 'building_code', 'lockbox_code']))
    expect(loft?.listing).toMatchObject({ name: 'Kanalblick Loft', maxOccupancy: 5 })
    const loft31 = directory.getUnit(LOFT_31)
    expect(loft31?.attributes['heating.description']).toBeDefined()
    expect(loft31?.attributes['router.location']).toBeDefined()
    expect(loft31?.checkInSteps?.map((step) => step.layer)).toEqual(['property', 'building', 'unit', 'unit'])
  })
})

describe('no secret value outside the secrets', () => {
  const values = [...new Set(seedReference.secrets.map((secret) => secret.value))]

  it('has secrets of every kind the pack holds, with validity where the pack has one', () => {
    const names = new Set(seedReference.secrets.map((secret) => secret.name))
    expect(names).toEqual(new Set(['wifi_password', 'door_code', 'building_code', 'lockbox_code']))
    const doorCodes = seedReference.secrets.filter((secret) => secret.name === 'door_code')
    expect(doorCodes).toHaveLength(pack.accessCodes.length)
    for (const code of doorCodes) {
      expect(code.reservationId).toBeDefined()
      expect(code.deviceId).toMatch(/^sml-/)
      expect(code.validFrom !== undefined && code.validUntil !== undefined && code.validFrom < code.validUntil).toBe(true)
    }
    // The building code of Am Kanalbogen 7 changes at midnight on 1 December (e-mail of the building management).
    const building = seedReference.secrets.filter((secret) => secret.name === 'building_code' && secret.unitId === KANALBLICK_LOFT)
    expect(building.map((secret) => [secret.validFrom, secret.validUntil])).toEqual([
      [undefined, '2026-11-30T23:00:00.000Z'],
      ['2026-11-30T23:00:00.000Z', undefined],
    ])
    // The backup key box of Studio 11: revealable to the verified guest (owner's decision, 29 Nov), so no team-only code is left.
    expect(seedReference.secrets.filter((secret) => secret.name === 'lockbox_code' && secret.unitId === STUDIO_11)).toHaveLength(1)
    expect(seedReference.units.find((flat) => flat.id === STUDIO_11)?.secrets).toContain('lockbox_code')
    expect(seedReference.secrets.filter((secret) => secret.name === 'backup_code')).toEqual([])
  })

  it('in attributes, check-in steps, listings, building notes, parties, articles, history and jobs', () => {
    const visible = JSON.stringify([
      seedReference.buildings,
      seedReference.units.map((flat) => [flat.attributes, flat.checkInSteps, flat.listing, flat.label]),
      seedReference.parties,
      seedReference.articles,
      seedReference.history,
      seedReference.jobs,
      seedReference.lockDevices,
      seedReference.contractors,
      seedReference.staff,
    ])
    for (const value of values) expect(visible.includes(value), 'a secret value is visible').toBe(false)
    expect(visible).toContain('[DOOR_CODE]')
    expect(visible).toContain('[WIFI_PASSWORD]')
  })

  it('in the directory, which knows only the names of a unit\'s secrets', () => {
    const directory = createDirectory(seedReference)
    const everything = JSON.stringify([
      directory.listBuildings(),
      directory.listReservations(),
      directory.listContractors(),
      directory.listParties(),
      seedReference.units.map((flat) => [directory.getUnit(flat.id), directory.listArticles(flat.id), directory.listLockDevices(flat.id), directory.listJobs({ unitId: flat.id })]),
      seedReference.reservations.map((reservation) => directory.conversationHistory(reservation.id)),
    ])
    for (const value of values) expect(everything.includes(value), 'a secret value is visible').toBe(false)
  })
})

describe('applyEvent on the pack, and reset', () => {
  it('overlays the replayed day and returns to the snapshot', () => {
    const directory = createDirectory(seedReference)

    // S02 18:30: the lock of Studio 11 reports a critical battery.
    directory.applyEvent(envelope({ type: 'device.event_received', deviceId: 'sml-a8eb8ee4c426', kind: 'battery_critical', batteryLevel: 5, unitId: STUDIO_11, text: 'battery critical' }, '2026-11-28T17:30:00.000Z'))
    expect(directory.getLockDevice('sml-a8eb8ee4c426')).toMatchObject({ batteryLevel: 5, status: 'online', lastSeenAt: '2026-11-28T17:30:00.000Z' })
    directory.applyEvent(envelope({ type: 'device.event_received', deviceId: 'sml-a8eb8ee4c426', kind: 'unreachable', text: 'lock not reachable' }, '2026-11-28T22:46:00.000Z'))
    expect(directory.listLockDevices(STUDIO_11).at(-1)).toMatchObject({ status: 'unreachable', batteryLevel: 5, lastSeenAt: '2026-11-28T17:30:00.000Z' })
    // A level that is no percentage is not taken over; the report still counts as a sign of life.
    for (const batteryLevel of [250, -1, Number.NaN]) {
      directory.applyEvent(envelope({ type: 'device.event_received', deviceId: 'sml-a8eb8ee4c426', kind: 'battery_low', batteryLevel, text: 'battery' }, '2026-11-28T22:50:00.000Z'))
    }
    expect(directory.getLockDevice('sml-a8eb8ee4c426')).toMatchObject({ batteryLevel: 5, status: 'online' })

    // S07 14:20: a new Airbnb booking for the Penthouse from 29 November to 2 December.
    const booking: Reservation = {
      id: rsv('rsv-sim000000001'),
      unitId: HOFGARTEN_PENTHOUSE,
      guestId: asId('gst-sim000000001'),
      checkIn: '2026-11-29T14:00:00.000Z' as IsoTime,
      checkOut: '2026-12-02T09:00:00.000Z' as IsoTime,
      channel: 'airbnb',
      status: 'upcoming',
      guestCount: 2,
      nights: 3,
      totalPrice: { amountMinor: 66_000, currency: 'EUR' },
    }
    directory.applyEvent(envelope({ type: 'reservation.upserted', reservation: booking, guest: { id: booking.guestId, displayName: 'New guest', language: 'en' }, source: 'sim' }, '2026-11-28T13:20:00.000Z'))
    expect(directory.nextCheckIn(HOFGARTEN_PENTHOUSE, SNAPSHOT_AT)?.id).toBe('rsv-sim000000001')

    // S05 13:20: the departure cleaning of Kanalblick Loft is finished.
    const cleaning = directory.listJobs({ unitId: KANALBLICK_LOFT }).find((job) => job.scheduledAt === '2026-11-28T10:30:00.000Z')
    if (cleaning === undefined) throw new Error('the pack has no departure cleaning')
    const finished: PlannedJob = { ...cleaning, status: 'finished', finishedAt: '2026-11-28T12:20:00.000Z' as IsoTime }
    directory.applyEvent(envelope({ type: 'job.updated', job: finished, change: 'finished', by: 'Olena Shevchenko' }, '2026-11-28T12:20:00.000Z'))
    expect(directory.getJob(cleaning.id)?.status).toBe('finished')

    // S05 12:30: the previous guests leave.
    directory.applyEvent(envelope({ type: 'stay.changed', reservationId: rsv('rsv-844fbcc19919'), change: 'departed' }, '2026-11-28T11:30:00.000Z'))
    expect(directory.getReservation(rsv('rsv-844fbcc19919'))).toMatchObject({ status: 'checked_out', lifecycleState: 'post_checkout' })

    directory.reset()
    expect(directory.getLockDevice('sml-a8eb8ee4c426')?.batteryLevel).toBe(9)
    expect(directory.getReservation(rsv('rsv-sim000000001'))).toBeUndefined()
    expect(directory.getJob(cleaning.id)?.status).toBe('not_started')
    expect(directory.getReservation(rsv('rsv-844fbcc19919'))?.status).toBe('in_house')
    expect(directory.listReservations()).toHaveLength(95)
  })
})
