import { describe, expect, it } from 'vitest'
import { asId } from '@core/contracts'
import type { IsoTime, MediaId, ReservationId, StaffId } from '@core/contracts'
import { createTokenService } from './tokens'
import { CHECK_OUT, fakeDirectory, OTHER_RESERVATION, PAST_RESERVATION, RESERVATION, testClock, testReference } from './test-support'

const HOUR_MS = 60 * 60 * 1000
const MEDIA = asId<MediaId>('media_test_1')
const STAFF = asId<StaffId>('staff_test_1')

function setup(options: { staffPasscode?: string; appSecret?: string } = {}) {
  const reference = testReference()
  const clock = testClock('2026-11-28T12:00:00.000Z')
  const tokens = createTokenService({
    appSecret: options.appSecret ?? 'test-app-secret-with-enough-entropy-0123456789',
    staffPasscode: options.staffPasscode ?? 'Ampel-Gurke-42',
    clock,
    directory: fakeDirectory(reference),
  })
  return { reference, clock, tokens }
}

function parseQuery(query: string): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(query))
}

/** Changes one character in the middle, keeping the alphabet. */
function tamper(value: string): string {
  const index = Math.floor(value.length / 2)
  const replacement = value[index] === 'A' ? 'B' : 'A'
  return `${value.slice(0, index)}${replacement}${value.slice(index + 1)}`
}

describe('guest tokens', () => {
  it('issues a random base64url token that verifies to its reservation until 24 hours after check-out', () => {
    const { tokens } = setup()
    const { token, expiresAt } = tokens.issueGuestToken(RESERVATION)
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(expiresAt).toBe(new Date(Date.parse(CHECK_OUT) + 24 * HOUR_MS).toISOString())
    expect(tokens.verifyGuestToken(token)).toEqual({ reservationId: RESERVATION, expiresAt })
  })

  it('returns the same token when issued twice while it is valid, and different tokens for different stays', () => {
    const { tokens } = setup()
    const first = tokens.issueGuestToken(RESERVATION)
    expect(tokens.issueGuestToken(RESERVATION)).toEqual(first)
    expect(tokens.issueGuestToken(OTHER_RESERVATION).token).not.toBe(first.token)
  })

  it('expires exactly 24 hours after check-out and then gives out a new token', () => {
    const { tokens, clock } = setup()
    const { token } = tokens.issueGuestToken(RESERVATION)
    clock.set(new Date(Date.parse(CHECK_OUT) + 24 * HOUR_MS - 1).toISOString())
    expect(tokens.verifyGuestToken(token)?.reservationId).toBe(RESERVATION)
    clock.advance(1)
    expect(tokens.verifyGuestToken(token)).toBeUndefined()
    const fresh = tokens.issueGuestToken(RESERVATION)
    expect(fresh.token).not.toBe(token)
    // The stay is over, so the fresh token is not usable either.
    expect(tokens.verifyGuestToken(fresh.token)).toBeUndefined()
  })

  it('follows a stay that is extended after the link was issued', () => {
    const { tokens, clock, reference } = setup()
    const { token } = tokens.issueGuestToken(RESERVATION)
    const stay = reference.reservations.find((entry) => entry.id === RESERVATION)
    if (stay === undefined) throw new Error('fixture')
    stay.checkOut = asId<IsoTime>('2026-12-05T10:00:00.000Z')
    clock.set('2026-12-03T12:00:00.000Z')
    expect(tokens.verifyGuestToken(token)).toEqual({ reservationId: RESERVATION, expiresAt: '2026-12-06T10:00:00.000Z' })
  })

  it('stops working when the reservation disappears from the directory', () => {
    const { tokens, reference } = setup()
    const { token } = tokens.issueGuestToken(RESERVATION)
    reference.reservations = reference.reservations.filter((entry) => entry.id !== RESERVATION)
    expect(tokens.verifyGuestToken(token)).toBeUndefined()
  })

  it('never stores a token for a stay that is long over', () => {
    const { tokens } = setup()
    const { token, expiresAt } = tokens.issueGuestToken(PAST_RESERVATION)
    expect(Date.parse(expiresAt)).toBeLessThan(Date.parse('2026-11-28T12:00:00.000Z'))
    expect(tokens.verifyGuestToken(token)).toBeUndefined()
  })

  it('refuses an unknown reservation', () => {
    const { tokens } = setup()
    expect(() => tokens.issueGuestToken(asId<ReservationId>('res_unknown'))).toThrow(/unknown/)
  })

  it('rejects tampered, guessed and malformed tokens', () => {
    const { tokens } = setup()
    const { token } = tokens.issueGuestToken(RESERVATION)
    for (const candidate of [tamper(token), token.slice(1), `${token}A`, '', 'x'.repeat(43), token.toUpperCase(), 42 as never, undefined as never]) {
      expect(tokens.verifyGuestToken(candidate)).toBeUndefined()
    }
  })
})

