import { incidentCategories } from '../../core/service-recovery/state'
import type { Directory } from '../../core/contracts/reference'
import { DatabaseSync } from 'node:sqlite'
import { asId, isoTime, type CaseId, type IsoTime, type ReservationId } from '../../core/contracts/ids'
import type { CaseState, TicketState, WorldState } from '../../core/contracts/state'
import type { NewEvent } from '../../core/contracts/events'
import type { PilotStore } from './store'

export type MainCaseOwnership = (reservationId: ReservationId, resolvedIssue?: Pick<CaseState, 'guestId' | 'unitId' | 'category'>, snapshotGuestAt?: Directory['snapshotGuestAt']) => CaseId | false

export class MainOwnershipError extends Error {
  constructor(readonly status: 409 | 503) {
    super(status === 409 ? 'main_case_open' : 'main_ownership_unavailable')
  }
}

// A SQLite lock or unreadable file affects every reservation using this adapter.
export class MainStoreUnavailable extends MainOwnershipError {
  constructor() { super(503) }
}

// Read only the lifecycle of matching cases. No names, transcripts, keys or guest links leave the main store.
// An isolated replayer can replace its database on reset, so each lookup opens the current file.
export function mainSqliteOwnership(file: string, clickHouseEventStore = false): MainCaseOwnership {
  let retryAt = 0
  return (reservationId, resolvedIssue, snapshotGuestAt) => {
    // An old SQLite database might still exist after a main service switches event stores.
    // An operator must select the main intake while the shared lookup cannot see its authoritative state.
    if (clickHouseEventStore || Date.now() < retryAt) throw new MainStoreUnavailable()
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(file, { readOnly: true, timeout: 700 })
      let row = db.prepare(`
        SELECT json_extract(opening.payload, '$.caseId') AS case_id FROM events AS opening
        WHERE opening.type = 'case.opened'
          AND json_extract(opening.payload, '$.reservationId') = ?
          AND COALESCE((
            SELECT later.type FROM events AS later
            WHERE later.seq > opening.seq
              AND later.type IN ('case.resolved', 'case.reopened', 'case.returned_to_agent')
              AND json_extract(later.payload, '$.caseId') = json_extract(opening.payload, '$.caseId')
            ORDER BY later.seq DESC LIMIT 1
          ), 'case.opened') <> 'case.resolved'
        ORDER BY opening.seq DESC LIMIT 1
      `).get(reservationId)
      // A resolved main case can still own checkout outreach. Match the original guest, unit
      // and a reported repair. The main engine sends one checkout check-in per stay.
      if (!row && resolvedIssue?.guestId && resolvedIssue.category) {
        db.function('original_guest', (at) => typeof at === 'string' ? snapshotGuestAt?.(reservationId, at as IsoTime) ?? null : null)
        row = db.prepare(`
          SELECT json_extract(o.payload, '$.caseId') AS case_id FROM events o
          WHERE o.type = 'case.opened' AND json_extract(o.payload, '$.reservationId') = ?
            AND CASE WHEN json_type(o.payload, '$.guestId') IS NULL THEN COALESCE(
              (SELECT json_extract(r.payload, '$.reservation.guestId') FROM events r
                WHERE r.type = 'reservation.upserted' AND r.seq < o.seq AND json_extract(r.payload, '$.reservation.id') = ?
                ORDER BY r.seq DESC LIMIT 1), original_guest(o.at))
              ELSE json_extract(o.payload, '$.guestId') END = ?
            AND json_extract(o.payload, '$.unitId') = ?
            AND (COALESCE(json_extract(o.payload, '$.source'), 'guest') <> 'proactive' OR EXISTS (
              SELECT 1 FROM events g WHERE g.type = 'guest.message_received' AND g.seq > o.seq
                AND json_extract(g.payload, '$.caseId') = json_extract(o.payload, '$.caseId')))
            AND (SELECT json_extract(l.payload, '$.confirmedBy') FROM events l
              WHERE l.type IN ('case.resolved','case.reopened','case.returned_to_agent') AND l.seq > o.seq
                AND json_extract(l.payload, '$.caseId') = json_extract(o.payload, '$.caseId')
              ORDER BY l.seq DESC LIMIT 1) IN ('guest','staff')
            AND (SELECT json_extract(l.payload, '$.category') FROM events l
              WHERE l.type = 'case.classified' AND l.seq > o.seq
                AND json_extract(l.payload, '$.caseId') = json_extract(o.payload, '$.caseId')
              ORDER BY l.seq DESC LIMIT 1) IN (SELECT value FROM json_each(?))
          ORDER BY o.seq DESC LIMIT 1
        `).get(reservationId, reservationId, resolvedIssue.guestId, resolvedIssue.unitId, JSON.stringify([...incidentCategories, resolvedIssue.category]))
      }
      if (!row) return false
      if (typeof row.case_id !== 'string' || !row.case_id) throw new MainOwnershipError(503)
      return asId<CaseId>(row.case_id)
    } catch {
      // One failed read pays the busy timeout. Pollers fail closed during this short retry window.
      retryAt = Date.now() + 1000
      throw new MainStoreUnavailable()
    } finally {
      db?.close()
    }
  }
}

