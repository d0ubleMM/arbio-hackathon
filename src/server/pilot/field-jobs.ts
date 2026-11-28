import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Actor, EventEnvelope, NewEvent } from '../../core/contracts/events'
import { asId, type MessageId, type TicketId } from '../../core/contracts/ids'
import type { Directory, Contractor } from '../../core/contracts/reference'
import type { TicketState, WorldState } from '../../core/contracts/state'
import { requiresCompletionVideo } from '../../core/ticket-desk'
import { mainCaseFor } from './main-ownership'
import type { PilotStore } from './store'

export type FieldActor = Extract<Actor, { kind: 'staff' | 'contractor' }>
const system = 'pilot-operational'
const hash = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const revision = z.number().int().positive()
const time = z.iso.datetime({ precision: 3 })
const window = z.strictObject({ from: time, to: time }).refine((w) => w.from < w.to)
const attestation = { confirmedByTeam: z.literal(true).optional() }
const form = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('assign'), revision, contractorId: z.string().min(1).max(150) }),
  z.strictObject({ action: z.literal('accepted'), revision, ...attestation }),
  z.strictObject({ action: z.literal('scheduled'), revision, window, ...attestation }),
  z.strictObject({
    action: z.enum(['done', 'no_access', 'needs_part']),
    revision,
    ...attestation,
    note: z.string().trim().max(1200).optional(),
  }),
])
type Result = 'applied' | 'duplicate' | 'invalid' | 'conflict' | 'unavailable'
type Report = { externalId: string; receiptId: string } & (
  | { status: 'scheduled'; window: { from: string; to: string } }
  | { status: 'accepted' | 'done' | 'no_access' | 'needs_part' }
)
class JobChanged extends Error {}
class JobUnavailable extends Error {}

