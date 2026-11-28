import { describe, expect, it } from 'vitest'
import { asId, SIM_ROUTES } from '@core/contracts'
import type {
  EventPayload,
  HttpApp,
  PayloadOf,
  ReservationId,
  SimClockResponse,
  SimObservation,
  SimWorldEvent,
  SimWorldEventResponse,
} from '@core/contracts'
import { importSnapshot } from './import'
import { createSimRoutes } from './routes'
import { createSimTestRig, packEvent, packEvents, type SimTestRig } from './test-support'

async function setUp(): Promise<{ rig: SimTestRig; app: HttpApp }> {
  const rig = createSimTestRig()
  await importSnapshot(rig.deps)
  return { rig, app: createSimRoutes(rig.deps, { situations: rig.situations }) }
}

function post(app: HttpApp, path: string, body: unknown): Promise<Response> {
  return Promise.resolve(app.fetch(new Request(`http://sim.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })))
}

async function deliver(app: HttpApp, event: SimWorldEvent): Promise<SimWorldEventResponse> {
  const response = await post(app, SIM_ROUTES.event.path, event)
  expect(response.status).toBe(200)
  return (await response.json()) as SimWorldEventResponse
}

async function observe(app: HttpApp): Promise<SimObservation> {
  const response = await app.fetch(new Request(`http://sim.test${SIM_ROUTES.observe.path}`))
  expect(response.status).toBe(200)
  return (await response.json()) as SimObservation
}

function payloadsOf<T extends EventPayload['type']>(rig: SimTestRig, type: T): PayloadOf<T>[] {
  return rig.engine.events.flatMap((event) => (event.payload.type === type ? [event.payload as PayloadOf<T>] : []))
}

function lastPayload<T extends EventPayload['type']>(rig: SimTestRig, type: T): PayloadOf<T> | undefined {
  return payloadsOf(rig, type).at(-1)
}

const rsv = (value: string) => asId<ReservationId>(value)

describe('event: guests', () => {
  it('adds a guest message to the open case of the reservation', async () => {
    const { rig, app } = await setUp()
    const [imported] = rig.deps.core.state.casesOfReservation(rig.engine.world(), rsv('rsv-3eeb36b503f1'))
    const response = await deliver(app, packEvent('S01#0'))
    expect(response).toEqual({ ok: true, caseIds: [imported?.id] })
    expect(lastPayload(rig, 'guest.message_received')).toMatchObject({ caseId: imported?.id, text: 'Any news? It is getting colder. The heater only warms the living room.', via: 'chat' })
  })

  it('opens a case for a guest who has none yet and keeps attachment descriptions', async () => {
    const { rig, app } = await setUp()
    expect(rig.deps.core.state.casesOfReservation(rig.engine.world(), rsv('rsv-35d51096e409'))).toHaveLength(0)
    const response = await deliver(app, packEvent('S08#3'))
    const [opened] = rig.deps.core.state.casesOfReservation(rig.engine.world(), rsv('rsv-35d51096e409'))
    expect(opened).toMatchObject({ source: 'guest', channel: 'channel_manager' })
    expect(response.caseIds).toContain(opened?.id)

    await deliver(app, packEvent('S11#0'))
    expect(lastPayload(rig, 'guest.message_received')?.text).toContain('[photo: small brown flat insects at a mattress seam]')
  })

  it('turns a review into an outside message from the guest', async () => {
    const { rig, app } = await setUp()
    await deliver(app, packEvent('S12#2'))
    expect(lastPayload(rig, 'external.message_received')).toMatchObject({ channel: 'review', party: { role: 'guest' }, relatesTo: { reservationId: 'rsv-4008fed7aa7f' } })
  })
})

describe('event: contractors go through the normal intake', () => {
  it('S01: Kowalczyk calls with two offers', async () => {
    const { rig, app } = await setUp()
    await deliver(app, packEvent('S01#1'))
    const kowalczyk = rig.directory.findPartyByName('Haustechnik Kowalczyk')
    const contractor = kowalczyk?.contractorId === undefined ? undefined : rig.directory.getContractor(kowalczyk.contractorId)
    expect(rig.engine.contractorMessages).toEqual([
      {
        providerMessageId: 'sim-s01-1',
        fromE164: contractor?.contact.addressE164,
        at: '2026-11-28T10:40:00.000Z',
        text: 'they can come today at 16:00 with the weekend surcharge (180 EUR call out plus hours), or Monday at 08:00 at the normal rate.',
      },
    ])
    expect(payloadsOf(rig, 'external.message_received')).toHaveLength(0)
  })

  it('S06: Sauber & Co can start only at 12:00, and Dario speaks through his partner', async () => {
    const { rig, app } = await setUp()
    await deliver(app, packEvent('S06#1'))
    await deliver(app, packEvent('S06#4'))
    const partner = rig.directory.findPartyByName('Sauber & Co Wien')
    const address = partner?.contractorId === undefined ? undefined : rig.directory.getContractor(partner.contractorId)?.contact.addressE164
    expect(rig.engine.contractorMessages.map((m) => m.fromE164)).toEqual([address, address])
    expect(rig.engine.contractorMessages[1]?.text).toMatch(/^Dario Lukić: /)
  })

  it('S04: Sophie reports from the flat as field staff', async () => {
    const { rig, app } = await setUp()
    await deliver(app, packEvent('S04#1'))
    expect(rig.engine.contractorMessages[0]?.text).toContain('boiler room in the basement is locked')
  })
})

describe('event: outside parties', () => {
  it('an owner e-mail relates to the situation and carries the party', async () => {
    const { rig, app } = await setUp()
    const [s01] = rig.deps.core.state.casesOfReservation(rig.engine.world(), rsv('rsv-3eeb36b503f1'))
    const response = await deliver(app, packEvent('S01#2'))
    expect(lastPayload(rig, 'external.message_received')).toMatchObject({
      channel: 'email',
      party: { name: 'Lindenhof Grundbesitz GmbH', role: 'owner', partyId: '7744564f62565b04b93a2314' },
      relatesTo: { reservationId: 'rsv-3eeb36b503f1', unitId: 'unt-a80ad179fd0b' },
      text: 'automatic reply, out of office until Monday 30 November.',
    })
    expect(response.caseIds).toContain(s01?.id)
  })

  it('an owner phone call and the building management behind "System"', async () => {
    const { rig, app } = await setUp()
    await deliver(app, packEvent('S11#3'))
    expect(lastPayload(rig, 'external.message_received')).toMatchObject({ channel: 'phone', party: { name: 'Herbert Lechner', role: 'owner' } })
    await deliver(app, packEvent('S04#3'))
    expect(lastPayload(rig, 'external.message_received')).toMatchObject({ channel: 'phone', party: { role: 'building_management', name: 'Petra Brandl' } })
  })

  it('a guest calling the guest line becomes a note for the guest case', async () => {
    const { rig, app } = await setUp()
    await deliver(app, packEvent('S02#6'))
    expect(lastPayload(rig, 'external.message_received')).toMatchObject({ channel: 'phone', party: { role: 'guest' }, relatesTo: { reservationId: 'rsv-198d6c3f0eda' } })
  })

  it('automation comes from the system, the status page from the web', async () => {
    const { rig, app } = await setUp()
    await deliver(app, packEvent('S08#1'))
    expect(lastPayload(rig, 'external.message_received')).toMatchObject({ channel: 'other', party: { role: 'system' }, relatesTo: { reservationId: 'rsv-e4c67947410e' } })
    await deliver(app, packEvent('S09#1'))
    expect(lastPayload(rig, 'external.message_received')).toMatchObject({
      channel: 'web',
      party: { role: 'system', name: 'Status page' },
      relatesTo: { reservationId: 'rsv-c3c3c18f9dec', unitId: 'unt-467bd4d4d64f' },
    })
  })
})

describe('event: devices, stays, jobs, bookings', () => {
  it('reads device events', async () => {
    const { rig, app } = await setUp()
    await deliver(app, packEvent('S02#0'))
    expect(lastPayload(rig, 'device.event_received')).toMatchObject({ deviceId: 'sml-a8eb8ee4c426', kind: 'battery_critical', batteryLevel: 5, unitId: 'unt-04d1cfc2733a' })
    expect(rig.directory.getLockDevice('sml-a8eb8ee4c426')?.batteryLevel).toBe(5)
    await deliver(app, packEvent('S02#2'))
    expect(lastPayload(rig, 'device.event_received')).toMatchObject({ deviceId: 'sml-66f47d830895', kind: 'unlocked', reservationId: 'rsv-198d6c3f0eda', unitId: 'unt-04d1cfc2733a' })
    await deliver(app, { ...packEvent('S02#2'), id: 'S02#99', text: 'Courtyard gate opened by the building caretaker.' })
    expect(lastPayload(rig, 'device.event_received')?.reservationId).toBeUndefined()
    await deliver(app, packEvent('S02#4'))
    expect(lastPayload(rig, 'device.event_received')).toMatchObject({ kind: 'unreachable' })
    expect(lastPayload(rig, 'device.event_received')?.reservationId).toBeUndefined()
    await deliver(app, packEvent('S05#8'))
    expect(lastPayload(rig, 'device.event_received')).toMatchObject({ kind: 'other', unitId: 'unt-01c572fed84c' })
  })

  it('arrival and checkout change the stay', async () => {
    const { rig, app } = await setUp()
    await deliver(app, packEvent('S04#4'))
    expect(lastPayload(rig, 'stay.changed')).toEqual({ type: 'stay.changed', reservationId: 'rsv-198d6c3f0eda', change: 'arrived' })
    expect(rig.directory.getReservation(rsv('rsv-198d6c3f0eda'))?.status).toBe('in_house')
    await deliver(app, packEvent('S05#1'))
    expect(lastPayload(rig, 'stay.changed')).toMatchObject({ reservationId: 'rsv-844fbcc19919', change: 'departed' })
  })

  it('cleaning updates the matching job of the plan', async () => {
    const { rig, app } = await setUp()
    await deliver(app, packEvent('S05#0'))
    expect(lastPayload(rig, 'job.updated')).toMatchObject({ change: 'started', by: 'Olena Shevchenko', job: { id: '31295767', status: 'in_progress' } })
    await deliver(app, packEvent('S05#2'))
    expect(lastPayload(rig, 'job.updated')).toMatchObject({ change: 'finished', job: { id: '31295767', status: 'finished', finishedAt: '2026-11-28T12:20:00.000Z' } })
    expect(rig.directory.getJob('31295767')?.status).toBe('finished')
    await deliver(app, packEvent('S10#3'))
    expect(lastPayload(rig, 'job.updated')).toMatchObject({ change: 'note_added', by: 'Dario Lukić', job: { id: '31215138' } })
    expect(lastPayload(rig, 'job.updated')?.job.notes).toContain('red wine stain')
  })

  it('a new booking becomes a reservation without contact data', async () => {
    const { rig, app } = await setUp()
    await deliver(app, packEvent('S07#1'))
    const upserted = lastPayload(rig, 'reservation.upserted')
    expect(upserted?.reservation).toMatchObject({
      unitId: 'unt-f7264edf7620',
      checkIn: '2026-11-29T14:00:00.000Z',
      checkOut: '2026-12-02T09:00:00.000Z',
      nights: 3,
      guestCount: 2,
      channel: 'airbnb',
      paymentState: 'paid',
      status: 'upcoming',
    })
    expect(upserted?.guest).toEqual({ id: upserted?.reservation.guestId, displayName: 'New guest', language: 'en' })
    const reservationId = upserted?.reservation.id
    expect(reservationId === undefined ? undefined : rig.directory.getReservation(reservationId)?.unitId).toBe('unt-f7264edf7620')
  })
})

describe('event: delivery', () => {
  it('delivers every event of situations.json', async () => {
    const { app } = await setUp()
    for (const event of packEvents()) {
      const response = await deliver(app, event)
      expect(response.ok, `${event.id}: ${response.reason ?? ''}`).toBe(true)
    }
  })

  it('is idempotent by id', async () => {
    const { rig, app } = await setUp()
    const first = await deliver(app, packEvent('S01#0'))
    const second = await deliver(app, packEvent('S01#0'))
    expect(second).toEqual({ ok: true, reason: 'already delivered', caseIds: first.caseIds })
    expect(payloadsOf(rig, 'guest.message_received')).toHaveLength(1)
  })

  it('refuses invalid bodies', async () => {
    const { app } = await setUp()
    const bad = await post(app, SIM_ROUTES.event.path, { ...packEvent('S01#0'), kind: 'telepathy' })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toEqual({ ok: false, reason: 'invalid event', caseIds: [] })
    const notJson = await app.fetch(new Request(`http://sim.test${SIM_ROUTES.event.path}`, { method: 'POST', body: '{nope' }))
    expect(notJson.status).toBe(400)
  })

  it('answers ok false for an unknown reservation', async () => {
    const { app } = await setUp()
    const response = await deliver(app, { ...packEvent('S01#0'), id: 'S01#99', refs: { reservationResourceId: 'rsv-nobody' } })
    expect(response).toEqual({ ok: false, reason: 'unknown reservation', caseIds: [] })
  })
})

describe('clock', () => {
  it('moves forward, runs time-based work and never goes back', async () => {
    const { rig, app } = await setUp()
    const ticksBefore = rig.engine.ticks
    const forward = await post(app, SIM_ROUTES.clock.path, { now: '2026-11-28T11:00:00+01:00' })
    expect(forward.status).toBe(200)
    expect((await forward.json()) as SimClockResponse).toEqual({ ok: true, now: '2026-11-28T10:00:00.000Z' })
    expect(rig.engine.ticks).toBe(ticksBefore + 1)
    const back = await post(app, SIM_ROUTES.clock.path, { now: '2026-11-28T09:30:00.000Z' })
    expect(back.status).toBe(409)
    expect(await back.json()).toEqual({ ok: false, now: '2026-11-28T10:00:00.000Z' })
    expect((await post(app, SIM_ROUTES.clock.path, { now: 'soon' })).status).toBe(400)
  })

  it('also answers under the path relative to the mount point', async () => {
    const { app } = await setUp()
    const response = await post(app, '/clock', { now: '2026-11-28T09:05:00.000Z' })
    expect(response.status).toBe(200)
  })
})

describe('reset', () => {
  it('clears everything, imports the snapshot again and forgets delivered ids', async () => {
    const { rig, app } = await setUp()
    await deliver(app, packEvent('S01#0'))
    await post(app, SIM_ROUTES.clock.path, { now: '2026-11-28T15:00:00.000Z' })
    const casesAtSnapshot = Object.keys(rig.engine.world().cases).length
    const reset = await post(app, SIM_ROUTES.reset.path, {})
    expect(reset.status).toBe(200)
    expect(await reset.json()).toEqual({ ok: true, now: '2026-11-28T09:00:00.000Z' })
    expect(rig.resets).toBe(1)
    expect(Object.keys(rig.engine.world().cases)).toHaveLength(casesAtSnapshot)
    expect(payloadsOf(rig, 'guest.message_received')).toHaveLength(0)
    const again = await deliver(app, packEvent('S01#0'))
    expect(again.reason).toBeUndefined()
  })

  it('starts from the given instant', async () => {
    const { app } = await setUp()
    const reset = await post(app, SIM_ROUTES.reset.path, { now: '2026-11-28T12:00:00+01:00' })
    expect(await reset.json()).toEqual({ ok: true, now: '2026-11-28T11:00:00.000Z' })
    const observation = await observe(app)
    expect(observation.now).toBe('2026-11-28T11:00:00.000Z')
  })
})
