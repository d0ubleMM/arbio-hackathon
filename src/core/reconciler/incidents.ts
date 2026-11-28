import { WIFI_CHECK } from '../wifi'
import type { BuildingId, CaseState, CoreDeps, NewEvent, Playbook, Scope, TicketState, WorldState } from '@core/contracts'
import { buildBrief, type BriefRule } from './brief'
import { playbookOf, withLookups } from './desired'
import { cancelJob, entryWithdrawnNote, placeLabel } from './dispatch-events'
import { byAge, isOpenTicket, RECONCILER, unique, unitOf } from './keys'
import { BACK_OFFICE_LANGUAGE, say } from './texts'
import { HOUR_MS, toMs } from './time'

/**
 * Several flats of one building report the same thing within a few hours: one incident instead of a
 * ticket per flat (playbook.incident). The oldest ticket survives with building scope and takes over the
 * cases of the others; a later ticket for the same work in that building joins the survivor. A merged
 * ticket's craftsman is told that the flat job became part of the building job.
 *
 * The survivor's brief was written for one flat (that guest's access, that flat's pictures). The building
 * brief is therefore emitted with the merge itself, right after ticket.merged, so that nothing later in the
 * same pass (dispatch, an approval) can send the flat brief out as the building job.
 */
export function incidentPhase(world: WorldState, deps: CoreDeps): NewEvent[] {
  // Work reported done is neither a survivor nor merged: a new report in the building is a new occurrence.
  const open = Object.values(world.tickets)
    .filter((t) => isOpenTicket(t) && t.status !== 'done_unconfirmed')
    .sort(byAge)
  return deps.playbooks.all.flatMap((playbook) => mergesFor(world, playbook, open, deps))
}

function mergesFor(world: WorldState, playbook: Playbook, open: readonly TicketState[], deps: CoreDeps): NewEvent[] {
  const incident = playbook.incident
  if (incident === undefined || incident.mergeScope !== 'building') return []
  const events: NewEvent[] = []
  const flatTickets = open.filter((t) => t.category === playbook.category && t.scope.level !== 'building' && t.derivedFrom.workRuleId !== WIFI_CHECK)
  for (const [key, tickets] of groupBy(flatTickets, (t) => `${t.scope.buildingId}|${t.derivedFrom.workRuleId}`)) {
    const [buildingId, workRuleId] = key.split('|') as [BuildingId, string]
    const survivor = open.find(
      (t) => t.scope.level === 'building' && t.scope.buildingId === buildingId && t.category === playbook.category && t.derivedFrom.workRuleId === workRuleId,
    )
    const merge = survivor === undefined ? clusterToMerge(tickets, incident.minReports, incident.withinHours) : { survivor, merged: tickets }
    if (merge === undefined || merge.merged.length === 0) continue
    const scope: Scope = { level: 'building', buildingId }
    events.push(mergeEvent(world, buildingId, merge.survivor, merge.merged, deps))
    events.push(...buildingBrief(world, merge.survivor, merge.merged, playbook, scope, deps))
    for (const ticket of merge.merged) {
      if (ticket.contractorId !== undefined && ticket.contractorId !== merge.survivor.contractorId) events.push(...cancelJob(world, ticket, deps, 'jobMerged'))
    }
  }
  return events
}

/**
 * ticket.updated with the brief of the building job: no flat's access, pictures or equipment (see buildBrief).
 * Also when the survivor's rule is no longer in its playbook (a referral, a newer playbook version): the brief
 * is then rebuilt from what the survivor's own brief asked for (its equipment keys and parts), never kept as
 * the first flat wrote it.
 */
function buildingBrief(world: WorldState, survivor: TicketState, merged: readonly TicketState[], playbook: Playbook, scope: Scope, deps: CoreDeps): NewEvent[] {
  const own = deps.playbooks.byId[survivor.derivedFrom.playbookId] ?? playbook
  const rule: BriefRule = own.work.find((r) => r.id === survivor.derivedFrom.workRuleId) ?? {
    equipment: unique([...survivor.brief.equipment.map((e) => e.key), ...survivor.brief.missingEquipment]),
    evidence: [],
  }
  // The same cases in the same order as the survivor will have after the merge (ticket.merged: union).
  const caseIds = unique([...survivor.caseIds, ...merged.flatMap((t) => t.caseIds)])
  const cases = caseIds
    .map((id) => world.cases[id])
    .filter((c): c is CaseState => c !== undefined)
    .map((c) => withLookups(world, c, playbookOf(c, deps) ?? own, deps))
  const built = buildBrief(world, { cases, playbook: own, rule, scope }, deps)
  // Parts to bring hold for the work, not for a flat: without the rule, the survivor's own list stays.
  const brief = rule.likelyParts === undefined && built.likelyParts.length === 0 ? { ...built, likelyParts: survivor.brief.likelyParts } : built
  if (JSON.stringify(brief) === JSON.stringify(survivor.brief)) return []
  return [
    { actor: RECONCILER, payload: { type: 'ticket.updated', ticketId: survivor.id, changes: { brief }, reason: say('reasonBuildingBrief', BACK_OFFICE_LANGUAGE) } },
    ...entryWithdrawnNote(world, survivor, brief.access, deps),
  ]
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
