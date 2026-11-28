import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { EventEnvelope, EventId, EventPayload, GuestId, IsoTime, ReferenceSnapshot, ReservationId } from '@core/contracts'
import { createDirectory } from '@server/directory'
import { createRedactor } from './redactor'
import { createSecretResolver } from './secrets'
import { createTokenService } from './tokens'
import { CHECK_IN, RESERVATION, testClock, testReference, UNIT } from './test-support'

/** The module's test data as a ReferenceSnapshot, read by the real live directory of '@server/directory'. */
function snapshot(): ReferenceSnapshot {
  return { ...testReference(), staff: [], snapshotAt: asId<IsoTime>('2026-11-28T09:00:00.000Z'), articles: [], history: {}, jobs: [] }
}

let seq = 0
function envelope(payload: EventPayload): EventEnvelope {
  seq += 1
  return { id: asId<EventId>(`evt_${seq}`), seq, at: asId<IsoTime>('2026-11-28T12:00:00.000Z'), actor: { kind: 'system', component: 'test' }, payload }
}

describe('with the live directory of @server/directory', () => {
  it('redacts everything known about the stay', () => {
    const reference = snapshot()
    const directory = createDirectory(reference)
    const redact = createRedactor({ directory, secrets: createSecretResolver(reference.secrets, { clock: testClock() }) }).forReservation(RESERVATION)
    const text =
      'Hallo, hier Jörg Koehler, Amselhofstr. 14. Code 48-29-13 geht nicht, Tor 615 243 auch nicht, Haus 73 95. ' +
      'Lena Hartmann sagt, Olena kommt. Frau Reiter weiß Bescheid. Haustechnik Kowalczyk war da. Tel 0155 5550142.'
    // "weiß" (knows) goes as well: it is also a part of the guest's name, and every part is replaced on its own.
    expect(redact(text)).toBe(
      'Hallo, hier [GUEST_NAME] [GUEST_NAME], [ADDRESS]. Code [SECRET] geht nicht, Tor [SECRET] auch nicht, Haus [SECRET]. ' +
        '[STAFF_NAME] sagt, [CLEANER_NAME] kommt. Frau [OWNER_NAME] [GUEST_NAME] Bescheid. Haustechnik Kowalczyk war da. Tel [PHONE].',
    )
  })

  it('knows a guest that a later booking event added', () => {
    const reference = snapshot()
    const directory = createDirectory(reference)
    const redactor = createRedactor({ directory, secrets: createSecretResolver(reference.secrets) })
    const reservationId = asId<ReservationId>('res_test_new')
    const guestId = asId<GuestId>('guest_test_new')
    directory.applyEvent(
      envelope({
        type: 'reservation.upserted',
        source: 'sim',
        guest: { id: guestId, displayName: 'Ingrid Sørensen', language: 'en' },
        reservation: {
          id: reservationId,
          unitId: UNIT,
          guestId,
          checkIn: asId<IsoTime>('2026-12-02T14:00:00.000Z'),
          checkOut: asId<IsoTime>('2026-12-05T10:00:00.000Z'),
          channel: 'airbnb',
          status: 'upcoming',
          guestCount: 1,
          nights: 3,
          totalPrice: { amountMinor: 39000, currency: 'EUR' },
        },
      }),
    )
    expect(redactor.forReservation(reservationId)('Hi, Ingrid Sorensen here, Ingrid arrives Tuesday.')).toBe('Hi, [GUEST_NAME] here, [GUEST_NAME] arrives Tuesday.')
  })

  it('lets a guest link follow a stay that was extended, and end with a stay that was cut short', () => {
    const directory = createDirectory(snapshot())
    const clock = testClock('2026-11-28T12:00:00.000Z')
    const tokens = createTokenService({ appSecret: 'integration-test-app-secret-0123456789', staffPasscode: '', clock, directory })
    const { token } = tokens.issueGuestToken(RESERVATION)

    directory.applyEvent(envelope({ type: 'stay.changed', reservationId: RESERVATION, change: 'extended', checkOut: asId<IsoTime>('2026-12-04T10:00:00.000Z') }))
    clock.set('2026-12-03T12:00:00.000Z')
    expect(tokens.verifyGuestToken(token)).toEqual({ reservationId: RESERVATION, expiresAt: '2026-12-05T10:00:00.000Z' })

    directory.applyEvent(envelope({ type: 'stay.changed', reservationId: RESERVATION, change: 'shortened', checkOut: asId<IsoTime>(CHECK_IN) }))
    expect(tokens.verifyGuestToken(token)).toBeUndefined()
  })
})