export const pilotTicketActor = { kind: 'system', component: 'pilot-case-engine' } as const

export const mainCaseFact = 'pilot.routing.main_case'

export function mainRoutingQuestion(store:PilotStore,ticket:TicketState):NewEvent {
  return {actor:pilotTicketActor,payload:{type:'question.asked',questionId:store.ids.next('question'),
            caseIds:ticket.caseIds,ticketId:ticket.id,kind:'exception',subject:{kind:'free'},
            scopeHint:{level:'building',buildingId:ticket.scope.buildingId},team:'guest_comms',urgency:'now',
            text:'Hauptfall und möglichen Auftrag beim Dienstleister abgleichen.',
            why:'Das Hauptsystem betreut diese Buchung. Bereits beauftragte Arbeiten und weitere betroffene Wohnungen mit dem Hauptfall abstimmen.',
            bundleKey:'pilot-main-routing/'+ticket.id}}
}

function pendingServiceTransfer(store: PilotStore, c: CaseState, world: WorldState): NewEvent[] {
  const phase = c.serviceFollowUp?.phase
  if (phase !== 'awaiting_response' && phase !== 'awaiting_rating' && phase !== 'callback_offered') return []
  const key = 'service/transfer/' + c.id
  if (Object.values(world.questions).some(q => q.bundleKey === key)) return []
  return [{ actor: pilotTicketActor, payload: {
    type: 'question.asked', questionId: store.ids.next('question'), caseIds: [c.id], kind: 'other',
    subject: { kind: 'free' }, scopeHint: { level: 'unit', unitId: c.unitId, buildingId: c.buildingId },
    team: 'guest_comms', urgency: 'now', bundleKey: key,
    text: phase === 'callback_offered'
      ? 'Im Hauptfall den angebotenen Rückruf mit dem Gast abstimmen.'
      : 'Offene Servicenachfrage im Hauptfall übernehmen.',
    why: 'Der Pilotverlauf ist nach der Übergabe schreibgeschützt. Über den verifizierten Buchungskontakt im Hauptfall weiterarbeiten.',
  } }]
}

export function mainCaseFor(c: CaseState | undefined): CaseId | undefined {
  const canonical = c?.facts[mainCaseFact]
  return canonical?.provenance === 'system' && typeof canonical.value === 'string' && canonical.value
    ? asId<CaseId>(canonical.value) : undefined
}

/** Once a pilot case has yielded, history and external cancellation can still be reconciled.
 * A later main closure does not allow the pilot to start another visit for this case. */
