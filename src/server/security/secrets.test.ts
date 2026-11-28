import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { IsoTime, ReservationId, SeedSecret, UnitId } from '@core/contracts'
import { createSecretResolver, secretValuesForRedaction } from './secrets'
import { CHECK_IN, CHECK_OUT, GATE, HOUSE_DOOR, OTHER_RESERVATION, OTHER_UNIT, PAST_RESERVATION, RESERVATION, testClock, testReference, UNIT } from './test-support'

const at = (iso: string): IsoTime => asId<IsoTime>(iso)
const DURING_STAY = at('2026-11-28T12:00:00.000Z')

function resolver(secrets: SeedSecret[] = testReference().secrets, now = '2026-11-28T12:00:00.000Z') {
  return createSecretResolver(secrets, { clock: testClock(now) })
}

describe('createSecretResolver: unit and name', () => {
  it('resolves shared secrets by unit and name', () => {
    const secrets = resolver()
    expect(secrets.resolve({ unitId: UNIT, name: 'wifi_password' })).toBe('Sommer-Regen-2024')
    expect(secrets.resolve({ unitId: UNIT, name: 'lockbox_code' })).toBe('4711')
  })

  it('returns undefined for unknown units, unknown names and malformed references', () => {
    const secrets = resolver()
    expect(secrets.resolve({ unitId: asId<UnitId>('unit_nowhere'), name: 'wifi_password' })).toBeUndefined()
    expect(secrets.resolve({ unitId: OTHER_UNIT, name: 'wifi_password' })).toBeUndefined()
    expect(secrets.resolve(null as never)).toBeUndefined()
    expect(secrets.resolve({ unitId: 42, name: 'door_code' } as never)).toBeUndefined()
  })

  it('ignores entries without a usable value', () => {
    const secrets = resolver([
      { unitId: UNIT, name: 'wifi_password', value: '' },
      { unitId: UNIT, name: 'lockbox_code', value: 1234 as never },
      null as never,
    ])
    expect(secrets.resolve({ unitId: UNIT, name: 'wifi_password' })).toBeUndefined()
    expect(secrets.resolve({ unitId: UNIT, name: 'lockbox_code' })).toBeUndefined()
  })

  it('accepts something that is not a list without throwing', () => {
    expect(createSecretResolver(undefined as never).resolve({ unitId: UNIT, name: 'door_code' })).toBeUndefined()
  })
})

describe('createSecretResolver: personal codes', () => {
  it("gives a reservation's personal code only to a reference that names that reservation", () => {
    const secrets = resolver()
    expect(secrets.resolve({ unitId: UNIT, name: 'door_code', reservationId: RESERVATION })).toBe('482913')
    expect(secrets.resolve({ unitId: UNIT, name: 'door_code' })).toBeUndefined()
    expect(secrets.resolve({ unitId: UNIT, name: 'door_code', reservationId: OTHER_RESERVATION })).toBeUndefined()
    expect(secrets.resolve({ unitId: OTHER_UNIT, name: 'door_code', reservationId: RESERVATION })).toBeUndefined()
  })

  it('falls back to a shared code of the unit for a reference with a reservation', () => {
    const secrets = resolver()
    expect(secrets.resolve({ unitId: UNIT, name: 'wifi_password', reservationId: RESERVATION })).toBe('Sommer-Regen-2024')
  })

  it('prefers the personal code over a shared code of the same name', () => {
    const secrets = resolver([
      { unitId: UNIT, name: 'door_code', value: '111999' },
      { unitId: UNIT, name: 'door_code', value: '482913', reservationId: RESERVATION },
    ])
    expect(secrets.resolve({ unitId: UNIT, name: 'door_code', reservationId: RESERVATION })).toBe('482913')
    expect(secrets.resolve({ unitId: UNIT, name: 'door_code', reservationId: PAST_RESERVATION })).toBe('111999')
    expect(secrets.resolve({ unitId: UNIT, name: 'door_code' })).toBe('111999')
  })
})

describe('createSecretResolver: devices', () => {
  const secrets = resolver([
    { unitId: UNIT, name: 'building_code', value: '2580', deviceId: GATE },
    { unitId: UNIT, name: 'building_code', value: '7395', deviceId: HOUSE_DOOR },
    { unitId: UNIT, name: 'door_code', value: '482913', reservationId: RESERVATION },
  ])

  it("gives a reference with a device only that device's code", () => {
    expect(secrets.resolve({ unitId: UNIT, name: 'building_code', deviceId: GATE })).toBe('2580')
    expect(secrets.resolve({ unitId: UNIT, name: 'building_code', deviceId: HOUSE_DOOR })).toBe('7395')
    expect(secrets.resolve({ unitId: UNIT, name: 'building_code', deviceId: 'lock_other' })).toBeUndefined()
  })

  it('lets a code bound to no device open every device on the way in', () => {
    expect(secrets.resolve({ unitId: UNIT, name: 'door_code', reservationId: RESERVATION, deviceId: GATE })).toBe('482913')
  })

  it('answers a reference without a device with a device code, the first listed', () => {
    expect(secrets.resolve({ unitId: UNIT, name: 'building_code' })).toBe('2580')
  })
})

