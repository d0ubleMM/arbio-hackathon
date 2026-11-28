import { createHash, randomUUID } from 'node:crypto'
import type { NewEvent, EventEnvelope } from '../../core/contracts/events'
import type { CaseId, TicketId, IsoTime } from '../../core/contracts/ids'
import { isoTime } from '../../core/contracts/ids'
import type { Directory, Reservation } from '../../core/contracts/reference'
import type { VerificationService } from '../../core/contracts/ports'
import type { TimeWindow } from '../../core/contracts/common'
import type { WorldState } from '../../core/contracts/state'
import type { PilotStore } from './store'

export interface EntryConsentProvider {
  mode: 'vonage' | 'demo'
  verification: VerificationService
  /** Optional server-side recipient policy, e.g. restrict the sample pack to a dedicated test booking. */
  recipient?: (reservation: Reservation) => string | undefined
  /** Local simulator only. The authorized operator view acts as a separate test handset. */
  demoCodeFor?: (requestId: string) => string | undefined
}

export interface EntryConsentView {
  mode: 'vonage' | 'demo' | 'disabled'
  status: 'required' | 'granted' | 'demo_granted' | 'unavailable'
  verifiedByVonage?: true
  visitId: string
  window: TimeWindow
}

export class EntryConsentError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 429 | 503,
    readonly code: string,
  ) {
    super(code)
  }
}

