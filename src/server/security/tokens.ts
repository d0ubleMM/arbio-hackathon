import type { openGuestLinks } from './guest-links'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { isoTime } from '@core/contracts'
import type { Clock, Directory, GuestAccess, IsoTime, MediaAudience, MediaId, ReservationId, StaffId, TokenService } from '@core/contracts'

/**
 * Guest link tokens, staff sessions and signed media links.
 *
 * Guest tokens and session ids are 32 random bytes. They are looked up by their SHA-256 hash, so a presented
 * value is never compared with a stored one character by character. Guest links can use the durable per-stay index.
 * Staff sessions expire on restart.
 *
 * A guest link is valid until 24 hours after check-out as the directory knows it at the moment of the check,
 * so it follows a stay that was extended or shortened after the link was issued.
 */

const TOKEN_BYTES = 32
/** 32 bytes in base64url without padding. Also the shape of a media signature. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/
const GUEST_GRACE_MS = 24 * 60 * 60 * 1000
const STAFF_SESSION_MS = 8 * 60 * 60 * 1000
const MAX_STAFF_SESSIONS = 5000
const MAX_MEDIA_TTL_SECONDS = 7 * 24 * 60 * 60
const MAX_PASSCODE_LENGTH = 512
const UNIX_SECONDS = /^[1-9]\d{0,11}$/

const AUDIENCES: Record<MediaAudience, true> = { guest: true, staff: true, contractor: true, provider: true }
const isAudience = (value: unknown): value is MediaAudience => typeof value === 'string' && Object.hasOwn(AUDIENCES, value)

interface GuestRecord {
  guestId: string
  reservationId: ReservationId
  hash: string
  /** Kept only to hand out the same link again; verification goes through the hash. */
  token: string
}

interface StaffRecord {
  staffId: StaffId
  expiresAtMs: number
}

const newToken = (): string => randomBytes(TOKEN_BYTES).toString('base64url')
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')
const toIso = (ms: number): IsoTime => isoTime(new Date(ms))

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  // The length of a signature or digest is public; only the content must not leak through timing.
  return left.length === right.length && timingSafeEqual(left, right)
}

