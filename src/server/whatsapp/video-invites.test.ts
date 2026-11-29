import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { asId, type CaseId, type GuestId, type ReservationId, type UnitId } from '@core/contracts'
import { openVideoInvites, type VideoInviteBinding } from './video-invites'

const key = randomBytes(32).toString('base64url')
const request = {
  outboxRef: 'fixture-outbox-1',
  caseId: asId<CaseId>('berlin-heating'),
  reservationId: asId<ReservationId>('booking-1'),
  guestId: asId<GuestId>('guest-1'),
  unitId: asId<UnitId>('flat-1'),
  phone: '+447700900042',
}
const yes = () => true
const session = { sessionId: 'camera-room', sessionToken: randomBytes(32).toString('base64url') }
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean()
})

function fixture(onDisk = false) {
  let time = Date.parse('2026-11-28T12:00:00Z')
  const now = () => time
  const path = onDisk ? join(mkdtempSync(join(tmpdir(), 'arbio-wa-video-')), 'video.sqlite') : ':memory:'
  if (onDisk) cleanups.push(() => rmSync(join(path, '..'), { recursive: true, force: true }))
  function connect(secret = key) {
    const db = openVideoInvites(path, secret, now)
    cleanups.push(() => db.close())
    return db
  }
  return {
    db: connect(),
    connect,
    path,
    now,
    advance: (ms: number) => {
      time += ms
    },
  }
}