interface GuestIntent {
  caseId: CaseId
  ticketId: TicketId
  visitId: string
  token: string
}
interface Pending {
  generation: string
  binding: string
  contact: string
  providerId: string
  expires: number
  attempts: number
  checking: boolean
}
const actor = { kind: 'system', component: 'pilot-entry-consent' } as const
const ttl = 4 * 60_000
const hour = 60 * 60_000
const requested = 'pilot.entry.challenge_requested'
const bound = 'pilot.entry.delivery_bound'
const digest = (...values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const consentKey = (ticketId: TicketId) => 'pilot.entry.consent.' + digest(ticketId)

function serviceFact(caseId: CaseId, key: string, value: string[], at: IsoTime): NewEvent {
  return {
    actor,
    payload: {
      type: 'facts.asserted',
      caseId,
      source: 'guest_answer',
      assertions: [{ key, value, provenance: 'system', at }],
    },
  }
}

function readFact(event: EventEnvelope, key: string) {
  if (
    event.actor.kind !== 'system' ||
    event.actor.component !== actor.component ||
    event.payload.type !== 'facts.asserted' ||
    event.payload.source !== 'guest_answer'
  )
    return
  const value = event.payload.assertions.find((f) => f.key === key && f.provenance === 'system')?.value
  return Array.isArray(value) ? value : undefined
}

function visitEvents(ledger: EventEnvelope[], ticketId: TicketId, window: TimeWindow) {
  let scheduled: string | undefined
  let change: string | undefined
  let external: 'pilot-simulated' | 'pilot-external' | 'pilot-operational' | undefined
  for (const e of ledger) {
    const p = e.payload
    if (
      p.type === 'case.resolved' ||
      p.type === 'case.reopened' ||
      (p.type === 'ticket.merged' &&
        (p.survivorTicketId === ticketId || p.mergedTicketIds.includes(ticketId)))
    ) {
      scheduled = undefined
    }
    if (!('ticketId' in p) || p.ticketId !== ticketId) continue
    if (p.type === 'ticket.external_synced' && p.operation === 'create') {
      external = e.actor.kind === 'system' && e.actor.component === p.system &&
        (p.system === 'pilot-external' || p.system === 'pilot-operational' || p.system === 'pilot-simulated') ? p.system : undefined
      change = e.id
    }
    if (p.type === 'ticket.scheduled') {
      scheduled =
        p.source !== 'agent' && p.window.from === window.from && p.window.to === window.to ? e.id : undefined
    }
    if (p.type === 'ticket.updated') {
      if (p.changes.window !== undefined) scheduled = undefined
      if (p.changes.scope || p.changes.brief) change = e.id
    }
    if (p.type === 'ticket.accepted') change = e.id
    if (
      p.type === 'ticket.reopened' ||
      p.type === 'ticket.closed' ||
      p.type === 'ticket.declined' ||
      p.type === 'ticket.dispatch_requested' ||
      p.type === 'ticket.dispatch_failed' ||
      p.type === 'ticket.work_reported'
    ) {
      scheduled = undefined
    }
  }
  if (scheduled && external) return { scheduled, change: change ?? '', external }
}

export function createPilotEntryConsent({
  store,
  directory,
  provider,
}: {
  store: PilotStore
  directory: Pick<Directory, 'getReservation' | 'getGuest'>
  provider?: EntryConsentProvider
}) {
  // Provider request IDs stay only in memory. Restarting invalidates in-flight challenges. An existing
  // provider request remains bound once in SQLite, even if the provider returns that ID again.
  const pending = new Map<string, Pending>()
  const now = () => store.clock.now().valueOf()
  function phone(r: Reservation) {
    const value = provider?.recipient ? provider.recipient(r) : directory.getGuest(r.guestId)?.phoneE164
    if (provider?.mode === 'demo' && provider.recipient && value && value.length <= 200) return value
    return value && /^\+[1-9]\d{6,14}$/.test(value) ? value : undefined
  }
  function visit(world: WorldState, caseId: CaseId, ticketId: TicketId) {
    const c = world.cases[caseId],
      t = world.tickets[ticketId]
    if (
      !c ||
      c.status === 'resolved' ||
      !t ||
      !c.ticketIds.includes(ticketId) ||
      t.caseIds.length !== 1 ||
      t.caseIds[0] !== caseId ||
      !t.needsAccess ||
      !t.externalId ||
      t.status !== 'scheduled' ||
      !t.window ||
      t.scope.level === 'building' ||
      t.scope.unitId !== c.unitId ||
      t.scope.buildingId !== c.buildingId ||
      (t.scope.level === 'reservation' && t.scope.reservationId !== c.reservationId) ||
      !['cleaning', 'maintenance', 'local_ops'].includes(t.team)
    )
      return
    const r = directory.getReservation(c.reservationId)
    const from = Date.parse(t.window.from),
      to = Date.parse(t.window.to)
    if (
      !r ||
      r.unitId !== c.unitId ||
      r.status === 'cancelled' ||
      r.status === 'checked_out' ||
      !(from < to && to > now() && Date.parse(r.checkIn) <= from && to <= Date.parse(r.checkOut))
    )
      return
    const ledger = store.engine.eventsOfCase(caseId)
    const incarnation = visitEvents(ledger, ticketId, t.window)
    if (!incarnation) return
    const id = digest(
      caseId,
      c.reservationId,
      r.guestId,
      ticketId,
      t.externalId,
      t.contractorId ?? '',
      t.team,
      incarnation.external,
      incarnation.scheduled,
      incarnation.change,
      t.window.from,
      t.window.to,
    )
    const flag = ledger.findLast((e) => readFact(e, consentKey(ticketId))?.[0] === id)
    const receipt = flag && readFact(flag, consentKey(ticketId))
    const decision = receipt?.[1]
    const recipient = phone(r)
    let status: EntryConsentView['status'] = provider && recipient ? 'required' : 'unavailable'
    if (decision === 'granted' && provider?.mode === 'vonage' && incarnation.external !== 'pilot-simulated')
      status = 'granted'
    const verifiedByVonage = receipt?.[2] === 'vonage'
    if (decision === 'demo_granted' && (provider?.mode === 'demo' || (provider?.mode === 'vonage' && verifiedByVonage))) {
      status = 'demo_granted'
    }
    const view: EntryConsentView = {
      mode: provider?.mode ?? 'disabled',
      status,
      ...(verifiedByVonage && (status === 'granted' || status === 'demo_granted') && { verifiedByVonage: true }),
      visitId: id,
      window: { ...t.window },
    }
    return {
      view,
      reservation: r,
      recipient,
      language: c.language,
      ledger,
      simulated: incarnation.external === 'pilot-simulated',
    }
  }
  function authorize(world: WorldState, input: GuestIntent) {
    const grant = store.tokens.verifyGuestToken(input.token)
    if (!grant) throw new EntryConsentError(401, 'invalid_link')
    const c = world.cases[input.caseId]
    if (!store.guestCanAccessCase(c,grant.reservationId)) throw new EntryConsentError(404, 'case_unavailable')
    const v = visit(world, input.caseId, input.ticketId)
    if (!v || v.view.visitId !== input.visitId) throw new EntryConsentError(409, 'visit_changed')
    return v
  }
  function binding(input: GuestIntent) {
    return digest(input.token, input.caseId, input.ticketId, input.visitId)
  }
  function sweep() {
    for (const [id, p] of pending) if (p.expires <= now()) pending.delete(id)
  }
  function stillPending(ledger: EventEnvelope[], ticketId: TicketId, visitId: string, generation: string) {
    const entry = ledger.findLast(
      (e) => readFact(e, requested)?.[0] === visitId || readFact(e, consentKey(ticketId))?.[0] === visitId,
    )
    return !!entry && readFact(entry, requested)?.[1] === generation
  }

  return {
    view(caseId: CaseId, ticketId: TicketId) {
      return visit(store.engine.world(), caseId, ticketId)?.view
    },
    /** Call only from the authenticated operator interface. No live provider exposes this capability. */
    demoCodeForStaff(caseId: CaseId, ticketId: TicketId) {
      if (provider?.mode !== 'demo' || !provider.demoCodeFor) return
      sweep()
      const v = visit(store.engine.world(), caseId, ticketId)
      if (!v || v.view.status !== 'required' || !v.recipient) return
      for (const p of pending.values()) {
        if (
          p.attempts >= 3 ||
          p.contact !== digest(v.recipient) ||
          !stillPending(v.ledger, ticketId, v.view.visitId, p.generation)
        )
          continue
        const code = provider.demoCodeFor(p.providerId)
        if (code && /^\d{6}$/.test(code)) return code
      }
    },
    async start(input: GuestIntent) {
      sweep()
      const first = authorize(store.engine.world(), input)
      if (!provider || !first.recipient) throw new EntryConsentError(503, 'verification_unavailable')
      if (first.view.status !== 'required') throw new EntryConsentError(409, 'already_decided')
      const session = binding(input)
      for (const [id, p] of pending) {
        if (
          p.binding === session &&
          p.contact === digest(first.recipient) &&
          stillPending(first.ledger, input.ticketId, input.visitId, p.generation)
        ) {
          if (p.attempts >= 3) throw new EntryConsentError(429, 'attempts_exhausted')
          return { challengeId: id, expiresAt: isoTime(new Date(p.expires)) }
        }
      }
      const generation = randomUUID()
      const recipient = first.recipient
      const [issued] = await store.transact((world) => {
        const v = authorize(world, input)
        if (v.view.status !== 'required' || v.recipient !== recipient)
          throw new EntryConsentError(409, 'visit_changed')
        // Rate limits survive restarts and also cover several reservations using the same registered number.
        let recent = 0
        for (const c of Object.values(world.cases)) {
          const r = directory.getReservation(c.reservationId)
          if (!r || (r.guestId !== v.reservation.guestId && phone(r) !== recipient)) continue
          for (const e of store.engine.eventsOfCase(c.id)) {
            if (!readFact(e, requested)) continue
            const age = now() - Date.parse(e.at)
            if (age < ttl) throw new EntryConsentError(429, 'resend_limited')
            if (age < hour) recent++
          }
        }
        if (recent >= 3) throw new EntryConsentError(429, 'resend_limited')
        return [serviceFact(input.caseId, requested, [input.visitId, generation], isoTime(store.clock.now()))]
      })

      let providerId: string
      try {
        const started = await provider.verification.start({
          toE164: recipient,
          channel: 'sms',
          locale: first.language,
          brand: 'Arbio',
        })
        providerId = started.requestId
        if (!providerId || providerId.length > 256) throw new Error()
      } catch {
        throw new EntryConsentError(503, 'delivery_unavailable')
      }

      const [claim] = await store.transact(
        () => [serviceFact(input.caseId, bound, [generation], isoTime(store.clock.now()))],
        'pilot.entry.provider/' + digest(provider.mode, providerId),
      )
      if (!claim || readFact(claim, bound)?.[0] !== generation)
        throw new EntryConsentError(429, 'resend_limited')
      const checked = authorize(store.engine.world(), input)
      if (
        checked.recipient !== recipient ||
        !stillPending(checked.ledger, input.ticketId, input.visitId, generation)
      ) {
        throw new EntryConsentError(409, 'visit_changed')
      }
      const expires = Math.min(Date.parse(checked.view.window.to), Date.parse(issued.at) + ttl)
      if (expires <= now()) throw new EntryConsentError(410, 'challenge_expired')
      const challengeId = randomUUID()
      pending.set(challengeId, {
        generation,
        binding: session,
        contact: digest(recipient),
        providerId,
        expires,
        attempts: 0,
        checking: false,
      })
      return { challengeId, expiresAt: isoTime(new Date(expires)) }
    },

    async confirm(input: GuestIntent & { challengeId: string; code: string }) {
      const first = authorize(store.engine.world(), input)
      const p = pending.get(input.challengeId)
      if (!p || p.binding !== binding(input) || !first.recipient || p.contact !== digest(first.recipient))
        throw new EntryConsentError(403, 'invalid_challenge')
      if (!provider || p.expires <= now()) {
        pending.delete(input.challengeId)
        throw new EntryConsentError(410, 'challenge_expired')
      }
      if (!stillPending(first.ledger, input.ticketId, input.visitId, p.generation))
        throw new EntryConsentError(409, 'visit_changed')
      if (p.checking) throw new EntryConsentError(409, 'verification_in_progress')
      if (p.attempts >= 3) throw new EntryConsentError(429, 'attempts_exhausted')
      if (!/^\d{6}$/.test(input.code)) throw new EntryConsentError(400, 'invalid_code')
      p.checking = true
      p.attempts++
      try {
        const result = await provider.verification
          .check({ requestId: p.providerId, code: input.code })
          .catch(() => {
            throw new EntryConsentError(503, 'verification_unavailable')
          })
        if (!result.ok) {
          if (result.reason === 'expired' || result.reason === 'not_found') {
            pending.delete(input.challengeId)
            throw new EntryConsentError(410, 'challenge_expired')
          }
          if (result.reason === 'too_many_attempts' || p.attempts >= 3) {
            p.attempts = 3
            throw new EntryConsentError(429, 'attempts_exhausted')
          }
          throw new EntryConsentError(403, 'wrong_code')
        }
        pending.delete(input.challengeId)
        await store.transact((world) => {
          const v = authorize(world, input)
          if (
            p.expires <= now() ||
            !v.recipient ||
            p.contact !== digest(v.recipient) ||
            !stillPending(v.ledger, input.ticketId, input.visitId, p.generation)
          )
            throw new EntryConsentError(409, 'visit_changed')
          const decision = provider.mode === 'vonage' && !v.simulated ? 'granted' : 'demo_granted'
          return [
            serviceFact(
              input.caseId,
              consentKey(input.ticketId),
              [input.visitId, decision, provider.mode],
              isoTime(store.clock.now()),
            ),
          ]
        })
        return authorize(store.engine.world(), input).view
      } finally {
        p.checking = false
      }
    },

    async revoke(input: GuestIntent) {
      await store.transact((world) => {
        const v = authorize(world, input)
        if (!v.ledger.some((e) => readFact(e, requested)?.[0] === input.visitId)) return []
        const last = v.ledger.findLast(
          (e) =>
            readFact(e, consentKey(input.ticketId))?.[0] === input.visitId ||
            readFact(e, requested)?.[0] === input.visitId,
        )
        if (last && readFact(last, consentKey(input.ticketId))?.[1] === 'revoked') return []
        return [
          serviceFact(
            input.caseId,
            consentKey(input.ticketId),
            [input.visitId, 'revoked'],
            isoTime(store.clock.now()),
          ),
        ]
      })
      return authorize(store.engine.world(), input).view
    },
  }
}