export function createTokenService(options: { appSecret: string; staffPasscode: string; clock: Clock; directory: Directory; guestLinks?: ReturnType<typeof openGuestLinks> }): TokenService {
  const { clock, directory } = options
  if (typeof options.appSecret !== 'string' || options.appSecret.trim() === '') {
    throw new Error('The app secret is empty. Set APP_SECRET to a random value (openssl rand -hex 32).')
  }
  // Separate keys per purpose, so that a signature made for one purpose is worthless for another.
  const mediaKey = createHmac('sha256', options.appSecret).update('media-access:v1').digest()
  const passcodeKey = randomBytes(TOKEN_BYTES)
  const passcodeDigest = (passcode: string): Buffer => createHmac('sha256', passcodeKey).update(passcode).digest()
  const configuredPasscode = typeof options.staffPasscode === 'string' ? options.staffPasscode : ''
  const configuredDigest = passcodeDigest(configuredPasscode)

  const guestByHash = new Map<string, GuestRecord>()
  const guestByReservation = new Map<ReservationId, GuestRecord>()
  const staffByHash = new Map<string, StaffRecord>()

  const nowMs = (): number => clock.now().getTime()

  /** undefined if the reservation is unknown or has no readable check-out. */
  function guestExpiryMs(reservationId: ReservationId): number | undefined {
    const reservation = directory.getReservation(reservationId)
    const checkOutMs = reservation === undefined || reservation.status === 'cancelled' ? Number.NaN : Date.parse(reservation.checkOut)
    return Number.isNaN(checkOutMs) ? undefined : checkOutMs + GUEST_GRACE_MS
  }

  function forgetGuest(record: GuestRecord): void {
    options.guestLinks?.forget(record.hash)
    guestByHash.delete(record.hash)
    if (guestByReservation.get(record.reservationId)?.hash === record.hash) guestByReservation.delete(record.reservationId)
  }

  /** Drops expired sessions and, if the store is still full, the oldest ones. */
  function makeRoomForSession(now: number): void {
    if (staffByHash.size < MAX_STAFF_SESSIONS) return
    for (const [hash, record] of staffByHash) {
      if (record.expiresAtMs <= now) staffByHash.delete(hash)
    }
    for (const hash of staffByHash.keys()) {
      if (staffByHash.size < MAX_STAFF_SESSIONS) break
      staffByHash.delete(hash)
    }
  }

  function mediaSignature(mediaId: string, audience: MediaAudience, expires: string): string {
    // The free-form field comes last, so the three parts cannot be shifted into each other.
    return createHmac('sha256', mediaKey).update(`${expires}\n${audience}\n${mediaId}`).digest('base64url')
  }

  return {
    issueGuestToken(reservationId: ReservationId): { token: string; expiresAt: IsoTime } {
      const booking = directory.getReservation(reservationId)
      if (!booking) throw new Error('Cannot issue a guest token: the reservation is unknown.')
      const expiresAtMs = guestExpiryMs(reservationId)
      if (expiresAtMs === undefined) throw new Error('Cannot issue a guest token: the reservation has no valid check-out time.')
      const now = nowMs()
      const current = guestByReservation.get(reservationId)
      if (current !== undefined && current.guestId===booking.guestId && expiresAtMs > now) return { token: current.token, expiresAt: toIso(expiresAtMs) }
      if (current !== undefined) forgetGuest(current)
      const token = expiresAtMs > now && options.guestLinks ? options.guestLinks.issue(reservationId,booking.guestId) : newToken()
      // A token for a stay that is long over is returned but never stored, so it cannot be used.
      if (expiresAtMs > now) {
        const record: GuestRecord = { reservationId, guestId:booking.guestId, hash: sha256(token), token }
        guestByHash.set(record.hash, record)
        guestByReservation.set(reservationId, record)
      }
      return { token, expiresAt: toIso(expiresAtMs) }
    },

    verifyGuestToken(token: string): GuestAccess | undefined {
      if (typeof token !== 'string' || !TOKEN_SHAPE.test(token)) return undefined
      const hash = sha256(token)
      const persisted = options.guestLinks?.find(hash)
      const record = options.guestLinks ? (persisted ? {...persisted,token,hash} : undefined) : guestByHash.get(hash)
      if (record === undefined) return undefined
      const expiresAtMs = guestExpiryMs(record.reservationId)
      if (expiresAtMs === undefined || expiresAtMs <= nowMs() || directory.getReservation(record.reservationId)?.guestId !== record.guestId) {
        forgetGuest(record)
        return undefined
      }
      return { reservationId: record.reservationId, expiresAt: toIso(expiresAtMs) }
    },

    issueStaffSession(staffId: StaffId): { sessionId: string; expiresAt: IsoTime } {
      const now = nowMs()
      makeRoomForSession(now)
      const sessionId = newToken()
      const expiresAtMs = now + STAFF_SESSION_MS
      staffByHash.set(sha256(sessionId), { staffId, expiresAtMs })
      return { sessionId, expiresAt: toIso(expiresAtMs) }
    },

    verifyStaffSession(sessionId: string): { staffId: StaffId; sessionRef: string } | undefined {
      if (typeof sessionId !== 'string' || !TOKEN_SHAPE.test(sessionId)) return undefined
      const hash = sha256(sessionId)
      const record = staffByHash.get(hash)
      if (record === undefined) return undefined
      if (record.expiresAtMs <= nowMs()) {
        staffByHash.delete(hash)
        return undefined
      }
      // The 64-character reference is outside the shape accepted as a session cookie.
      return { staffId: record.staffId, sessionRef: hash }
    },

    hasActiveStaffSession(ref: string): boolean {
      const record = staffByHash.get(ref)
      if (!record) return false
      if (record.expiresAtMs > nowMs()) return true
      staffByHash.delete(ref)
      return false
    },

    revokeStaffSession(sessionId: string): void {
      if (typeof sessionId === 'string' && TOKEN_SHAPE.test(sessionId)) staffByHash.delete(sha256(sessionId))
    },

    signMediaAccess(mediaId: MediaId, audience: MediaAudience, ttlSeconds: number): string {
      if (typeof mediaId !== 'string' || mediaId === '') throw new Error('Cannot sign media access without a media id.')
      if (!isAudience(audience)) throw new Error('Cannot sign media access for an unknown audience.')
      const ttl = Number.isFinite(ttlSeconds) ? Math.min(Math.max(Math.floor(ttlSeconds), 1), MAX_MEDIA_TTL_SECONDS) : 1
      const expires = String(Math.floor(nowMs() / 1000) + ttl)
      return `exp=${expires}&aud=${audience}&sig=${mediaSignature(mediaId, audience, expires)}`
    },

    verifyMediaAccess(mediaId: MediaId, query: Record<string, string | undefined>): { audience: MediaAudience } | undefined {
      if (typeof mediaId !== 'string' || mediaId === '' || typeof query !== 'object' || query === null) return undefined
      const { exp, aud, sig } = query
      if (typeof exp !== 'string' || !UNIX_SECONDS.test(exp)) return undefined
      if (!isAudience(aud)) return undefined
      if (typeof sig !== 'string' || !TOKEN_SHAPE.test(sig)) return undefined
      // The signature covers the query values exactly as presented; any change to one of them breaks it.
      if (!constantTimeEqual(mediaSignature(mediaId, aud, exp), sig)) return undefined
      if (Number(exp) * 1000 <= nowMs()) return undefined
      return { audience: aud }
    },

    checkStaffPasscode(passcode: string): boolean {
      if (configuredPasscode === '') return false
      if (typeof passcode !== 'string' || passcode === '' || passcode.length > MAX_PASSCODE_LENGTH) return false
      // Comparing keyed digests hides the length of the configured passcode as well as its content.
      return timingSafeEqual(passcodeDigest(passcode), configuredDigest)
    },
  }
}