describe('createSecretResolver: validity', () => {
  it('respects validFrom (inclusive) and validUntil (exclusive) at the given instant', () => {
    const secrets = resolver()
    const ref = { unitId: UNIT, name: 'door_code' as const, reservationId: RESERVATION }
    expect(secrets.resolve(ref, at('2026-11-26T13:59:59.999Z'))).toBeUndefined()
    expect(secrets.resolve(ref, at(CHECK_IN))).toBe('482913')
    expect(secrets.resolve(ref, at('2026-11-30T09:59:59.999Z'))).toBe('482913')
    expect(secrets.resolve(ref, at(CHECK_OUT))).toBeUndefined()
  })

  it('never returns an expired code, also not to the reservation it belonged to', () => {
    const secrets = resolver()
    expect(secrets.resolve({ unitId: UNIT, name: 'door_code', reservationId: PAST_RESERVATION })).toBeUndefined()
    expect(secrets.resolve({ unitId: UNIT, name: 'door_code', reservationId: PAST_RESERVATION }, at('2026-11-22T12:00:00.000Z'))).toBe('360174')
  })

  it("uses the injected clock's now by default", () => {
    const clock = testClock('2026-11-25T12:00:00.000Z')
    const secrets = createSecretResolver(testReference().secrets, { clock })
    const ref = { unitId: UNIT, name: 'door_code' as const, reservationId: RESERVATION }
    expect(secrets.resolve(ref)).toBeUndefined()
    clock.set('2026-11-27T12:00:00.000Z')
    expect(secrets.resolve(ref)).toBe('482913')
    clock.set('2026-12-01T12:00:00.000Z')
    expect(secrets.resolve(ref)).toBeUndefined()
  })

  it('picks the code valid at the instant when codes change monthly', () => {
    const secrets = resolver()
    const ref = { unitId: OTHER_UNIT, name: 'building_code' as const, deviceId: HOUSE_DOOR }
    expect(secrets.resolve(ref, at('2026-11-30T23:59:59.999Z'))).toBe('7395')
    expect(secrets.resolve(ref, at('2026-12-01T00:00:00.000Z'))).toBe('8026')
    expect(secrets.resolve(ref, at('2027-01-01T00:00:00.000Z'))).toBeUndefined()
  })

  it('prefers the code that became valid last when two overlap', () => {
    const secrets = resolver([
      { unitId: UNIT, name: 'lockbox_code', value: '1357', validFrom: at('2026-11-01T00:00:00.000Z') },
      { unitId: UNIT, name: 'lockbox_code', value: '2468', validFrom: at('2026-11-20T00:00:00.000Z') },
    ])
    expect(secrets.resolve({ unitId: UNIT, name: 'lockbox_code' }, DURING_STAY)).toBe('2468')
    expect(secrets.resolve({ unitId: UNIT, name: 'lockbox_code' }, at('2026-11-10T00:00:00.000Z'))).toBe('1357')
  })

  it('never hands out a code whose validity cannot be read, nor at an instant that cannot be read', () => {
    const secrets = resolver([{ unitId: UNIT, name: 'lockbox_code', value: '1357', validUntil: at('soon') }])
    expect(secrets.resolve({ unitId: UNIT, name: 'lockbox_code' })).toBeUndefined()
    expect(resolver().resolve({ unitId: UNIT, name: 'wifi_password' }, at('not a time'))).toBeUndefined()
  })
})

describe('createSecretResolver: values stay hidden', () => {
  it('shows no value when the resolver is serialised or inspected', () => {
    const secrets = resolver()
    expect(JSON.stringify(secrets)).toBe('{}')
    expect(Object.keys(secrets)).toEqual(['resolve'])
    expect(String(Object.values(secrets))).not.toContain('482913')
  })
})

describe('secretValuesForRedaction', () => {
  const query = {
    unitId: UNIT,
    reservationId: RESERVATION,
    deviceIds: [GATE, HOUSE_DOOR],
    buildingUnitIds: [UNIT, OTHER_UNIT],
    sharedNames: ['building_code' as const],
  }

  it('lists every value about the stay whatever its validity, and nothing of other units', () => {
    const values = secretValuesForRedaction(resolver(), query)
    expect(values?.sort()).toEqual(['360174', '4711', '482913', '615243', '7395', '8026', 'Sommer-Regen-2024'].sort())
  })

  it('knows only resolvers made by this module', () => {
    expect(secretValuesForRedaction({ resolve: () => '1234' }, query)).toBeUndefined()
  })

  it("includes the reservation's personal code wherever it is filed", () => {
    const secrets = resolver([{ unitId: asId<UnitId>('unit_moved'), name: 'door_code', value: '777333', reservationId: asId<ReservationId>(RESERVATION) }])
    expect(secretValuesForRedaction(secrets, query)).toEqual(['777333'])
  })
})
