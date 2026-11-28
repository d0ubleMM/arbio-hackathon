import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { openGuestLinks } from './guest-links'
import { createTokenService } from './tokens'
import { CHECK_OUT, RESERVATION, fakeDirectory, testClock, testReference } from './test-support'

it('preserves scoped guest links across process restarts and rejects rotated keys and cancelled stays', () => {
  const dir = mkdtempSync(join(tmpdir(), 'arbio-stay-link-')),
    path = join(dir, 'links.sqlite')
  const ref = testReference(),
    directory = fakeDirectory(ref),
    clock = testClock()
  function open(secret: string) {
    const guestLinks = openGuestLinks(path, secret)
    const tokens = createTokenService({ appSecret: secret, staffPasscode: 'worker-test', directory, clock, guestLinks })
    return { guestLinks, tokens }
  }
  let session = open('first-signing-secret')
  try {
    const token = session.tokens.issueGuestToken(RESERVATION).token
    session.guestLinks.close()
    session = open('first-signing-secret')
    expect(session.tokens.verifyGuestToken(token)?.reservationId).toBe(RESERVATION)
    expect(session.tokens.issueGuestToken(RESERVATION).token).toBe(token)
    session.guestLinks.close()
    session = open('rotated-signing-secret')
    expect(session.tokens.verifyGuestToken(token)).toBeUndefined()
    const replacement = session.tokens.issueGuestToken(RESERVATION).token
    expect(replacement).not.toBe(token)
    const stay = ref.reservations.find((r) => r.id === RESERVATION)!
    stay.status = 'cancelled'
    expect(session.tokens.verifyGuestToken(replacement)).toBeUndefined()
    stay.status = 'in_house'
    expect(session.tokens.verifyGuestToken(replacement)).toBeUndefined()
    const oldGuest = session.tokens.issueGuestToken(RESERVATION).token
    stay.guestId = ref.reservations.find((r) => r.guestId !== stay.guestId)!.guestId
    expect(session.tokens.verifyGuestToken(oldGuest)).toBeUndefined()
    const valid = session.tokens.issueGuestToken(RESERVATION).token
    expect(valid).not.toBe(oldGuest)
    clock.set(new Date(Date.parse(CHECK_OUT) + 86_400_000).toISOString())
    expect(session.tokens.verifyGuestToken(valid)).toBeUndefined()
  } finally {
    session.guestLinks.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
