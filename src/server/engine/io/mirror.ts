import type {
  AnalyticsEvent,
  EventEnvelope,
  EventPayload,
  ExternalTicket,
  NewEvent,
  TicketExternalSynced,
  TicketId,
  TicketState,
  TicketWorkReported,
  WorldState,
} from '@core/contracts'
import { awaitingDeskAssignment } from '@core/ticket-desk'
import { attempt, EFFECTS_ACTOR, errorKind, newEvent, type IoContext } from './context'

/**
 * The agent works inside the company's existing ticket system: what happens to a ticket here is mirrored
 * there. Only the brief goes across, never guest contact data or money decisions.
 */

function scopeLabel(ctx: IoContext, ticket: TicketState): string {
  const { directory } = ctx.deps
  const building = directory.getBuilding(ticket.scope.buildingId)?.name ?? ticket.scope.buildingId
  if (ticket.scope.level === 'building') return building
  const unit = directory.getUnit(ticket.scope.unitId)?.label ?? ticket.scope.unitId
  return ticket.scope.level === 'unit' ? `${unit} (${building})` : `${unit} (${building}), current stay`
}

function description(ticket: TicketState): string {
  const { brief } = ticket
  const lines = [...brief.problem]
  for (const tried of brief.tried) lines.push(`Tried: ${tried.step} (${tried.outcome.replace(/_/g, ' ')})`)
  for (const item of brief.equipment) lines.push(`${item.label}: ${item.value}`)
  if (brief.missingEquipment.length > 0) lines.push(`Unknown: ${brief.missingEquipment.join(', ')}`)
  lines.push(`Access: ${brief.access.mode.replace(/_/g, ' ')}${brief.access.window === undefined ? '' : ` ${brief.access.window.from} to ${brief.access.window.to}`}`)
  if (brief.likelyParts.length > 0) lines.push(`Likely parts: ${brief.likelyParts.join(', ')}`)
  return lines.join('\n')
}

function externalTicket(ctx: IoContext, ticket: TicketState): ExternalTicket {
  return {
    title: ticket.title,
    description: description(ticket),
    team: ticket.team,
    priority: ticket.priority,
    status: ticket.status,
    scopeLabel: scopeLabel(ctx, ticket),
    buildingId: ticket.scope.buildingId,
    ...(ticket.scope.level === 'building' ? {} : { unitId: ticket.scope.unitId }),
    ...(ticket.dueBy === undefined ? {} : { dueBy: ticket.dueBy }),
  }
}

function reportComment(report: TicketWorkReported): string {
  const { details } = report
  const parts = [`Work reported: ${report.outcome.replace(/_/g, ' ')}`]
  if (details.workDone !== undefined) parts.push(`Done: ${details.workDone}`)
  if (details.cause !== undefined) parts.push(`Cause: ${details.cause}`)
  if (details.partNeeded !== undefined) parts.push(`Part needed: ${details.partNeeded}`)
  if (details.followUpWindow !== undefined) parts.push(`Follow-up: ${details.followUpWindow.from} to ${details.followUpWindow.to}`)
  if (details.otherTeam !== undefined) parts.push(`Other team: ${details.otherTeam}`)
  for (const learned of details.learned ?? []) parts.push(`Learned: ${learned.attributeKey} = ${learned.value}`)
  return parts.join('\n')
}

function synced(ticketId: TicketId, system: string, externalId: string, operation: TicketExternalSynced['operation'], cause: EventEnvelope): NewEvent {
  return newEvent(EFFECTS_ACTOR, { type: 'ticket.external_synced', ticketId, system, externalId, operation }, cause)
}

