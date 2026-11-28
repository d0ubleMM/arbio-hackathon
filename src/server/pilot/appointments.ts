import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { TimeWindow } from '../../core/contracts/common'
import type { EventEnvelope, NewEvent } from '../../core/contracts/events'
import { isoTime, type CaseId, type TicketId } from '../../core/contracts/ids'
import type { Directory } from '../../core/contracts/reference'
import type { CaseState, TicketState, WorldState } from '../../core/contracts/state'
import { matchGuestAvailability } from './appointment-times'
import { visitTimeFormat } from './guest-progress'
import type { PilotStore } from './store'
import type { PilotTicketConnector } from './ticket-connector'

export class AppointmentConflict extends Error {}
const actor = { kind: 'system', component: 'pilot-appointments' } as const
const key = (ticketId: TicketId) => 'pilot.appointment.' + ticketId
const digest = (...values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const iso = z.iso.datetime({ precision: 3 })
export const offeredWindows = z
  .array(z.strictObject({ from: iso, to: iso }).refine((w) => w.from < w.to))
  .min(2)
  .max(6)
  .refine((windows) => new Set(windows.map((w) => w.from)).size === windows.length)
const savedOffer = z.strictObject({
  offerId: z.string(),
  receiptId: z.string(),
  windows: offeredWindows,
  status: z.enum(['offered', 'booking', 'confirmed', 'alternatives_requested']),
  selectedSlotId: z.string().optional(),
  delivered: z.boolean(),
})
type Offer = z.infer<typeof savedOffer>
type JobDirectory = Partial<Pick<Directory, 'getBuilding' | 'getReservation'>>
type OfferState = { offer: Offer; event: EventEnvelope }

function currentOffer(t: TicketState, ledger: EventEnvelope[]): OfferState | undefined {
  if (t.status === 'closed' || t.status === 'done_unconfirmed' || t.status === 'declined') return
  for (let i = ledger.length - 1; i >= 0; i--) {
    const e = ledger[i],
      p = e.payload
    if (p.type === 'ticket.merged' && p.mergedTicketIds.includes(t.id)) return
    if (
      'ticketId' in p &&
      p.ticketId === t.id &&
      (p.type === 'ticket.scheduled' ||
        p.type === 'ticket.work_reported' ||
        p.type === 'ticket.reopened' ||
        p.type === 'ticket.closed' ||
        (p.type === 'ticket.updated' && (p.changes.window !== undefined || p.changes.scope)))
    )
      return
    if (e.actor.kind !== 'system' || e.actor.component !== actor.component || p.type !== 'facts.asserted')
      continue
    const raw = p.assertions.find((a) => a.key === key(t.id))?.value
    if (typeof raw !== 'string') continue
    try {
      const parsed = savedOffer.safeParse(JSON.parse(raw))
      if (parsed.success) return { offer: parsed.data, event: e }
    } catch {
      return
    }
  }
}

export function createPilotAppointments(
  store: PilotStore,
  directory: JobDirectory,
  mode: 'external' | 'simulated' | 'operational',
  connector?: PilotTicketConnector,
) {
  const now = () => store.clock.now()
  const zone = (c: CaseState) => directory.getBuilding?.(c.buildingId)?.timezone ?? 'UTC'
  const slotId = (o: Offer, index: number) => o.offerId + '.' + index

  function slotView(c: CaseState, offer: Offer) {
    const matching = matchGuestAvailability(c.transcript, offer.windows as TimeWindow[], zone(c))
    const reservation = directory.getReservation?.(c.reservationId)
    return offer.windows.map((w, i) => {
      const conflict =
        matching.conflict.includes(i) ||
        Date.parse(w.from) <= now().valueOf() ||
        Boolean(
          reservation &&
          (reservation.status === 'cancelled' ||
            reservation.status === 'checked_out' ||
            w.from < reservation.checkIn ||
            w.to > reservation.checkOut),
        )
      return { ...w, id: slotId(offer, i), conflict, recommended: !conflict && matching.recommended === i }
    })
  }

  function record(c: CaseState, t: TicketState, offer: Offer): NewEvent {
    return {
      actor,
      payload: {
        type: 'facts.asserted',
        caseId: c.id,
        source: 'lookup',
        assertions: [
          {
            key: key(t.id),
            value: JSON.stringify(offer),
            provenance: 'system',
            at: isoTime(now()),
          },
        ],
      },
    }
  }
  function message(
    c: CaseState,
    t: TicketState,
    text: string,
    kind: 'status' | 'question' = 'status',
  ): NewEvent {
    return {
      actor,
      payload: {
        type: 'agent.message_sent',
        caseId: c.id,
        kind,
        messageId: store.ids.next('message'),
        relatesTo: { ticketId: t.id },
        text: mode === 'simulated' ? 'Simulation · ' + text : text,
      },
    }
  }
  function belongs(c: CaseState | undefined, t: TicketState | undefined): t is TicketState {
    return (
      !!c &&
      c.status !== 'resolved' &&
      !!t &&
      t.caseIds.length === 1 &&
      t.caseIds[0] === c.id &&
      c.ticketIds.includes(t.id) &&
      !!t.externalId &&
      !['closed', 'done_unconfirmed', 'declined'].includes(t.status)
    )
  }
  function availableSystem(t: TicketState, ledger: EventEnvelope[]) {
    return ledger.some(
      ({ payload: p }) =>
        p.type === 'ticket.external_synced' &&
        p.operation === 'create' &&
        p.ticketId === t.id &&
        p.externalId === t.externalId &&
        p.system === 'pilot-' + mode,
    )
  }
  function receive(
    c: CaseState,
    t: TicketState,
    receiptId: string,
    windows: { from: string; to: string }[],
  ): NewEvent[] {
    if (!belongs(c, t) || windows.some((w) => Date.parse(w.from) <= now().valueOf())) return []
    const offer: Offer = {
      receiptId,
      offerId: digest(t.id, receiptId),
      windows,
      status: 'offered',
      delivered: false,
    }
    const slots = slotView(c, offer)
    const chosen = slots.find((s) => s.recommended)
    const de = c.language.startsWith('de')
    const text = chosen
      ? (de ? 'Das Team könnte am ' : 'The team can visit on ') +
        visitTimeFormat(de, zone(c)).format(new Date(chosen.from)) +
        (de ? ' kommen. Passt Ihnen das?' : '. Does that work for you?')
      : slots.some((s) => !s.conflict)
        ? de
          ? 'Das Team hat Besuchszeiten angeboten. Welcher Termin passt Ihnen?'
          : 'The team offered visit times. Which one works for you?'
        : de
          ? 'Keiner der Termine passt zu den hinterlegten Zeiten. Sollen wir andere Vorschläge anfragen?'
          : 'None of the offers fits the recorded availability. Shall we request other times?'
    return [
      ...(t.window
        ? [
            {
              actor,
              payload: {
                type: 'ticket.updated' as const,
                ticketId: t.id,
                changes: { window: null },
                reason: 'Visit is being rearranged',
              },
            },
          ]
        : []),
      record(c, t, offer),
      message(c, t, text, 'question'),
    ]
  }
  function view(c: CaseState, world: WorldState, ledger: EventEnvelope[]) {
    return c.ticketIds.flatMap((id) => {
      const t = world.tickets[id]
      if (!belongs(c, t) || !availableSystem(t, ledger)) return []
      const saved = currentOffer(t, ledger)
      if (!saved) return []
      const { offer } = saved
      return [
        {
          ticketId: id,
          label: t.guestLabel,
          offerId: offer.offerId,
          status: offer.status,
          timezone: zone(c),
          source: mode,
          slots: slotView(c, offer),
          selectedSlotId: offer.selectedSlotId,
        },
      ]
    })
  }
  async function select(caseId: CaseId, ticketId: TicketId, offerId: string, selected: string | null) {
    await store.transact((w) => {
      const c = w.cases[caseId],
        t = w.tickets[ticketId],
        ledger = store.engine.eventsOfCase(caseId)
      if (!belongs(c, t) || !availableSystem(t, ledger)) throw new AppointmentConflict()
      const saved = currentOffer(t, ledger)
      if (!saved || saved.offer.offerId !== offerId) throw new AppointmentConflict()
      const o = saved.offer
      if (o.status !== 'offered') {
        if ((o.selectedSlotId ?? null) === selected) return []
        throw new AppointmentConflict()
      }
      if (selected && !slotView(c, o).some((s) => s.id === selected && !s.conflict))
        throw new AppointmentConflict()
      const next: Offer = {
        ...o,
        status: selected ? 'booking' : 'alternatives_requested',
        selectedSlotId: selected ?? undefined,
      }
      const de = c.language.startsWith('de')
      return [
        record(c, t, next),
        message(
          c,
          t,
          selected
            ? de
              ? 'Danke. Wir bestätigen Ihre Auswahl jetzt beim zuständigen Team.'
              : 'Thank you. We are confirming your choice with the team.'
            : de
              ? 'Wir fragen beim Team nach anderen Terminen.'
              : 'We are asking the team for different times.',
        ),
      ]
    })
  }
  async function sync(t: TicketState, ledger: EventEnvelope[]) {
    const saved = currentOffer(t, ledger)
    if (!saved) return false
    const o = saved.offer
    if (o.delivered || o.status === 'offered') return o.status !== 'confirmed'
    const selected = o.windows.find((_, i) => slotId(o, i) === o.selectedSlotId)
    if (selected && Date.parse(selected.from) <= now().valueOf()) {
      await store.transact((w) => {
        const current = currentOffer(w.tickets[t.id], store.engine.eventsOfCase(t.caseIds[0]))
        if (current?.event.id !== saved.event.id) return []
        const c = w.cases[t.caseIds[0]]
        return [
          record(c, t, { ...o, status: 'alternatives_requested', selectedSlotId: undefined }),
          message(
            c,
            t,
            c.language.startsWith('de')
              ? 'Der Termin ist inzwischen verstrichen. Wir fragen neue Zeiten an.'
              : 'That time has passed. We are requesting new options.',
          ),
        ]
      })
      return true
    }
    if (mode === 'external') {
      if (!connector || !t.externalId) throw new Error('Ticket connector unavailable')
      await connector.update(
        t.externalId,
        {
          appointment: {
            offerReceiptId: o.receiptId,
            ...(selected ? { window: selected } : { requestAlternatives: true as const }),
          },
        },
        { idempotencyKey: digest('appointment', t.id, saved.event.id) },
      )
    }
    await store.transact((w) => {
      const c = w.cases[t.caseIds[0]],
        current = w.tickets[t.id]
      const latest = currentOffer(current, store.engine.eventsOfCase(c.id))
      if (!belongs(c, current) || latest?.event.id !== saved.event.id) return []
      if (!selected) return [record(c, t, { ...o, delivered: true })]
      const de = c.language.startsWith('de')
      const window = { from: isoTime(new Date(selected.from)), to: isoTime(new Date(selected.to)) }
      const text =
        (de ? 'Der Besuch ist für den ' : 'Your visit is confirmed for ') +
        visitTimeFormat(de, zone(c)).formatRange(new Date(window.from), new Date(window.to)) +
        (de ? ' im Auftrag bestätigt. Das Team hat Ihre Auswahl.' : '. The team has your selection.')
      return [
        {
          actor,
          causedBy: saved.event.id,
          payload: { type: 'ticket.scheduled', ticketId: t.id, window, source: 'contractor' },
        },
        {
          actor,
          causedBy: saved.event.id,
          payload: {
            type: 'ticket.external_synced',
            system: 'pilot-' + mode,
            ticketId: t.id,
            operation: 'update',
            externalId: current.externalId!,
          },
        },
        record(c, t, { ...o, status: 'confirmed', delivered: true }),
        message(c, t, text),
      ]
    })
    return true
  }
  function waitingFor(t: TicketState, ledger: EventEnvelope[], de: boolean) {
    switch (currentOffer(t, ledger)?.offer.status) {
      case 'offered':
        return de
          ? 'Die Haustechnik hat Termine angeboten. Wir warten auf Ihre Auswahl oder die Bitte um andere Zeiten.'
          : 'Maintenance offered visit times. We are waiting for your choice or a request for alternatives.'
      case 'booking':
        return de
          ? 'Ihre Auswahl liegt vor. Die Bestätigung im Auftrag steht noch aus.'
          : 'We have your choice and are waiting for it to be confirmed on the job.'
      case 'alternatives_requested':
        return de
          ? 'Wir warten auf andere Terminvorschläge der Haustechnik.'
          : 'We are waiting for maintenance to offer different times.'
    }
  }
  return { receive, view, select, sync, waitingFor }
}
