import type { BuildingId, CoreDeps, NewEvent, Playbook, TicketState, WorldState } from '@core/contracts'
import { cancelJob, placeLabel } from './dispatch-events'
import { byAge, isOpenTicket, RECONCILER, unique, unitOf } from './keys'
import { BACK_OFFICE_LANGUAGE, say } from './texts'
import { HOUR_MS, toMs } from './time'

/**
 * Several flats of one building report the same thing within a few hours: one incident instead of a
 * ticket per flat (playbook.incident). The oldest ticket survives with building scope and takes over the
 * cases of the others; a later ticket for the same work in that building joins the survivor. A merged
 * ticket's craftsman is told that the flat job became part of the building job.
 */
export function incidentPhase(world: WorldState, deps: CoreDeps): NewEvent[] {
  const open = Object.values(world.tickets).filter(isOpenTicket).sort(byAge)
  return deps.playbooks.all.flatMap((playbook) => mergesFor(world, playbook, open, deps))
}

function mergesFor(world: WorldState, playbook: Playbook, open: readonly TicketState[], deps: CoreDeps): NewEvent[] {
  const incident = playbook.incident
  if (incident === undefined || incident.mergeScope !== 'building') return []
  const events: NewEvent[] = []
  const flatTickets = open.filter((t) => t.category === playbook.category && t.scope.level !== 'building')
  for (const [key, tickets] of groupBy(flatTickets, (t) => `${t.scope.buildingId}|${t.derivedFrom.workRuleId}`)) {
    const [buildingId, workRuleId] = key.split('|') as [BuildingId, string]
    const survivor = open.find(
      (t) => t.scope.level === 'building' && t.scope.buildingId === buildingId && t.category === playbook.category && t.derivedFrom.workRuleId === workRuleId,
    )
    const merge = survivor === undefined ? clusterToMerge(tickets, incident.minReports, incident.withinHours) : { survivor, merged: tickets }
    if (merge === undefined || merge.merged.length === 0) continue
    events.push(mergeEvent(world, buildingId, merge.survivor, merge.merged, deps))
    for (const ticket of merge.merged) {
      if (ticket.contractorId !== undefined && ticket.contractorId !== merge.survivor.contractorId) events.push(...cancelJob(world, ticket, deps, 'jobMerged'))
    }
  }
  return events
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item])
  return groups
}

/**
 * The first run of tickets, oldest first, from at least minReports different flats within the window.
 * Also used by the pilot's building monitor (src/server/pilot), so the signature stays as it is.
 */
export function clusterToMerge(
  tickets: readonly TicketState[],
  minReports: number,
  withinHours: number,
): { survivor: TicketState; merged: TicketState[] } | undefined {
  for (const [index, oldest] of tickets.entries()) {
    const end = toMs(oldest.createdAt) + withinHours * HOUR_MS
    const cluster = tickets.slice(index).filter((t) => toMs(t.createdAt) <= end)
    const flats = unique(cluster.map((t) => unitOf(t.scope)).filter((u) => u !== undefined))
    if (flats.length >= Math.max(2, minReports)) return { survivor: oldest, merged: cluster.filter((t) => t.id !== oldest.id) }
  }
  return undefined
}

function mergeEvent(world: WorldState, buildingId: BuildingId, survivor: TicketState, merged: readonly TicketState[], deps: CoreDeps): NewEvent {
  const flats = unique([survivor, ...merged].map((t) => placeLabel(world, t, deps)))
  const building = deps.directory.getBuilding(buildingId)?.name ?? buildingId
  return {
    actor: RECONCILER,
    payload: {
      type: 'ticket.merged',
      survivorTicketId: survivor.id,
      mergedTicketIds: merged.map((t) => t.id),
      scope: { level: 'building', buildingId },
      reason: say('reasonMerged', BACK_OFFICE_LANGUAGE, { count: flats.length, building, flats: flats.join(', ') }),
    },
  }
}
