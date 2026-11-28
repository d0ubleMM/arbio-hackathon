import type { EventEnvelope } from '../../core/contracts/events'
import type { BuildingId, CaseId } from '../../core/contracts/ids'
import type { CaseState, TicketState, WorldState } from '../../core/contracts/state'
import { callLifecycle } from '../voice-handover/coordinator'
import { mainCaseFor } from './main-ownership'
import type { PilotStore } from './store'

const defaultInterval = 2 * 60 * 60_000
const actor = { kind: 'system', component: 'pilot-guest-progress' } as const

function pendingUpdate(store: PilotStore, system: string, world: WorldState, c: CaseState, intervalMs: number) {
  if (c.status === 'resolved' || mainCaseFor(c)) return

  const open = c.ticketIds.map(id => world.tickets[id])
    .filter(t => t?.externalId && t.status !== 'closed' && t.status !== 'done_unconfirmed')
  if (!open.length) return

  const ledger = store.engine.eventsOfCase(c.id)
  if (c.owner.kind === 'staff' && callLifecycle(ledger).phase === 'staff') return

  const externalIds = new Map(open.map(t => [t.id, t.externalId]))
  const synced = new Set<TicketState['id']>()
  let anchor: EventEnvelope | undefined
  for (const event of ledger) {
    const p = event.payload
    if (p.type === 'ticket.external_synced' && p.operation === 'create' && p.system === system &&
      externalIds.get(p.ticketId) === p.externalId) {
      synced.add(p.ticketId)
      anchor = event
    }
    // A guest may just have heard about a completed job while another job on the same case is open.
    if ((p.type === 'agent.message_sent' && p.relatesTo?.ticketId) || p.type === 'staff.message_sent' ||
      (p.type === 'ticket.reopened' && synced.has(p.ticketId))) anchor = event
  }
  const jobs = open.filter(t => synced.has(t.id))
  if (anchor && jobs.length) return { anchor, jobs, ledger, dueAt: Date.parse(anchor.at) + intervalMs }
}

type BuildingTimeZone = (id: BuildingId) => string | undefined

export function visitTimeFormat(de: boolean, timeZone = 'UTC') {
  const options: Intl.DateTimeFormatOptions = {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  }
  const locale = de ? 'de-DE' : 'en-GB'
  try {
    return new Intl.DateTimeFormat(locale, { ...options, timeZone })
  } catch {
    return new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' })
  }
}

function waitingReason(t: TicketState, de: boolean, now: number, timeZone?: string): string {
  const team = t.team === 'maintenance' ? (de ? 'Die Haustechnik' : 'Maintenance') :
    t.team === 'cleaning' ? (de ? 'Das Reinigungsteam' : 'Housekeeping') :
    (de ? 'Das Team vor Ort' : 'The local team')

  if (t.status === 'awaiting_follow_up') {
    const reason = t.reports.at(-1)?.outcome
    if (reason === 'needs_part') return team + (de
      ? ' benötigt ein Ersatzteil. Wir warten auf die Rückmeldung, wann die Arbeit weitergehen kann.'
      : ' needs a replacement part. We are waiting to hear when the work can continue.')
    if (reason === 'no_access') return team + (de
      ? ' hatte keinen Zugang. Wir warten auf die Abstimmung eines neuen Besuchs.'
      : ' could not gain access. We are waiting for arrangements for another visit.')
  }
  if (t.status === 'scheduled' && t.window) {
    if (now < Date.parse(t.window.from)) {
      const time = visitTimeFormat(de, timeZone).format(new Date(t.window.from))
      return team + (de ? ' hat den Besuch bestätigt. Das Zeitfenster beginnt am ' : ' has a visit scheduled from ') + time + '.'
    }
    if (now < Date.parse(t.window.to)) return team + (de
      ? ' hat ein Zeitfenster für jetzt bestätigt. Eine Rückmeldung zum Besuch steht noch aus.'
      : ' has a confirmed visit window now. We are waiting for an update on the visit.')
    return team + (de
      ? ' hatte ein Zeitfenster bestätigt. Es ist inzwischen vorbei und wir warten auf die Rückmeldung zum Besuch.'
      : ' confirmed a visit window which has now passed. We are waiting for an update on the visit.')
  }
  if (t.status === 'accepted') return team + (de
    ? ' hat den Auftrag angenommen. Wir warten auf einen Terminvorschlag.'
    : ' has accepted the job. We are waiting for a proposed time.')
  return team + (de
    ? ' wurde angefragt. Eine Rückmeldung zum weiteren Vorgehen steht noch aus.'
    : ' has been contacted. We are waiting to hear about the next steps.')
}

/** Call after synchronizing ticket receipts. The ledger is authoritative; the cache only avoids
 * reading an unchanged case until its next deadline. Writes recheck the current ledger under lock. */
export function createGuestProgress(store: PilotStore, system: string, intervalMs = defaultInterval, timeZoneFor?: BuildingTimeZone,
  appointmentReason?: (ticket: TicketState, ledger: EventEnvelope[], de: boolean) => string | undefined) {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000) throw new RangeError('Invalid guest update interval')
  const cache = new Map<CaseId, { seq: number; dueAt: number }>()

  return async (world = store.engine.world()) => {
    const now = store.clock.now().getTime()
    for (const c of Object.values(world.cases)) {
      if (!c.ticketIds.length || c.status === 'resolved') {
        cache.delete(c.id)
        continue
      }
      const previous = cache.get(c.id)
      if (previous?.seq === c.lastSeq && previous.dueAt > now) continue

      const pending = pendingUpdate(store, system, world, c, intervalMs)
      cache.set(c.id, { seq: c.lastSeq, dueAt: pending?.dueAt ?? Infinity })
      if (!pending || pending.dueAt > now) continue

      await store.transact(current => {
        const latest = pendingUpdate(store, system, current, current.cases[c.id], intervalMs)
        const sentAt = store.clock.now().getTime()
        if (!latest || latest.anchor.id !== pending.anchor.id || latest.dueAt > sentAt) return []

        const de = current.cases[c.id].language.toLowerCase().startsWith('de')
        const opening = system === 'pilot-simulated'
          ? (de ? 'Zwischenstand aus dem simulierten Ticketsystem.' : 'An update from the simulated ticket system.')
          : (de ? 'Ein kurzer Zwischenstand zu deinem Anliegen.' : 'A quick update on your request.')
        const reasons = new Set(latest.jobs.map(t => appointmentReason?.(t, latest.ledger, de) ??
          waitingReason(t, de, sentAt, timeZoneFor?.(t.scope.buildingId))))
        const ending = de ? 'Sobald wir mehr wissen, melden wir uns hier.' : 'We will update you here as soon as we hear more.'
        return [{ actor, causedBy: latest.anchor.id, payload: {
          type: 'agent.message_sent', kind: 'status', caseId: c.id, relatesTo: { ticketId: latest.jobs[0].id },
          messageId: store.ids.next('message'), text: [opening, ...reasons, ending].join(' '),
        } }]
      })
    }
  }
}
