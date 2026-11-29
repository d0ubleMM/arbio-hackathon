import type { CaseId, IsoTime, TicketId, TicketState, TicketUpdated, TimeWindow, WorldState } from '@core/contracts'
import {
  TICKET_STATUS_AFTER,
  TICKET_STATUS_AFTER_REPORT,
  TICKET_STATUS_WHEN_MERGED,
  caseStatusAfterTicketEvent,
} from './status'
import type { TicketEventMovingCases } from './status'
import { isDefined, lookup, optional, union, unique } from './util'
import { changeCase, changeCases, knownCases, putTicket } from './world'
import type { Handlers } from './world'

/**
 * Handler for an event about exactly one ticket. An unknown ticket leaves the world as it is.
 * `movesCases` names the row of the case status table that the event triggers for the cases of the ticket.
 */
function onTicket<P extends { ticketId: TicketId }>(
  change: (current: TicketState, payload: P, at: IsoTime) => TicketState,
  movesCases?: TicketEventMovingCases,
) {
  return (world: WorldState, payload: P, at: IsoTime): WorldState => {
    const current = lookup(world.tickets, payload.ticketId)
    if (current === undefined) return world
    const next = change(current, payload, at)
    const withTicket = putTicket(world, next)
    return movesCases === undefined ? withTicket : moveCases(withTicket, next.caseIds, movesCases)
  }
}

function moveCases(world: WorldState, caseIds: readonly CaseId[], event: TicketEventMovingCases): WorldState {
  return changeCases(world, caseIds, (c) => {
    const status = caseStatusAfterTicketEvent(c.status, event)
    return status === c.status ? c : { ...c, status }
  })
}

/** Adds the ticket to the ticket lists of the given cases. */
function listOnCases(world: WorldState, ticketId: TicketId, caseIds: readonly CaseId[]): WorldState {
  return changeCases(world, caseIds, (c) => {
    const ticketIds = union(c.ticketIds, [ticketId])
    return ticketIds === c.ticketIds ? c : { ...c, ticketIds }
  })
}

/** undefined keeps the field, null removes it, a value sets it. */
function withDueBy(ticket: TicketState, dueBy: IsoTime | null | undefined): TicketState {
  if (dueBy === undefined) return ticket
  const { dueBy: _previous, ...rest } = ticket
  return dueBy === null ? rest : { ...rest, dueBy }
}

function withWindow(ticket: TicketState, window: TimeWindow | null | undefined): TicketState {
  if (window === undefined) return ticket
  const { window: _previous, ...rest } = ticket
  return window === null ? rest : { ...rest, window }
}

function withChanges(ticket: TicketState, changes: TicketUpdated['changes']): TicketState {
  const described: TicketState = {
    ...ticket,
    ...optional('team', changes.team),
    ...optional('deskProgress', changes.deskProgress),
    ...optional('arrival', changes.arrival),
    ...optional('priority', changes.priority),
    ...optional('title', changes.title),
    ...optional('guestLabel', changes.guestLabel),
    ...optional('scope', changes.scope),
    ...optional('brief', changes.brief),
  }
  return withWindow(withDueBy(described, changes.dueBy), changes.window)
}

/** Nobody holds the job any more. */
function withoutArrival(ticket: TicketState): TicketState {
  const { arrival: _arrival, ...rest } = ticket
  return rest
}

function unassigned(ticket: TicketState): TicketState {
  const { contractorId: _previous, arrival: _arrival, ...rest } = ticket
  return rest
}