export function createFieldJobs(deps: {
  store: PilotStore
  directory: Pick<Directory, 'listContractors'> & Partial<Pick<Directory, 'getReservation'>>
  enabled: boolean
  candidates: (t: TicketState, ledger: EventEnvelope[]) => Contractor[]
  reportEvents: (t: TicketState, report: Report, w: WorldState) => NewEvent[]
}) {
  const { store } = deps
  function context(t: TicketState) {
    if (!deps.enabled || !t.externalId || t.mergedInto || ['closed', 'declined'].includes(t.status)) return
    const ledger = store.engine.eventsOfCase(t.caseIds[0])
    const bound = ledger.some(
      ({ actor, payload: p }) =>
        actor.kind === 'system' &&
        actor.component === system &&
        p.type === 'ticket.external_synced' &&
        p.ticketId === t.id &&
        p.operation === 'create' &&
        p.system === system &&
        p.externalId === t.externalId,
    )
    if (!bound) return
    const last = ledger.findLast(
      ({ payload: p }) =>
        (p.type === 'ticket.merged' && p.survivorTicketId === t.id) ||
        ('ticketId' in p &&
          p.ticketId === t.id &&
          p.type.startsWith('ticket.') &&
          p.type !== 'ticket.external_synced'),
    )
    if (!last) return
    const queue = !t.contractorId || t.contractorId === system + '-queue-' + t.team
    return { ledger, revision: last.seq, queue }
  }
  function view(t: TicketState, staff = false) {
    const info = context(t)
    if (!info) return
    const member =
      !info.queue &&
      deps.directory
        .listContractors({ team: t.team, buildingId: t.scope.buildingId })
        .find((c) => c.id === t.contractorId)
    const canAccept = ['open', 'dispatched'].includes(t.status)
    const canReport = ['accepted', 'scheduled', 'awaiting_follow_up'].includes(t.status)
    const recordedBy =
      staff &&
      info.ledger.findLast(
        (e) =>
          e.payload.type === 'contractor.message_received' &&
          e.payload.ticketId === t.id &&
          !!e.payload.quickReplyId,
      )?.actor
    return {
      status: t.status,
      revision: info.revision,
      team: t.team,
      assignee: member ? member.name : undefined,
      queue: info.queue,
      canAccept,
      canReport,
      ...(!staff && requiresCompletionVideo(t) && { requireCompletionVideo: true }),
      window: t.window,
      ...(staff && {
        candidates:
          info.queue && canAccept
            ? deps.candidates(t, info.ledger).map((c) => ({ id: c.id, name: c.name }))
            : [],
        latestReport: t.reports.at(-1)?.details.note,
        recordedBy: recordedBy && recordedBy.kind === 'staff' ? recordedBy : undefined,
      }),
    }
  }
  async function apply(
    ticketId: TicketId,
    actor: FieldActor,
    body: unknown,
    requestId: string | undefined,
    audience: string,
    authorize: (t: TicketState, w: WorldState) => boolean,
    receiptScope: (t: TicketState, w: WorldState) => boolean,
  ): Promise<Result> {
    const parsed = form.safeParse(body)
    if (!parsed.success || !z.uuid().safeParse(requestId).success) return 'invalid'
    const input = parsed.data
    const stamp = hash(actor, input)
    const key = 'field-job/' + hash(ticketId, actor, audience, requestId)
    // Validate again inside the same SQLite writer lock that records the job and guest updates.
    const allowed = (t: TicketState | undefined, w: WorldState): t is TicketState =>
      Boolean(
        t &&
        !t.caseIds.some((id) => mainCaseFor(w.cases[id])) &&
        authorize(t, w) &&
        (actor.kind === 'staff' ||
          (t.contractorId === actor.contractorId && t.contractorId !== system + '-queue-' + t.team)),
      )
    const current = store.engine.world()
    const held = current.tickets[ticketId]
    if (
      !deps.enabled ||
      !held ||
      held.caseIds.some((id) => mainCaseFor(current.cases[id])) ||
      !receiptScope(held, current)
    )
      return 'unavailable'
    let fresh = false
    try {
      // SQLite checks the prior command before invoking its builder. The same authenticated audience may
      // acknowledge its original update after closure. Only the current actionable scope may write.
      const saved = await store.transact((w) => {
        const t = w.tickets[ticketId]
        if (!allowed(t, w)) throw new JobUnavailable()
        if (actor.kind === 'contractor' && input.action === 'done' && requiresCompletionVideo(t)) throw new JobChanged()
        const info = context(t)
        if (!info) throw new JobUnavailable()
        if (info.revision !== input.revision) throw new JobChanged()
        const canAccept = ['open', 'dispatched'].includes(t.status)
        let events: NewEvent[]
        if (input.action === 'assign') {
          if (actor.kind !== 'staff') throw new JobUnavailable()
          if (!info.queue || !canAccept) throw new JobChanged()
          const member = deps.candidates(t, info.ledger).find((c) => c.id === input.contractorId)
          if (!member) throw new JobChanged()
          events = [
            {
              actor,
              payload: {
                type: 'ticket.dispatched',
                ticketId,
                contractorId: member.id,
                channelMessageId: t.externalId! + '/' + requestId,
              },
            },
          ]
        } else {
          if (actor.kind === 'staff' && !info.queue && !input.confirmedByTeam) throw new JobChanged()
          if (
            input.action === 'accepted'
              ? !canAccept
              : !['accepted', 'scheduled', 'awaiting_follow_up'].includes(t.status)
          )
            throw new JobChanged()
          if (input.action === 'scheduled') {
            if (Date.parse(input.window.from) <= store.clock.now().valueOf()) throw new JobChanged()
            if (t.needsAccess && t.scope.level !== 'building') {
              const booking = deps.directory.getReservation?.(w.cases[t.caseIds[0]].reservationId)
              if (
                !booking ||
                booking.unitId !== t.scope.unitId ||
                booking.status === 'cancelled' ||
                booking.status === 'checked_out' ||
                input.window.from < booking.checkIn ||
                input.window.to > booking.checkOut
              )
                throw new JobChanged()
            }
          }
          const identity = { externalId: t.externalId!, receiptId: requestId! }
          const report: Report =
            input.action === 'scheduled'
              ? { ...identity, status: input.action, window: input.window }
              : { ...identity, status: input.action }
          events = deps.reportEvents(t, report, w).map((e) => {
            if (!e.payload.type.startsWith('ticket.'))
              return { ...e, actor: { kind: 'system', component: system } }
            if (e.payload.type === 'ticket.scheduled')
              return { ...e, actor, payload: { ...e.payload, source: actor.kind } }
            if (e.payload.type === 'ticket.work_reported')
              return {
                ...e,
                actor,
                payload: {
                  ...e.payload,
                  sourceMessageId: asId<MessageId>('job-' + hash(system, t.externalId, requestId)),
                  details: 'note' in input && input.note ? { note: input.note } : {},
                },
              }
            return { ...e, actor }
          })
          if (!events.length) throw new JobChanged()
        }
        fresh = true
        const receipt: NewEvent = {
          actor,
          payload: {
            type: 'contractor.message_received',
            ticketId,
            contractorId: t.contractorId ?? asId(system + '-queue-' + t.team),
            messageId: asId<MessageId>('job-' + hash(system, t.externalId, requestId)),
            channelMessageId: requestId!,
            quickReplyId: stamp,
            text:
              ('confirmedByTeam' in input && input.confirmedByTeam ? 'Team confirmed: ' : '') + input.action,
            wasVoice: false,
            mediaIds: [],
          },
        }
        return [receipt, ...events]
      }, key)
      const first = saved[0]?.payload
      if (first?.type !== 'contractor.message_received' || first.quickReplyId !== stamp) return 'conflict'
      return fresh ? 'applied' : 'duplicate'
    } catch (e) {
      if (e instanceof JobUnavailable) return 'unavailable'
      if (e instanceof JobChanged) return 'conflict'
      throw e
    }
  }
  return { view, apply }
}
