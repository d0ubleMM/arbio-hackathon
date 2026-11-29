import { cleaningVisitConfirmed, liveCleaningJob } from '../live-cleanliness'
import { DESK_PLAYBOOK, validDeskRefund } from '../ticket-desk'
import { isCompensationWork } from '../compensation-request'
import type {
  CaseId,
  CaseState,
  Condition,
  CoreDeps,
  CraftsmanBrief,
  FactSet,
  IsoTime,
  NewEvent,
  TicketId,
  TicketPriority,
  TicketState,
  TicketUpdated,
  WorldState,
} from '@core/contracts'
import { pick } from '@shared/i18n'
import { accessOf, buildBrief, evidenceIdentity, isMarkedConfirmed, operatingLanguage } from './brief'
import { timeZoneOf } from './contractors'
import { cancelJob, entryWithdrawnNote } from './dispatch-events'
import { desiredWork, dueFor, playbookOf, withLookups, type DesiredItem } from './desired'
import { byAge, continuesKey, isOpenTicket, isReferral, OFFICE_TEAMS, priorityRank, RECONCILER, sameScope, unique } from './keys'
import { BACK_OFFICE_LANGUAGE, priorityWord, say, sentence, undash } from './texts'
import { formatLocal, MINUTE_MS, toMs } from './time'

const L = BACK_OFFICE_LANGUAGE

/**
 * Tickets are derived, not written: the work the confirmed facts require is compared with the tickets that
 * exist, and tickets are created, linked to further cases, updated or closed accordingly.
 *
 * A piece of desired work finds its ticket in this order:
 * 1. by dedupe key (also a referral that continues the same work);
 * 2. as part of a building incident: the merged building ticket for the same work in the case's building;
 * 3. as the successor of the case's ticket for the same team and target whose own rule no longer applies
 *    (a small child turns "repair the boiler" into "repair the boiler urgently": the craftsman keeps the
 *    job, the ticket changes priority and title instead of being cancelled and created again).
 *
 * A ticket whose work was reported done (done_unconfirmed) is not reused for a new occurrence: when a guest
 * or staff member confirmed the fault its rule fixes again after the done report, the work gets a new ticket
 * with a fresh due time, and the done ticket says why it was not reused. It keeps waiting for the guest's
 * confirmation of its own work, and keeps its own cases: a done ticket only holds the cases it already has,
 * and only as long as they report nothing new, so a new repair never takes in the guest of an earlier one.
 */

/** Due times closer than this are the same (store time and clock may differ slightly). */
const DUE_TOLERANCE_MS = 10 * MINUTE_MS

interface Group {
  key: string
  items: DesiredItem[]
}

export function ticketPhase(world: WorldState, deps: CoreDeps): NewEvent[] {
  const completed = Object.values(world.tickets).filter(t => t.status === 'closed' && t.closedReason === 'staff_closed' && t.handledContacts?.length)
  const desired = desiredWork(world, deps)
  const rulesByCase = desiredRulesByCase(groupByKey(desired))
  const groups = groupByKey(desired.filter(item => !completed.some(t => {
    const handled = t.handledContacts?.some(r => r.caseId === item.case.id && r.count === item.case.guestContactCount)
    const group = {key:item.key,items:[item]}
    return handled && (continuesKey(t.dedupeKey,item.key) || isIncidentFor(t,group) || isPredecessorOf(t,group,rulesByCase,deps))
  })))
  const open = Object.values(world.tickets).filter(isOpenTicket).sort(byAge)
  const { assigned, unmatched } = assign(groups, open, deps)
  const events: NewEvent[] = []
  for (const ticket of open) {
    const items = assigned.get(ticket.id)
    events.push(...(items === undefined ? closeIfDone(world, ticket, deps) : keepUpToDate(world, ticket, items, deps)))
  }
  for (const group of unmatched) {
    if (!group.items.some((item) => item.create)) continue
    const created = createTicket(world, group, deps)
    events.push(created, ...notReusedNotes(open, group, created, deps))
  }
  return events
}