export const ticketHandlers = {
  'ticket.created': (world, p, at) => {
    if (lookup(world.tickets, p.ticketId) !== undefined) return world
    // Only cases that exist are linked, so that every id in caseIds can be looked up.
    const caseIds = knownCases(world, p.caseIds)
    const ticket: TicketState = {
      id: p.ticketId,
      caseIds,
      scope: p.scope,
      team: p.team,
      ...optional('skill', p.skill),
      category: p.category,
      title: p.title,
      guestLabel: p.guestLabel,
      priority: p.priority,
      ...optional('dueBy', p.dueBy),
      needsAccess: p.needsAccess,
      brief: p.brief,
      derivedFrom: p.derivedFrom,
      dedupeKey: p.dedupeKey,
      status: TICKET_STATUS_AFTER['ticket.created'],
      declinedBy: [],
      channelMessageIds: [],
      reports: [],
      remindersSent: 0,
      changes: [],
      createdAt: at,
      updatedAt: at,
    }
    return listOnCases(putTicket(world, ticket), ticket.id, caseIds)
  },

  'ticket.updated': onTicket((t, p, at) => ({
    ...withChanges(t, p.changes),
    ...(p.deskRequest && p.changes.priority ? {deskPriority:p.changes.priority} : {}),
    ...(p.deskRequest && p.changes.dueBy !== undefined ? {deskDueBy:p.changes.dueBy} : {}),
    changes: [...t.changes, { at, reason: p.reason }],
    updatedAt: at,
  })),

  'ticket.case_linked': (world, p, at) => {
    const ticket = lookup(world.tickets, p.ticketId)
    if (ticket === undefined || lookup(world.cases, p.caseId) === undefined) return world
    const linked = { ...ticket, caseIds: union(ticket.caseIds, [p.caseId]), updatedAt: at }
    return listOnCases(putTicket(world, linked), ticket.id, [p.caseId])
  },

  'ticket.dispatch_requested': onTicket((t, p, at) => ({
    ...withoutArrival(t),
    status: TICKET_STATUS_AFTER['ticket.dispatch_requested'],
    contractorId: p.contractorId,
    updatedAt: at,
  })),

  'ticket.dispatched': onTicket(
    (t, p, at) => ({
      ...(t.contractorId===p.contractorId ? t : withoutArrival(t)),
      status: TICKET_STATUS_AFTER['ticket.dispatched'],
      contractorId: p.contractorId,
      channelMessageIds: union(t.channelMessageIds, [p.channelMessageId]),
      dispatchedAt: at,
      updatedAt: at,
    }),
    'ticket.dispatched',
  ),

  'ticket.dispatch_failed': onTicket(
    (t, _p, at) => ({ ...unassigned(t), status: TICKET_STATUS_AFTER['ticket.dispatch_failed'], updatedAt: at }),
    'ticket.dispatch_failed',
  ),

  'ticket.accepted': onTicket(
    (t, p, at) => ({
      ...(t.contractorId===p.contractorId ? t : withoutArrival(t)),
      status: TICKET_STATUS_AFTER['ticket.accepted'],
      contractorId: p.contractorId,
      acceptedAt: at,
      updatedAt: at,
    }),
    'ticket.accepted',
  ),

  'ticket.declined': onTicket(
    (t, p, at) => ({
      ...unassigned(t),
      status: TICKET_STATUS_AFTER['ticket.declined'],
      declinedBy: union(t.declinedBy, [p.contractorId]),
      updatedAt: at,
    }),
    'ticket.declined',
  ),

  'ticket.scheduled': onTicket(
    (t, p, at) => ({ ...withoutArrival(t), status: TICKET_STATUS_AFTER['ticket.scheduled'], window: p.window, updatedAt: at }),
    'ticket.scheduled',
  ),

  // What a contractor wrote is kept in the log; only its interpretation (accepted, scheduled, reported) is state.
  'contractor.message_received': (world, p, at) => {
    const evidence = p.visitEvidence
    if (!evidence || evidence.ticketId !== p.ticketId || evidence.contractorId !== p.contractorId ||
      !p.mediaIds.includes(evidence.mediaId) || (evidence.voiceMediaId && !p.mediaIds.includes(evidence.voiceMediaId))) return world
    const ticket = lookup(world.tickets, evidence.ticketId)
    const cs = lookup(world.cases, evidence.caseId)
    if (!ticket || ticket.mergedInto || ticket.contractorId !== p.contractorId || !ticket.caseIds.includes(evidence.caseId) ||
      !cs?.ticketIds.includes(ticket.id) || !['accepted','scheduled','awaiting_follow_up'].includes(ticket.status)) return world
    const previous = ticket.visitEvidence ?? []
    if (previous.some(item => item.mediaId === evidence.mediaId)) return world
    if (evidence.phase === 'after' && !previous.some(item => item.kind === 'photo' && item.phase === 'before' &&
      item.caseId === evidence.caseId && item.contractorId === evidence.contractorId && item.visitId === evidence.visitId &&
      item.subject === evidence.subject && item.mediaId === evidence.beforeMediaId)) return world
    const updated = putTicket(world, { ...ticket, visitEvidence: [...previous, evidence] })
    return changeCase(updated, evidence.caseId, c => {
      const items = [{ mediaId: evidence.mediaId, kind: evidence.kind },
        ...(evidence.voiceMediaId ? [{ mediaId: evidence.voiceMediaId, kind: 'audio' as const }] : [])]
      const added = items.filter(item => !c.media.some(m => m.mediaId === item.mediaId))
      return added.length ? { ...c, media: [...c.media, ...added.map(item => ({
        ...item, origin: 'contractor' as const, capturedLive: false, at, label: evidence.subject,
      }))] } : c
    })
  },

  'ticket.work_reported': onTicket(
    (t, p, at) => ({
      ...withoutArrival(t),
      status: lookup(TICKET_STATUS_AFTER_REPORT, p.outcome) ?? t.status,
      reports: [...t.reports, { at, contractorId: p.contractorId, outcome: p.outcome, details: p.details }],
      ...optional('window', p.details.followUpWindow),
      updatedAt: at,
    }),
    'ticket.work_reported',
  ),

  'ticket.merged': (world, p, at) => {
    const survivor = lookup(world.tickets, p.survivorTicketId)
    if (survivor === undefined) return world
    const merged = unique(p.mergedTicketIds)
      .filter((ticketId) => ticketId !== survivor.id)
      .map((ticketId) => lookup(world.tickets, ticketId))
      .filter(isDefined)
    const caseIds = union(
      survivor.caseIds,
      merged.flatMap((t) => t.caseIds),
    )
    const tickets = { ...world.tickets }
    for (const t of merged) {
      tickets[t.id] = { ...withoutArrival(t), status: TICKET_STATUS_WHEN_MERGED, mergedInto: survivor.id, closedReason: 'merged', closedAt: at, updatedAt: at }
    }
    // The new scope is a change of the ticket with a reason, so it is recorded like one from ticket.updated.
    tickets[survivor.id] = { ...survivor, scope: p.scope, caseIds, changes: [...survivor.changes, { at, reason: p.reason }], updatedAt: at }
    return listOnCases({ ...world, tickets }, survivor.id, caseIds)
  },

  'ticket.closed': onTicket((t, p, at) => ({
    ...withoutArrival(t),
    status: TICKET_STATUS_AFTER['ticket.closed'],
    closedReason: p.reason,
    ...optional('handledContacts', p.handledContacts),
    closedAt: at,
    updatedAt: at,
  })),

  'ticket.reopened': onTicket((t, _p, at) => {
    const { handledContacts: _contacts, closedAt: _closedAt, closedReason: _closedReason, mergedInto: _mergedInto, ...open } = t
    if (t.closedReason === 'staff_closed') {
      const { window: _cancelled, dispatchedAt: _dispatched, acceptedAt: _accepted, ...fresh } = unassigned(open)
      return { ...fresh, deskProgress:'queued', declinedBy:[], channelMessageIds:[], remindersSent:0, status:TICKET_STATUS_AFTER['ticket.reopened'], updatedAt:at }
    }
    return { ...open, status: TICKET_STATUS_AFTER['ticket.reopened'], updatedAt: at }
  }),

  'ticket.reminder_sent': onTicket((t, _p, at) => ({ ...t, remindersSent: t.remindersSent + 1, updatedAt: at })),

  // The echo of mirroring the ticket is not a change of the ticket, so updatedAt stays.
  'ticket.external_synced': onTicket((t, p) => ({ ...t, externalId: p.externalId })),
} satisfies Partial<Handlers>