async function mirrorOne(ctx: IoContext, event: EventEnvelope, world: WorldState, created: Map<TicketId, string>): Promise<NewEvent[]> {
  const { tickets } = ctx.deps.sinks
  if (!tickets) return []
  const { payload } = event
  if (payload.type !== 'ticket.created' && payload.type !== 'ticket.updated' && payload.type !== 'ticket.work_reported' && payload.type !== 'ticket.closed') return []
  const ticket = world.tickets[payload.ticketId]
  if (!ticket) return []
  const fields = { ticketId: ticket.id, operation: payload.type }
  const known = created.get(ticket.id) ?? ticket.externalId
  if (known === undefined && awaitingDeskAssignment(ticket)) return []
  if (known !== undefined && payload.type === 'ticket.created') return []
  const events: NewEvent[] = []
  let externalId = known
  if (externalId === undefined) {
    // A ticket whose create failed earlier (system down) is created with its current state at its next change.
    const result = await attempt(ctx, 'ticket mirror', { ...fields, operation: 'ticket.created' }, () => tickets.create(externalTicket(ctx, ticket)), undefined)
    if (result === undefined || typeof result.externalId !== 'string' || result.externalId.length === 0) return []
    externalId = result.externalId
    created.set(ticket.id, externalId)
    events.push(synced(ticket.id, tickets.name, externalId, 'create', event))
    // The create carried every change up to now.
    if (payload.type === 'ticket.created' || payload.type === 'ticket.updated') return events
  }
  return [...events, ...(await mirrorChange(ctx, event, payload, ticket, externalId))]
}

type MirroredPayload = Extract<EventPayload, { type: 'ticket.created' | 'ticket.updated' | 'ticket.work_reported' | 'ticket.closed' }>

async function mirrorChange(
  ctx: IoContext,
  event: EventEnvelope,
  payload: MirroredPayload,
  ticket: TicketState,
  externalId: string,
): Promise<NewEvent[]> {
  const { tickets } = ctx.deps.sinks
  if (!tickets) return []
  const fields = { ticketId: ticket.id, operation: payload.type }
  if (payload.type === 'ticket.created') return []
  if (payload.type === 'ticket.updated') {
    const ok = await attempt(ctx, 'ticket mirror', fields, async () => (await tickets.update(externalId, externalTicket(ctx, ticket)), true), false)
    return ok ? [synced(ticket.id, tickets.name, externalId, 'update', event)] : []
  }
  if (payload.type === 'ticket.work_reported') {
    const ok = await attempt(ctx, 'ticket mirror', fields, async () => (await tickets.comment(externalId, reportComment(payload)), true), false)
    return ok ? [synced(ticket.id, tickets.name, externalId, 'comment', event)] : []
  }
  const ok = await attempt(ctx, 'ticket mirror', fields, async () => (await tickets.close(externalId, payload.reason), true), false)
  return ok ? [synced(ticket.id, tickets.name, externalId, 'close', event)] : []
}

function analyticsRows(ctx: IoContext, batch: EventEnvelope[], world: WorldState): AnalyticsEvent[] {
  const rows: AnalyticsEvent[] = []
  for (const event of batch) {
    try {
      const row = ctx.deps.core.visibility.toAnalyticsEvent(event, world, ctx.deps.security.pseudonymizer)
      if (row !== null) rows.push(row)
    } catch (error) {
      ctx.deps.logger.warn('engine io: analytics row failed', { eventType: event.payload.type, error: errorKind(error) })
    }
  }
  return rows
}

function writeAnalytics(ctx: IoContext, rows: AnalyticsEvent[]): void {
  if (rows.length === 0) return
  const failure = (error: unknown) => ctx.deps.logger.warn('engine io: analytics write failed', { rows: rows.length, error: errorKind(error) })
  try {
    // Not awaited: the analytics store must never hold up the loop.
    void ctx.deps.sinks.analytics.write(rows).catch(failure)
  } catch (error) {
    failure(error)
  }
}

export async function mirror(ctx: IoContext, batch: EventEnvelope[], world: WorldState): Promise<NewEvent[]> {
  writeAnalytics(ctx, analyticsRows(ctx, batch, world))
  if (!ctx.deps.sinks.tickets) return []
  const created = new Map<TicketId, string>()
  const events: NewEvent[] = []
  for (const event of batch) events.push(...(await mirrorOne(ctx, event, world, created)))
  return events
}