function groupByKey(items: readonly DesiredItem[]): Group[] {
  const groups = new Map<string, Group>()
  for (const item of items) {
    const group = groups.get(item.key)
    if (group === undefined) groups.set(item.key, { key: item.key, items: [item] })
    else group.items.push(item)
  }
  return [...groups.values()]
}

/**
 * Whether the ticket takes this piece of desired work. A ticket whose work was reported done takes only the
 * cases it already has, and only while they report nothing new (isNewOccurrence): a guest who reports again,
 * or a new guest of the same flat, is work for a new ticket, and a guest of the done repair never joins the new one.
 */
function claims(ticket: TicketState, item: DesiredItem, deps: CoreDeps): boolean {
  if (reportedDoneAt(ticket) === undefined) return true
  return ticket.caseIds.includes(item.case.id) && !isNewOccurrence(ticket, item, deps)
}

/** Hands the items to the candidates in order, each taking what it claims; returns what nobody took. */
function claimFrom(candidates: readonly TicketState[], items: readonly DesiredItem[], deps: CoreDeps, add: (ticket: TicketState, items: DesiredItem[]) => void): DesiredItem[] {
  let rest = [...items]
  for (const ticket of candidates) {
    if (rest.length === 0) break
    const taken = rest.filter((item) => claims(ticket, item, deps))
    if (taken.length === 0) continue
    add(ticket, taken)
    rest = rest.filter((item) => !taken.includes(item))
  }
  return rest
}

function assign(groups: readonly Group[], open: readonly TicketState[], deps: CoreDeps): { assigned: Map<TicketId, DesiredItem[]>; unmatched: Group[] } {
  const assigned = new Map<TicketId, DesiredItem[]>()
  const add = (ticket: TicketState, items: DesiredItem[]): void => {
    assigned.set(ticket.id, [...(assigned.get(ticket.id) ?? []), ...items])
  }
  const rest: Group[] = []
  for (const group of groups) {
    const keyed = [...open.filter((t) => t.dedupeKey === group.key), ...open.filter((t) => t.dedupeKey !== group.key && continuesKey(t.dedupeKey, group.key))]
    const byKey = claimFrom(keyed, group.items, deps, add)
    const left = claimFrom(
      open.filter((t) => isIncidentFor(t, group)),
      byKey,
      deps,
      add,
    )
    if (left.length > 0) rest.push({ key: group.key, items: left })
  }
  const rulesByCase = desiredRulesByCase(groups)
  const unmatched: Group[] = []
  for (const group of [...rest].sort((a, b) => leadPriority(b) - leadPriority(a))) {
    const ticket = open.find((t) => !assigned.has(t.id) && isPredecessorOf(t, group, rulesByCase, deps) && group.items.some((item) => claims(t, item, deps)))
    const left = ticket === undefined ? group.items : claimFrom([ticket], group.items, deps, add)
    if (left.length > 0) unmatched.push({ key: group.key, items: left })
  }
  // Keep the order in which the work came up for creating tickets.
  return { assigned, unmatched: rest.flatMap((group) => unmatched.filter((u) => u.key === group.key)) }
}

function first(group: Group): DesiredItem {
  const item = group.items[0]
  if (item === undefined) throw new Error('empty group of desired work')
  return item
}

function leadPriority(group: Group): number {
  return priorityRank(first(group).rule.priority)
}

function isIncidentFor(ticket: TicketState, group: Group): boolean {
  const item = first(group)
  return (
    ticket.scope.level === 'building' &&
    item.scope.level !== 'building' &&
    ticket.scope.buildingId === item.case.buildingId &&
    ticket.category === item.playbook.category &&
    ticket.derivedFrom.workRuleId === item.rule.id
  )
}

/** When the work on the ticket was last reported done, for a ticket that waits for the guest's confirmation. */
function reportedDoneAt(ticket: TicketState): number | undefined {
  if (ticket.status !== 'done_unconfirmed') return undefined
  const done = ticket.reports.filter((r) => r.outcome === 'done').map((r) => toMs(r.at))
  return done.length === 0 ? toMs(ticket.updatedAt) : Math.max(...done)
}