describe('staff sessions', () => {
  it('verifies a session to its staff member for eight hours', () => {
    const { tokens, clock } = setup()
    const { sessionId, expiresAt } = tokens.issueStaffSession(STAFF)
    expect(sessionId).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(expiresAt).toBe('2026-11-28T20:00:00.000Z')
    expect(tokens.verifyStaffSession(sessionId)).toEqual({ staffId: STAFF, sessionRef: expect.any(String) })
    clock.advance(8 * HOUR_MS - 1)
    expect(tokens.verifyStaffSession(sessionId)).toEqual({ staffId: STAFF, sessionRef: expect.any(String) })
    clock.advance(1)
    expect(tokens.verifyStaffSession(sessionId)).toBeUndefined()
  })

  it('gives every login its own session and can revoke one', () => {
    const { tokens } = setup()
    const first = tokens.issueStaffSession(STAFF)
    const second = tokens.issueStaffSession(STAFF)
    expect(second.sessionId).not.toBe(first.sessionId)
    tokens.revokeStaffSession(first.sessionId)
    expect(tokens.verifyStaffSession(first.sessionId)).toBeUndefined()
    expect(tokens.verifyStaffSession(second.sessionId)).toEqual({ staffId: STAFF, sessionRef: expect.any(String) })
    expect(() => tokens.revokeStaffSession('not a session')).not.toThrow()
  })

  it('binds each staff login to its own revocable reference', () => {
    const { tokens } = setup()
    const a = tokens.issueStaffSession(STAFF), b = tokens.issueStaffSession(STAFF)
    const ref = tokens.verifyStaffSession(a.sessionId)!.sessionRef!
    expect(ref).not.toBe(tokens.verifyStaffSession(b.sessionId)!.sessionRef)
    expect(tokens.verifyStaffSession(ref)).toBeUndefined()
    expect(tokens.hasActiveStaffSession!(ref)).toBe(true)
    tokens.revokeStaffSession(a.sessionId)
    expect(tokens.hasActiveStaffSession!(ref)).toBe(false)
    expect(tokens.hasActiveStaffSession!(tokens.verifyStaffSession(b.sessionId)!.sessionRef!)).toBe(true)
  })

  it('rejects tampered and malformed session ids', () => {
    const { tokens } = setup()
    const { sessionId } = tokens.issueStaffSession(STAFF)
    for (const candidate of [tamper(sessionId), '', sessionId.slice(2), null as never]) {
      expect(tokens.verifyStaffSession(candidate)).toBeUndefined()
    }
  })

  it('does not accept a guest token as a session or the other way round', () => {
    const { tokens } = setup()
    const { token } = tokens.issueGuestToken(RESERVATION)
    const { sessionId } = tokens.issueStaffSession(STAFF)
    expect(tokens.verifyStaffSession(token)).toBeUndefined()
    expect(tokens.verifyGuestToken(sessionId)).toBeUndefined()
  })
})

