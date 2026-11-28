import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { HistoryMessage, IsoTime, Reservation, ReservationId } from '@core/contracts'
import { importSnapshot, shouldImport } from './import'
import { createSimTestRig } from './test-support'

const id = (value: string) => asId<ReservationId>(value)

/** Primary reservations of the situations whose guests wrote before the snapshot. */
const IMPORTED = {
  S01: 'rsv-3eeb36b503f1',
  S02: 'rsv-198d6c3f0eda',
  S03: 'rsv-02979f46a940',
  S04: 'rsv-03585cf0370c',
  S05: 'rsv-7d4f21c4d58c',
  S06: 'rsv-20f03ee86992',
  S07: 'rsv-42e3c5922f83',
  S09: 'rsv-c3c3c18f9dec',
  S11: 'rsv-3a2725a885d0',
  S12: 'rsv-4008fed7aa7f',
  S13: 'rsv-972e641d2606',
  S14: 'rsv-0a334b7e3d49',
} as const

describe('importSnapshot', () => {
  it('opens a case with its history for every open conversation at the snapshot', async () => {
    const rig = createSimTestRig()
    const result = await importSnapshot(rig.deps)
    const world = rig.engine.world()
    for (const [situation, reservationId] of Object.entries(IMPORTED)) {
      const cases = rig.deps.core.state.casesOfReservation(world, id(reservationId))
      expect(cases, situation).toHaveLength(1)
      const [c] = cases
      expect(c?.source).toBe('import')
      expect(c?.channel).toBe('channel_manager')
      expect(c?.transcript.length).toBe(rig.directory.conversationHistory(id(reservationId)).length)
      expect(c?.transcript.every((entry) => entry.historical === true)).toBe(true)
    }
    expect(result.casesOpened).toBe(Object.keys(world.cases).length)
    expect(rig.engine.ticks).toBe(1)
  })

  it('uses the guest language and keeps who wrote each message', async () => {
    const rig = createSimTestRig()
    await importSnapshot(rig.deps)
    const [s03] = rig.deps.core.state.casesOfReservation(rig.engine.world(), id(IMPORTED.S03))
    expect(s03?.language).toBe('fr')
    const imported = rig.engine.events.find((event) => event.payload.type === 'case.history_imported' && event.payload.caseId === s03?.id)
    expect(imported?.actor).toEqual({ kind: 'agent', component: 'import' })
    const history = rig.directory.conversationHistory(id(IMPORTED.S03))
    expect(imported?.payload).toMatchObject({ source: 'channel_manager', messages: history.map((m) => ({ at: m.at, from: m.from, text: m.text })) })
  })

  it('leaves conversations alone that are closed or not started', async () => {
    const rig = createSimTestRig()
    await importSnapshot(rig.deps)
    const world = rig.engine.world()
    // S08: arrives on 3 December, only automatic messages so far.
    expect(rig.deps.core.state.casesOfReservation(world, id('rsv-e4c67947410e'))).toHaveLength(0)
    // A past stay whose last guest message ("Danke, war super!") was written before check-out.
    expect(rig.deps.core.state.casesOfReservation(world, id('rsv-614d8e71fba3'))).toHaveLength(0)
    // A past stay with an old conversation.
    expect(rig.deps.core.state.casesOfReservation(world, id('rsv-35ac6d10e753'))).toHaveLength(0)
  })

  it('is idempotent and runs the proactive scan once per call', async () => {
    const rig = createSimTestRig({
      onTick: (world) =>
        world.issues['lock:sml-a8eb8ee4c426'] === undefined
          ? [
              {
                actor: { kind: 'agent', component: 'proactive' },
                payload: {
                  type: 'issue.detected',
                  issueKey: 'lock:sml-a8eb8ee4c426',
                  kind: 'lock_battery_low',
                  category: 'access',
                  reservationIds: [id('rsv-198d6c3f0eda')],
                  priority: 'high',
                  summary: 'Lock battery at 9% before a late arrival.',
                  evidence: ['lock:sml-a8eb8ee4c426'],
                },
              },
            ]
          : [],
    })
    const first = await importSnapshot(rig.deps)
    const casesAfterFirst = Object.keys(rig.engine.world().cases).length
    const second = await importSnapshot(rig.deps)
    expect(first.issuesDetected).toBe(1)
    expect(second).toEqual({ casesOpened: 0, issuesDetected: 0 })
    expect(Object.keys(rig.engine.world().cases)).toHaveLength(casesAfterFirst)
    expect(rig.engine.ticks).toBe(2)
  })
})

describe('shouldImport', () => {
  const snapshot = Date.parse('2026-11-28T09:00:00.000Z')
  const reservation = (overrides: Partial<Reservation>): Reservation => ({
    id: id('rsv-x'),
    unitId: asId('unt-x'),
    guestId: asId('gst-x'),
    checkIn: asId<IsoTime>('2026-11-26T14:00:00.000Z'),
    checkOut: asId<IsoTime>('2026-12-01T10:00:00.000Z'),
    channel: 'airbnb',
    status: 'in_house',
    guestCount: 2,
    nights: 5,
    totalPrice: { amountMinor: 50000, currency: 'EUR' },
    ...overrides,
  })
  const message = (at: string, from: HistoryMessage['from']): HistoryMessage => ({ at: asId<IsoTime>(at), from, text: 'x', channel: 'airbnb', attachments: [] })

  it('takes a stay with a recent guest message or one that ends with the guest', () => {
    expect(shouldImport(reservation({}), [message('2026-11-27T10:00:00.000Z', 'guest'), message('2026-11-27T10:01:00.000Z', 'automation')], snapshot)).toBe(true)
    expect(shouldImport(reservation({}), [message('2026-11-20T10:00:00.000Z', 'guest')], snapshot)).toBe(true)
    expect(shouldImport(reservation({}), [message('2026-11-20T10:00:00.000Z', 'guest'), message('2026-11-20T11:00:00.000Z', 'staff')], snapshot)).toBe(false)
  })

  it('looks at arrivals up to 7 days ahead only', () => {
    const recent = [message('2026-11-27T10:00:00.000Z', 'guest')]
    expect(shouldImport(reservation({ status: 'upcoming', checkIn: asId('2026-12-04T14:00:00.000Z'), checkOut: asId('2026-12-06T10:00:00.000Z') }), recent, snapshot)).toBe(true)
    expect(shouldImport(reservation({ status: 'upcoming', checkIn: asId('2026-12-06T14:00:00.000Z'), checkOut: asId('2026-12-08T10:00:00.000Z') }), recent, snapshot)).toBe(false)
    expect(shouldImport(reservation({ status: 'cancelled' }), recent, snapshot)).toBe(false)
    expect(shouldImport(reservation({}), [], snapshot)).toBe(false)
  })
})