/** Facts that say the problem is there: from the guest or the staff, not from a lookup or a model. */
const OCCURRENCE_PROVENANCES: ReadonlySet<string> = new Set(['guest_confirmed', 'staff_stated'])

/** The fact keys a condition reads. */
function factsRead(condition: Condition, into: Set<string> = new Set()): Set<string> {
  if ('fact' in condition) into.add(condition.fact)
  else if ('all' in condition) for (const c of condition.all) factsRead(c, into)
  else if ('any' in condition) for (const c of condition.any) factsRead(c, into)
  else if ('not' in condition) factsRead(condition.not, into)
  return into
}

/**
 * A new occurrence of the fault the ticket's work fixed: after the done report, a guest or staff member
 * confirmed again a fact the rule's condition reads, and the condition holds on what was confirmed since then
 * (guest and staff facts from before the done report count as no longer confirmed; lookups stay). A household
 * fact the rule does not read ("no small child") or a single detail without the fault itself is not one.
 */
function isNewOccurrence(ticket: TicketState, item: DesiredItem, deps: CoreDeps): boolean {
  const doneAt = reportedDoneAt(ticket)
  if (doneAt === undefined) return false
  const read = factsRead(item.rule.when)
  const renewed = item.case.factHistory.some((a) => read.has(a.key) && OCCURRENCE_PROVENANCES.has(a.provenance) && toMs(a.at) > doneAt)
  if (!renewed) return false
  const since: FactSet = {}
  for (const [key, assertion] of Object.entries(item.case.facts)) {
    const stale = OCCURRENCE_PROVENANCES.has(assertion.provenance) && toMs(assertion.at) <= doneAt
    since[key] = stale ? { ...assertion, provenance: 'inferred' } : assertion
  }
  return deps.playbook.evaluate(item.rule.when, since, { confirmedOnly: true })
}

/**
 * The done tickets the new ticket was created instead of: each says why its work is not reused. Only a done
 * ticket whose own case reported the fault again was passed over; a new guest of the flat leaves it alone.
 */
function notReusedNotes(open: readonly TicketState[], group: Group, created: NewEvent, deps: CoreDeps): NewEvent[] {
  if (created.payload.type !== 'ticket.created') return []
  const ticketId = created.payload.ticketId
  return open
    .filter(
      (t) =>
        (continuesKey(t.dedupeKey, group.key) || isIncidentFor(t, group)) &&
        group.items.some((item) => t.caseIds.includes(item.case.id) && isNewOccurrence(t, item, deps)),
    )
    .map((t) => ({ actor: RECONCILER, payload: { type: 'ticket.updated', ticketId: t.id, changes: {}, reason: say('reasonNewOccurrence', L, { ticket: ticketId }) } }))
}

function desiredRulesByCase(groups: readonly Group[]): Map<CaseId, Set<string>> {
  const result = new Map<CaseId, Set<string>>()
  for (const item of groups.flatMap((g) => g.items)) {
    const rules = result.get(item.case.id) ?? new Set<string>()
    rules.add(item.rule.id)
    result.set(item.case.id, rules)
  }
  return result
}

function isPredecessorOf(ticket: TicketState, group: Group, rulesByCase: Map<CaseId, Set<string>>, deps: CoreDeps): boolean {
  const item = first(group)
  if (liveCleaningJob(ticket) || ticket.derivedFrom.playbookId === DESK_PLAYBOOK || ticket.derivedFrom.playbookId === 'staff_voice_follow_up' || isReferral(ticket) || ticket.category !== item.playbook.category) return false
  // A staff transfer changes who handles the job. Its originating rule still identifies successor work.
  const rule = deps.playbooks.byId[ticket.derivedFrom.playbookId]?.work.find(r => r.id === ticket.derivedFrom.workRuleId)
  if ((rule?.team ?? ticket.team) !== item.rule.team) return false
  if (!sameScope(ticket.scope, item.scope)) return false
  const shared = group.items.filter((i) => ticket.caseIds.includes(i.case.id))
  return shared.length > 0 && shared.every((i) => rulesByCase.get(i.case.id)?.has(ticket.derivedFrom.workRuleId) !== true)
}

