import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { DEFAULT_PACK_DIR } from '../../../data/arbio/load'
import { fixtureVerifyHandset } from '../directory/verify-handset'
import { verifyCredentials } from '../verify-credentials'
import { createVonageVerification } from '../../adapters/vonage/verification'
import type { ReservationId } from '../../core/contracts/ids'
import type { VerificationService } from '../../core/contracts/ports'
import { createDirectory, normalizeE164 } from '../directory'
import { loadPilotReference } from './reference'

export interface PilotVerifyProvider {
  mode: 'vonage' | 'demo'
  /** Opaque fixture row selected for an explicitly configured test handset. Server-only. */
  testReservationId?: ReservationId
  verification: VerificationService
  recipient(reservationId: ReservationId): string | undefined
  /** Only the server-side, staff-authenticated simulated handset uses this function. */
  demoCodeFor?(providerRequestId: string): string | undefined
}

type Options = {
  origin: string
  shareOrigin?: string
  bind: string
  external: boolean
  env: Record<string, string | undefined>
  now?: () => Date
  fetch?: typeof fetch
}

const loopback = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const fiveMinutes = 5 * 60_000

function localHandset(recipient: PilotVerifyProvider['recipient'], now: () => Date): PilotVerifyProvider {
  const pending = new Map<string, { code: Buffer; expires: number; attempts: number }>()
  function forget(id: string) {
    pending.get(id)?.code.fill(0)
    pending.delete(id)
  }
  function prune() {
    const time = +now()
    for (const [id, entry] of pending) if (entry.expires <= time) forget(id)
  }
  return {
    mode: 'demo',
    recipient,
    demoCodeFor(id) {
      prune()
      return pending.get(id)?.code.toString('ascii')
    },
    verification: {
      async start() {
        prune()
        const requestId = randomUUID()
        const code = Buffer.from(String(randomInt(1_000_000)).padStart(6, '0'), 'ascii')
        pending.set(requestId, { code, expires: +now() + fiveMinutes, attempts: 0 })
        return { requestId }
      },
      async check({ requestId, code }) {
        const entry = pending.get(requestId)
        if (!entry) return { ok: false, reason: 'not_found' }
        if (entry.expires <= +now()) {
          forget(requestId)
          return { ok: false, reason: 'expired' }
        }
        if (/^[0-9]{6}$/.test(code) && timingSafeEqual(entry.code, Buffer.from(code, 'ascii'))) {
          forget(requestId)
          return { ok: true }
        }
        if (++entry.attempts >= 3) {
          forget(requestId)
          return { ok: false, reason: 'too_many_attempts' }
        }
        return { ok: false, reason: 'wrong_code' }
      },
      async cancel(id) {
        forget(id)
      },
    },
  }
}

/** SMS recipients are chosen by the host from its own booking directory. No delivery to sample numbers. */
export function createPilotVerifyProvider({
  env,
  origin,
  shareOrigin,
  bind,
  external,
  now = () => new Date(),
  fetch,
}: Options): PilotVerifyProvider | undefined {
  const pack = env.ARBIO_PACK_DIR?.trim()
  const testPhone = env.PILOT_VERIFY_TEST_PHONE?.trim()
  const configuredBooking = env.PILOT_VERIFY_TEST_RESERVATION?.trim()
  // A test handset can verify a demonstration, never authorize entry on an external work order.
  if (external && (testPhone || configuredBooking)) return
  const auth = verifyCredentials(env)
  const intendedLive = Boolean(
    testPhone ||
    configuredBooking ||
    env.VONAGE_API_KEY ||
    env.VONAGE_API_SECRET ||
    env.VONAGE_APPLICATION_ID ||
    env.VONAGE_PRIVATE_KEY_PATH,
  )
  const allowDemo = !external && loopback.has(bind) && loopback.has(new URL(origin).hostname) &&
    (!shareOrigin || loopback.has(new URL(shareOrigin).hostname))

  if (!auth && (!allowDemo || intendedLive)) return
  const bundled = !pack || realpathSync(pack) === realpathSync(DEFAULT_PACK_DIR)
  const { reference } = loadPilotReference(pack)
  const directory = createDirectory(reference)
  const stay = (id: ReservationId) => {
    const booking = directory.getReservation(id)
    return booking && booking.status !== 'cancelled' && booking.status !== 'checked_out' ? booking : undefined
  }
  let recipient: PilotVerifyProvider['recipient']
  let testReservationId: ReservationId | undefined
  if (testPhone || configuredBooking) {
    if (!auth || !bundled) return
    const binding = fixtureVerifyHandset(directory, testPhone, configuredBooking, now, reference.guests)
    if (!binding) return
    testReservationId = binding.reservationId
    recipient = binding.recipient
  } else if (auth && external && !bundled) {
    // Copying Arbio's sample into a configured directory must not make its fixture numbers deliverable.
    const sampleNumbers = new Set(
      loadPilotReference().reference.guests.map((g) => g.phoneE164 && normalizeE164(g.phoneE164)),
    )
    recipient = (id) => {
      const booking = stay(id)
      const raw = booking && directory.getGuest(booking.guestId)?.phoneE164
      const phone = raw && normalizeE164(raw)
      return phone && !sampleNumbers.has(phone) ? phone : undefined
    }
  } else if (allowDemo && !intendedLive) {
    return localHandset((id) => (stay(id) ? 'demo:' + id : undefined), now)
  } else return

  // Verify v2 accepts application JWT or Basic authentication; the shared client handles both.
  // https://developer.vonage.com/en/api/verify.v2
  if (!auth) return
  const service = createVonageVerification(
    auth,
    { logger: { info() {}, warn() {}, error() {} }, fetch },
    { now },
  )
  const verification: VerificationService = {
    ...service,
    async start(input) {
      const to = normalizeE164(input.toE164)
      if (
        !to ||
        input.channel !== 'sms' ||
        !directory.listReservations().some((r) => recipient(r.id) === to)
      ) {
        throw new Error('Verification recipient unavailable')
      }
      return service.start({ ...input, toE164: to })
    },
  }
  return { mode: 'vonage', verification, recipient, ...(testReservationId ? { testReservationId } : {}) }
}