describe('guest WhatsApp camera invitations', () => {
  it('returns the same unexpired capability on a delivery retry, bound to the original room, stay and handset', () => {
    const h = fixture(),
      token = h.db.issue(request)!
    expect(token).toMatch(/^[\w-]{43}$/)
    h.advance(10 * 60_000)
    expect(h.db.issue({ ...request, phone: request.phone.slice(1) })).toBe(token)
    for (const changed of [
      { phone: '+447700900043' },
      { unitId: asId<UnitId>('flat-2') },
      { caseId: asId<CaseId>('another-case') },
      { reservationId: asId<ReservationId>('another-booking') },
      { guestId: asId<GuestId>('another-guest') },
    ])
      expect(h.db.issue({ ...request, ...changed })).toBeUndefined()
    const bindings = h.db.inspect(token, yes)!
    expect(bindings).toMatchObject({
      caseId: request.caseId,
      reservationId: request.reservationId,
      guestId: request.guestId,
      unitId: request.unitId,
    })
    expect(h.db.matchesPhone(bindings, request.phone.slice(1))).toBe(true)
    expect(h.db.matchesPhone(bindings, '447700900043')).toBe(false)
    expect(h.db.inspect(token, () => false)).toBeUndefined()
    expect(h.db.inspect(randomBytes(32).toString('base64url'), yes)).toBeUndefined()
    h.advance(5 * 60_000)
    expect(h.db.inspect(token, yes)).toBeUndefined()
    expect(h.db.claim(token, randomUUID(), yes)).toEqual({ kind: 'denied' })
    expect(h.db.issue(request)).toBeUndefined()
  })

  it('rechecks the live binding even for the browser which already started the session', () => {
    const h = fixture(),
      token = h.db.issue(request)!,
      attempt = randomUUID()
    let currentPhone = '447700900043'
    const owns = (binding: VideoInviteBinding) => h.db.matchesPhone(binding, currentPhone)
    expect(h.db.claim(token, attempt, owns)).toEqual({ kind: 'denied' })
    currentPhone = request.phone
    expect(h.db.claim(token, attempt, owns).kind).toBe('start')
    expect(h.db.settle(token, attempt, session)).toBe(true)
    currentPhone = '447700900043'
    expect(h.db.claim(token, attempt, owns)).toEqual({ kind: 'denied' })
  })

  it('serializes two open database handles, competing invitations, and repeated browser clicks', () => {
    const h = fixture(true),
      second = h.connect(),
      firstAttempt = randomUUID(),
      otherAttempt = randomUUID()
    const token = h.db.issue(request)!
    const other = second.issue({ ...request, outboxRef: 'fixture-outbox-2' })!
    expect(other).not.toBe(token)
    expect(h.db.inspect(token, yes)!.phoneHash).not.toBe(second.inspect(other, yes)!.phoneHash)
    expect(second.issue(request)).toBe(token)
    expect(h.db.claim(token, firstAttempt, yes).kind).toBe('start')
    expect(second.claim(token, firstAttempt, yes)).toEqual({ kind: 'pending' })
    expect(second.claim(token, otherAttempt, yes)).toEqual({ kind: 'denied' })
    expect(second.claim(other, otherAttempt, yes)).toEqual({ kind: 'denied' })
    expect(second.settle(token, otherAttempt, session)).toBe(false)
    second.fail(token, otherAttempt)
    expect(h.db.settle(token, firstAttempt, session)).toBe(true)
    expect(second.settle(token, firstAttempt, session)).toBe(true)
    expect(second.settle(token, firstAttempt, { ...session, sessionToken: 'replacement' })).toBe(false)
    second.fail(token, firstAttempt)
    expect(second.claim(token, firstAttempt, yes)).toMatchObject({ kind: 'replay', session })
    expect(second.claim(token, otherAttempt, yes)).toEqual({ kind: 'denied' })
  })

  it('keeps a crash between provider creation and settlement from granting a second start', () => {
    const h = fixture(true),
      token = h.db.issue(request)!,
      attempt = randomUUID()
    const here = fileURLToPath(new URL('../../../', import.meta.url))
    const interrupted = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
      import {readFileSync,writeSync} from 'node:fs'
      import {openVideoInvites} from './src/server/whatsapp/video-invites.ts'
      const {path,key,at,token,attempt} = JSON.parse(readFileSync(0,'utf8'))
      const store = openVideoInvites(path,key,()=>at)
      writeSync(1,store.claim(token,attempt,()=>true).kind)
      process.kill(process.pid,'SIGKILL')
    `,
      ],
      {
        cwd: here,
        env: { PATH: process.env.PATH },
        encoding: 'utf8',
        timeout: 10_000,
        input: JSON.stringify({ path: h.path, key, at: h.now(), token, attempt }),
      },
    )
    expect(interrupted.stdout).toBe('start')
    expect(interrupted.signal).toBe('SIGKILL')
    const recovered = h.connect()
    expect(recovered.claim(token, attempt, yes)).toEqual({ kind: 'pending' })
    expect(recovered.claim(token, randomUUID(), yes)).toEqual({ kind: 'denied' })
    h.advance(15 * 60_000)
    expect(recovered.claim(token, attempt, yes)).toEqual({ kind: 'denied' })
    const newRequest = recovered.issue({ ...request, outboxRef: 'fresh-after-expiry' })!
    expect(recovered.claim(newRequest, randomUUID(), yes).kind).toBe('start')
  })

  it('recovers a settled response after a lost HTTP reply without storing the handset or either bearer in plaintext', () => {
    const h = fixture(true),
      token = h.db.issue(request)!,
      attempt = randomUUID()
    expect(h.db.claim(token, attempt, yes).kind).toBe('start')
    expect(h.db.settle(token, attempt, session)).toBe(true)
    for (const suffix of ['', '-wal', '-shm']) {
      const file = h.path + suffix
      if (!existsSync(file)) continue
      expect(statSync(file).mode & 0o077).toBe(0)
      const bytes = readFileSync(file)
      for (const value of [request.phone.slice(1), token, session.sessionToken, attempt])
        expect(bytes.includes(Buffer.from(value))).toBe(false)
    }
    h.db.close()
    const recovered = h.connect()
    expect(recovered.claim(token, attempt, yes)).toMatchObject({ kind: 'replay', session })
    expect(h.connect('another-fixture-secret').claim(token, attempt, yes)).toEqual({ kind: 'denied' })
    h.advance(15 * 60_000)
    expect(recovered.claim(token, attempt, yes)).toEqual({ kind: 'denied' })
    expect(recovered.settle(token, attempt, session)).toBe(false)
    expect(recovered.issue(request)).toBeUndefined()
    const saved = new DatabaseSync(h.path, { readOnly: true })
    try {
      expect(
        saved.prepare('SELECT * FROM video_invites WHERE outboxRef=?').get(request.outboxRef),
      ).toMatchObject({
        state: 'expired',
        caseId: '',
        unitId: '',
        reservationId: '',
        guestId: '',
        phoneHash: '',
        nonce: '',
        attempt: null,
        sessionId: null,
        sealedToken: null,
      })
    } finally {
      saved.close()
    }
  })

  it('retains only the original started tab for a long session, bounded across expiration and restart', () => {
    const h = fixture(true),
      token = h.db.issue(request)!,
      attempt = randomUUID()
    expect(h.db.claim(token, attempt, yes).kind).toBe('start')
    expect(h.db.settle(token, attempt, session)).toBe(true)
    const handoff = h.db.handoff(token, attempt, yes)
    expect(handoff).toMatchObject({ sessionId: session.sessionId, binding: { caseId: request.caseId } })
    h.advance(16 * 60_000)
    const reopened = h.connect()
    expect(reopened.claim(token, attempt, yes).kind).toBe('denied')
    expect(reopened.handoff(token, attempt, yes)).toEqual(handoff)
    expect(reopened.handoff(token, randomUUID(), yes)).toBeUndefined()
    expect(reopened.handoff(token, attempt, () => false)).toBeUndefined()
    h.advance(104 * 60_000)
    expect(reopened.handoff(token, attempt, yes)).toBeUndefined()
    expect(h.connect().handoff(token, attempt, yes)).toBeUndefined()
  })

  it('consumes a definitive failure without preventing a freshly requested invitation', () => {
    const h = fixture(),
      token = h.db.issue(request)!,
      attempt = randomUUID()
    expect(h.db.claim(token, attempt, yes).kind).toBe('start')
    h.db.fail(token, attempt)
    expect(h.db.claim(token, attempt, yes)).toEqual({ kind: 'denied' })
    expect(h.db.settle(token, attempt, session)).toBe(false)
    expect(h.db.issue(request)).toBeUndefined()
    const replacement = h.db.issue({ ...request, outboxRef: 'new-request' })!
    expect(h.db.claim(replacement, 'short', yes)).toEqual({ kind: 'denied' })
    expect(h.db.claim(replacement, randomUUID(), yes).kind).toBe('start')
  })
})