// ---------------------------------------------------------------------------------------------------
// What a ticket should look like
// ---------------------------------------------------------------------------------------------------

interface Shape {
  priority: TicketPriority
  dueBy: IsoTime
  brief: CraftsmanBrief
  title: string
  guestLabel: string
  cases: CaseState[]
  /** Spots the guest rejected ("Ist es das?", no), to name the reason when one leaves the brief. */
  rejected: Spot[]
}

type Spot = Pick<CraftsmanBrief['evidence'][number], 'mediaId' | 'box' | 'atSeconds'>

function rejectedSpots(cases: readonly CaseState[]): Spot[] {
  return cases.flatMap((c) => c.media.flatMap((m) => (m.analysis?.findings ?? []).filter((f) => f.confirmedByGuest === false)))
}

function sameSpot(a: Spot, b: Spot): boolean {
  return a.mediaId === b.mediaId && a.atSeconds === b.atSeconds && JSON.stringify(a.box ?? null) === JSON.stringify(b.box ?? null)
}

function leadItem(items: readonly DesiredItem[], ownRuleId: string | undefined): DesiredItem {
  const sorted = [...items].sort((a, b) => {
    const byPriority = priorityRank(b.rule.priority) - priorityRank(a.rule.priority)
    if (byPriority !== 0) return byPriority
    return (b.rule.id === ownRuleId ? 1 : 0) - (a.rule.id === ownRuleId ? 1 : 0)
  })
  const lead = sorted[0]
  if (lead === undefined) throw new Error('no desired work for a ticket')
  return lead
}

function shapeOf(world: WorldState, items: readonly DesiredItem[], existing: TicketState | undefined, deps: CoreDeps): Shape {
  const lead = leadItem(items, existing?.derivedFrom.workRuleId)
  const now = deps.clock.now().getTime()
  const base = existing === undefined ? now : toMs(existing.createdAt)
  const linked = existing === undefined ? [] : existing.caseIds.map((id) => world.cases[id]).filter((c): c is CaseState => c !== undefined)
  // Resolved linked cases stay in: what their guests reported and tried is still true of the flat.
  const cases = uniqueCases([...linked.map((c) => withLookups(world, c, playbookOf(c, deps) ?? lead.playbook, deps)), ...items.map((i) => i.case)])
  const scope = existing?.scope ?? lead.scope
  const dueTimes = items.map((item) => dueFor(item.rule.due, item.case, base, now, deps)).sort()
  const dueBy = dueTimes[0] ?? dueFor(lead.rule.due, lead.case, base, now, deps)
  const language = operatingLanguage(scope, deps)
  const guestLanguage = cases[0]?.language ?? lead.case.language
  return {
    priority: lead.rule.priority,
    dueBy,
    brief: buildBrief(world, { cases, playbook: lead.playbook, rule: lead.rule, scope }, deps),
    title: undash(pick(lead.rule.title, language)),
    guestLabel: undash(pick(lead.rule.guestLabel, guestLanguage)),
    cases,
    rejected: rejectedSpots(cases),
  }
}

function uniqueCases(cases: readonly CaseState[]): CaseState[] {
  const seen = new Set<CaseId>()
  return cases.filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)))
}

// ---------------------------------------------------------------------------------------------------
// Create, keep up to date, close
// ---------------------------------------------------------------------------------------------------

function createTicket(world: WorldState, group: Group, deps: CoreDeps): NewEvent {
  const lead = leadItem(group.items, undefined)
  const shape = shapeOf(world, group.items, undefined, deps)
  return {
    actor: RECONCILER,
    payload: {
      type: 'ticket.created',
      ticketId: deps.ids.next('ticket'),
      caseIds: shape.cases.map((c) => c.id),
      scope: lead.scope,
      team: lead.rule.team,
      ...(lead.rule.skill === undefined ? {} : { skill: lead.rule.skill }),
      category: lead.playbook.category,
      title: shape.title,
      guestLabel: shape.guestLabel,
      priority: shape.priority,
      dueBy: shape.dueBy,
      needsAccess: lead.rule.needsAccess,
      brief: shape.brief,
      derivedFrom: { playbookId: lead.playbook.id, playbookVersion: lead.playbook.version, workRuleId: lead.rule.id },
      dedupeKey: group.key,
    },
  }
}