describe('signed media access', () => {
  it('returns a query string that authorises the media item for its audience', () => {
    const { tokens } = setup()
    const query = tokens.signMediaAccess(MEDIA, 'contractor', 600)
    expect(query).toMatch(/^exp=\d+&aud=contractor&sig=[A-Za-z0-9_-]{43}$/)
    expect(parseQuery(query)['exp']).toBe(String(Date.parse('2026-11-28T12:00:00.000Z') / 1000 + 600))
    expect(tokens.verifyMediaAccess(MEDIA, parseQuery(query))).toEqual({ audience: 'contractor' })
  })

  it('rejects the link once it has expired', () => {
    const { tokens, clock } = setup()
    const query = parseQuery(tokens.signMediaAccess(MEDIA, 'provider', 60))
    clock.advance(59_999)
    expect(tokens.verifyMediaAccess(MEDIA, query)).toEqual({ audience: 'provider' })
    clock.advance(1)
    expect(tokens.verifyMediaAccess(MEDIA, query)).toBeUndefined()
  })

  it('rejects a changed expiry, audience, signature or media item', () => {
    const { tokens } = setup()
    const query = parseQuery(tokens.signMediaAccess(MEDIA, 'contractor', 600))
    const later = String(Number(query['exp']) + 3600)
    expect(tokens.verifyMediaAccess(MEDIA, { ...query, exp: later })).toBeUndefined()
    expect(tokens.verifyMediaAccess(MEDIA, { ...query, aud: 'staff' })).toBeUndefined()
    expect(tokens.verifyMediaAccess(MEDIA, { ...query, sig: tamper(query['sig'] ?? '') })).toBeUndefined()
    expect(tokens.verifyMediaAccess(asId<MediaId>('media_test_2'), query)).toBeUndefined()
  })

  it('rejects incomplete and malformed queries', () => {
    const { tokens } = setup()
    const query = parseQuery(tokens.signMediaAccess(MEDIA, 'guest', 600))
    for (const broken of [{}, { ...query, sig: undefined }, { ...query, exp: '1e12' }, { ...query, exp: '-5' }, { ...query, aud: 'everyone' }]) {
      expect(tokens.verifyMediaAccess(MEDIA, broken)).toBeUndefined()
    }
    expect(tokens.verifyMediaAccess(MEDIA, null as never)).toBeUndefined()
  })

  it('rejects a signature made with another app secret', () => {
    const { tokens } = setup()
    const { tokens: other } = setup({ appSecret: 'another-app-secret-with-enough-entropy-98765' })
    const query = parseQuery(other.signMediaAccess(MEDIA, 'contractor', 600))
    expect(tokens.verifyMediaAccess(MEDIA, query)).toBeUndefined()
  })

  it('caps the lifetime at seven days and refuses to sign without a media id or with an unknown audience', () => {
    const { tokens } = setup()
    const query = parseQuery(tokens.signMediaAccess(MEDIA, 'staff', 10 * 365 * 24 * 3600))
    expect(Number(query['exp'])).toBe(Date.parse('2026-11-28T12:00:00.000Z') / 1000 + 7 * 24 * 3600)
    expect(() => tokens.signMediaAccess(asId<MediaId>(''), 'staff', 60)).toThrow()
    expect(() => tokens.signMediaAccess(MEDIA, 'everyone' as never, 60)).toThrow()
  })
})

describe('staff passcode', () => {
  it('accepts exactly the configured passcode', () => {
    const { tokens } = setup({ staffPasscode: 'Ampel-Gurke-42' })
    expect(tokens.checkStaffPasscode('Ampel-Gurke-42')).toBe(true)
    for (const wrong of ['ampel-gurke-42', 'Ampel-Gurke-4', 'Ampel-Gurke-421', '', ' Ampel-Gurke-42', 'x'.repeat(10_000), 42 as never]) {
      expect(tokens.checkStaffPasscode(wrong)).toBe(false)
    }
  })

  it('accepts nothing when no passcode is configured', () => {
    const { tokens } = setup({ staffPasscode: '' })
    expect(tokens.checkStaffPasscode('')).toBe(false)
    expect(tokens.checkStaffPasscode('anything')).toBe(false)
  })
})

describe('createTokenService', () => {
  it('refuses to start without an app secret', () => {
    expect(() => setup({ appSecret: '' })).toThrow(/APP_SECRET/)
    expect(() => setup({ appSecret: '   ' })).toThrow(/APP_SECRET/)
  })
})