export function createMainYield(store: PilotStore, lookup?: MainCaseOwnership, snapshotGuestAt?: Directory['snapshotGuestAt']) {
  return {
    async refresh(caseId?: CaseId, pendingDispatch = false) {
      const snapshot = store.engine.world()
      const cases = caseId ? [snapshot.cases[caseId]].filter(Boolean) : Object.values(snapshot.cases)
      const linked = new Map<CaseId,CaseId>(), owners = new Map<ReservationId,CaseId|false>()
      let failure: MainOwnershipError | undefined
      let globalOutage = false
      for (const c of cases) {
        const openWork = c.ticketIds.some(id => snapshot.tickets[id] && snapshot.tickets[id].status !== 'closed')
        let mainId = mainCaseFor(c)
        const phase = c.serviceFollowUp?.phase
        const checkout = !openWork && c.status === 'resolved' && phase !== undefined && phase !== 'complete' && phase !== 'callback_requested'
        if (!mainId && lookup && !globalOutage && (c.status !== 'resolved' || checkout || openWork || pendingDispatch)) {
          try {
            if (checkout) mainId = lookup(c.reservationId, c, snapshotGuestAt) || undefined
            else {
              if (!owners.has(c.reservationId)) owners.set(c.reservationId, lookup(c.reservationId))
              mainId = owners.get(c.reservationId) || undefined
            }
          } catch (error) {
            globalOutage = error instanceof MainStoreUnavailable
            failure = error instanceof MainOwnershipError ? error : new MainOwnershipError(503)
            continue
          }
        }
        if (mainId && (!mainCaseFor(c) || openWork)) linked.set(c.id,mainId)
      }
      // A targeted desk/guest read can stop one collective job. Confirm the other bookings'
      // current ownership before giving their guests a private update about their own visit.
      const eligible = new Set<CaseId>()
      const queue = [...linked.keys()], checkedTickets = new Set<string>()
      if (lookup && !globalOutage) for (const linkedId of queue) {
        for (const ticketId of snapshot.cases[linkedId].ticketIds) {
          if (checkedTickets.has(ticketId)) continue
          checkedTickets.add(ticketId)
          const t = snapshot.tickets[ticketId]
          if (!t || t.status === 'closed' || t.status === 'done_unconfirmed' || t.caseIds.length < 2) continue
          for (const id of t.caseIds) {
            const c = snapshot.cases[id]
            if (!c || linked.has(id) || mainCaseFor(c) || c.status === 'resolved') continue
            if (!owners.has(c.reservationId)) {
              try { owners.set(c.reservationId,lookup(c.reservationId)) } catch { continue }
            }
            const mainId = owners.get(c.reservationId)
            if (mainId) { linked.set(id,mainId); queue.push(id) }
            else if (mainId === false) eligible.add(id)
          }
        }
      }
      if (linked.size) await store.transact(world => {
        const events: NewEvent[] = []
        const at = isoTime(store.clock.now())
        for (const [id,mainId] of linked) {
          const c = world.cases[id]
          if (c && !mainCaseFor(c)) {
            events.push({actor:pilotTicketActor,payload:{type:'facts.asserted',caseId:id,source:'lookup',
              assertions:[{key:mainCaseFact,value:mainId,provenance:'system',at}]}})
            events.push(...pendingServiceTransfer(store, c, world))
          }
        }
        for (const ticket of Object.values(world.tickets)) {
          if (ticket.status === 'closed' || !ticket.caseIds.some(id => linked.has(id))) continue
          events.push({actor:pilotTicketActor,payload:{type:'ticket.closed',ticketId:ticket.id,reason:'superseded'}})
          // The connector can close a known job. If its first response was lost, staff can reconcile it
          // with the provider without risking an additional create. Keep the other guests' case IDs private.
          events.push(mainRoutingQuestion(store,ticket))
          if (ticket.caseIds.length < 2 || ticket.status === 'done_unconfirmed') continue
          for (const id of ticket.caseIds) {
            const c = world.cases[id]
            if (!c || !eligible.delete(id) || linked.has(id) || mainCaseFor(c) || c.status === 'resolved') continue
            events.push({actor:pilotTicketActor,payload:{type:'agent.message_sent',caseId:id,messageId:store.ids.next('message'),
              kind:'status',relatesTo:{ticketId:ticket.id},text:c.language.startsWith('de')
                ? 'Der bisher geplante Auftrag wird neu abgestimmt. Unser Team prüft den nächsten Schritt für deine Unterkunft.'
                : 'The previous job is being coordinated again. Our team is checking the next step for your accommodation.'}})
          }
        }
        return events
      })
      if (failure) throw failure
    },
  }
}