function keepUpToDate(world: WorldState, ticket: TicketState, items: readonly DesiredItem[], deps: CoreDeps): NewEvent[] {
  const events: NewEvent[] = []
  for (const caseId of unique(items.map((i) => i.case.id))) {
    if (!ticket.caseIds.includes(caseId)) events.push({ actor: RECONCILER, payload: { type: 'ticket.case_linked', ticketId: ticket.id, caseId } })
  }
  const shape = shapeOf(world, items, ticket, deps)
  const { changes, reasons } = differences(ticket, shape, deps)
  if (reasons.length > 0) {
    events.push({ actor: RECONCILER, payload: { type: 'ticket.updated', ticketId: ticket.id, changes, reason: sentence(reasons) } })
    events.push(...entryWithdrawnNote(world, ticket, shape.brief.access, deps))
  }
  return events
}

function differences(ticket: TicketState, shape: Shape, deps: CoreDeps): { changes: TicketUpdated['changes']; reasons: string[] } {
  const changes: TicketUpdated['changes'] = {}
  const reasons: string[] = []
  const priority = shape.priority === 'emergency' ? 'emergency' : ticket.deskPriority ?? shape.priority
  if (ticket.priority !== priority) {
    changes.priority = priority
    reasons.push(say('reasonPriority', L, { to: priorityWord(priority, L), from: priorityWord(ticket.priority, L) }))
  }
  if (ticket.deskDueBy === undefined && (ticket.dueBy === undefined || Math.abs(toMs(ticket.dueBy) - toMs(shape.dueBy)) > DUE_TOLERANCE_MS)) {
    changes.dueBy = shape.dueBy
    const timeZone = timeZoneOf(ticket, deps)
    const due = formatLocal(shape.dueBy, timeZone, L)
    reasons.push(ticket.dueBy === undefined ? say('reasonDueSet', L, { due }) : say('reasonDueMoved', L, { due, before: formatLocal(ticket.dueBy, timeZone, L) }))
  }
  // A referral keeps its own wording; everything else follows the rule that applies now.
  // A title stored with the playbook's dash reads the same: only a change of the work renames the ticket.
  if (!isReferral(ticket) && undash(ticket.title) !== shape.title) {
    changes.title = shape.title
    changes.guestLabel = shape.guestLabel
    reasons.push(say('reasonWork', L))
  }
  const briefReasons = briefDifferences(ticket.brief, shape, operatingLanguage(ticket.scope, deps))
  if (briefReasons.length > 0) {
    changes.brief = shape.brief
    reasons.push(...briefReasons)
  }
  return { changes, reasons }
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function briefDifferences(before: CraftsmanBrief, shape: Shape, briefLanguage: string): string[] {
  const after = shape.brief
  const reasons: string[] = []
  if (!same(before.problem, after.problem)) reasons.push(say('reasonProblem', L))
  if (!same(before.tried, after.tried)) reasons.push(say('reasonTried', L))
  if (!same(before.equipment, after.equipment)) {
    const added = after.equipment.filter((e) => !before.equipment.some((b) => b.key === e.key)).map((e) => e.key)
    reasons.push(added.length > 0 ? say('reasonEquipmentKnown', L, { keys: added.join(', ') }) : say('reasonEquipmentChanged', L))
  }
  if (!same(before.missingEquipment, after.missingEquipment) && same(before.equipment, after.equipment)) reasons.push(say('reasonMissingChanged', L))
  if (!same(before.evidence, after.evidence)) reasons.push(...evidenceReasons(before.evidence, after.evidence, shape.rejected, briefLanguage))
  if (!same(before.access, after.access)) reasons.push(say('reasonAccess', L))
  if (!same(before.likelyParts, after.likelyParts)) reasons.push(say('reasonParts', L))
  return reasons
}

/** Names the guest's "Ist es das?" answers where they are what changed the pictures on the job. */
function evidenceReasons(before: CraftsmanBrief['evidence'], after: CraftsmanBrief['evidence'], rejected: readonly Spot[], language: string): string[] {
  const wasConfirmed = new Set(before.filter((e) => isMarkedConfirmed(e.label, language)).map((e) => evidenceIdentity(e, language)))
  const confirmedNow = after.some((e) => isMarkedConfirmed(e.label, language) && !wasConfirmed.has(evidenceIdentity(e, language)))
  const kept = new Set(after.map((e) => evidenceIdentity(e, language)))
  const rejectedNow = before.some((e) => !kept.has(evidenceIdentity(e, language)) && rejected.some((spot) => sameSpot(spot, e)))
  const reasons = [...(confirmedNow ? [say('reasonSpotConfirmed', L)] : []), ...(rejectedNow ? [say('reasonSpotRejected', L)] : [])]
  return reasons.length > 0 ? reasons : [say('reasonEvidence', L)]
}

function workReportedDone(ticket: TicketState): boolean {
  return ticket.status === 'done_unconfirmed' || ticket.reports.some((r) => r.outcome === 'done')
}

/**
 * A ticket that no desired work claims. Closed when every linked case is resolved (guest_confirmed;
 * flat and building tickets only once their work was reported done, because they outlive the guest), or
 * when its rule no longer applies for any unresolved linked case (no_longer_needed). Work reported done
 * waits for the guest's confirmation instead.
 */
function closeIfDone(world: WorldState, ticket: TicketState, deps: CoreDeps): NewEvent[] {
  const linked = ticket.caseIds.map((id) => world.cases[id]).filter((c): c is CaseState => c !== undefined)
  if (ticket.derivedFrom.playbookId === DESK_PLAYBOOK && isCompensationWork(ticket) && !validDeskRefund(ticket, ticket.caseIds.map(id => world.cases[id]))) {
    return [close(ticket, 'no_longer_needed'), ...cancelJob(world, ticket, deps)]
  }
  if (linked.length === 0) return []
  const unresolved = linked.filter((c) => c.status !== 'resolved')
  if (ticket.derivedFrom.playbookId === DESK_PLAYBOOK && ticket.scope.level !== 'reservation' && !workReportedDone(ticket)) return []
  if (unresolved.length === 0) {
    // A historical timeout is no guest confirmation of a reported visit.
    if (ticket.status === 'done_unconfirmed' && linked.some(c => c.resolution.confirmedBy === 'timeout')) return []
    const closable = ticket.scope.level === 'reservation' || workReportedDone(ticket) || OFFICE_TEAMS.has(ticket.team)
    return closable ? [close(ticket, 'guest_confirmed')] : []
  }
  if (liveCleaningJob(ticket)) {
    const c = unresolved[0]
    const access = c && cleaningVisitConfirmed(c, ticket) ? accessOf([c], ticket.scope) : { mode: 'unknown' as const }
    if (JSON.stringify(access) === JSON.stringify(ticket.brief.access)) return []
    return [
      { actor: RECONCILER, payload: { type: 'ticket.updated', ticketId: ticket.id,
        changes: { brief: { ...ticket.brief, access } }, reason: 'Guest access for this cleaning visit changed.' } },
      ...entryWithdrawnNote(world, ticket, access, deps),
    ]
  }
  // Operator-approved call follow-ups stay open until the assigned team or guest completes them.
  if (ticket.derivedFrom.playbookId === DESK_PLAYBOOK || ticket.derivedFrom.playbookId === 'staff_voice_follow_up' || isReferral(ticket) || ticket.status === 'done_unconfirmed') return []
  return [close(ticket, 'no_longer_needed'), ...cancelJob(world, ticket, deps)]
}

function close(ticket: TicketState, reason: 'guest_confirmed' | 'no_longer_needed'): NewEvent {
  return { actor: RECONCILER, payload: { type: 'ticket.closed', ticketId: ticket.id, reason } }
}
